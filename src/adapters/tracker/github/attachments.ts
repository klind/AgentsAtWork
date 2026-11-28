import { ForgeError } from '../../forge/forge.js';
import type { Attachment, Downloaded } from '../tracker.js';

/**
 * The files attached to a GitHub issue (decided 2026-11-22). GitHub keeps what a person drops into
 * an issue's text under two addresses: a file at `github.com/user-attachments/files/<id>/<name>`,
 * and an image at `github.com/user-attachments/assets/<uuid>`, which keeps no name.
 */
const FILE = /https:\/\/github\.com\/user-attachments\/files\/\d+\/[^\s)"'<>\]]+/g;
const IMAGE = /https:\/\/github\.com\/user-attachments\/assets\/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})/g;

/** A redirect chain longer than this is not followed. */
const MAX_REDIRECTS = 5;

const DOWNLOAD_TIMEOUT_MS = 2 * 60_000;

/** The extension a file without one is given, from the type GitHub serves it as. */
const EXTENSION_OF_TYPE: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
  'application/pdf': 'pdf',
  'text/plain': 'txt',
};

/**
 * The attachments of an issue's text, in the order they first appear, each once. A file is named as
 * it was uploaded; an image by its id, with the extension of the address GitHub shows it at in
 * `bodyHtml`, the issue as GitHub renders it, when that address has one.
 */
export function attachmentsIn(body: string, bodyHtml: string): Attachment[] {
  const found: { at: number; attachment: Attachment }[] = [];
  const seen = new Set<string>();
  for (const match of body.matchAll(FILE)) {
    const url = match[0];
    if (seen.has(url)) continue;
    seen.add(url);
    found.push({ at: match.index, attachment: { name: decoded(url.slice(url.lastIndexOf('/') + 1)), url } });
  }
  for (const match of body.matchAll(IMAGE)) {
    const url = match[0];
    const id = match[1]!.toLowerCase();
    if (seen.has(id)) continue;
    seen.add(id);
    const address = imageAddress(bodyHtml, id);
    const extension = address === undefined ? '' : extensionOf(lastSegment(address));
    found.push({ at: match.index, attachment: { name: extension === '' ? id : `${id}.${extension}`, url } });
  }
  return found.sort((a, b) => a.at - b.at).map((entry) => entry.attachment);
}

/**
 * Where GitHub's rendering of the issue shows an image: the `src` of the `<img>` that names its id.
 * In a private repository that is a signed address on private-user-images.githubusercontent.com,
 * good for a few minutes and needing no token; in a public one, the image's own address.
 */
export function imageAddress(bodyHtml: string, id: string): string | undefined {
  for (const match of bodyHtml.matchAll(/<img\b[^>]*?\bsrc="([^"]+)"/gi)) {
    const src = unescaped(match[1]!);
    if (src.toLowerCase().includes(id)) return src;
  }
  return undefined;
}

export interface Http {
  fetch: typeof globalThis.fetch;
  /** Sent to github.com only, never to the storage a download is redirected to. */
  token: string;
}

/**
 * Download one attachment. A file is fetched from its own address with the token, which GitHub
 * needs for a private repository; an image from the address the rendered issue shows it at, read
 * fresh by `renderedHtml`, and read once more when that signed address has run out. Redirects are
 * followed one by one, so the token goes to github.com and nowhere else.
 */
export async function downloadAttachment(
  http: Http,
  attachment: Attachment,
  room: (extension: string) => number | undefined,
  renderedHtml: () => Promise<string>,
): Promise<Downloaded> {
  const known = extensionOf(attachment.name);
  if (known !== '' && room(known) === undefined) return { refused: 'kind', extension: known };

  const image = new RegExp(`^${IMAGE.source}$`).exec(attachment.url);
  let response: Response;
  if (image === null) {
    response = await get(http, attachment.url, attachment.name);
  } else {
    const id = image[1]!.toLowerCase();
    const address = imageAddress(await renderedHtml(), id);
    if (address === undefined) return { refused: 'gone' };
    response = await get(http, address, attachment.name);
    if (response.status === 403) {
      await response.body?.cancel();
      const again = imageAddress(await renderedHtml(), id);
      if (again === undefined) return { refused: 'gone' };
      response = await get(http, again, attachment.name);
    }
  }

  if (response.status === 404 || response.status === 410) {
    await response.body?.cancel();
    return { refused: 'gone' };
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new ForgeError(`the attachment ${attachment.name} could not be downloaded: GitHub answered HTTP ${response.status}`);
  }

  const type = (response.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
  const extension = known !== '' ? known : (EXTENSION_OF_TYPE[type] ?? '');
  const name = known !== '' || extension === '' ? attachment.name : `${attachment.name}.${extension}`;
  const most = room(extension);
  if (most === undefined) {
    await response.body?.cancel();
    return { refused: 'kind', extension };
  }
  const length = Number(response.headers.get('content-length') ?? NaN);
  if (Number.isFinite(length) && length > most) {
    await response.body?.cancel();
    return { refused: 'size', name, extension };
  }
  const bytes = await readUpTo(response, most, attachment.name);
  return bytes === null ? { refused: 'size', name, extension } : { name, bytes };
}

/** GET an address, following redirects by hand: the token goes only to github.com. */
async function get(http: Http, url: string, name: string): Promise<Response> {
  let at = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const address = new URL(at);
    if (address.protocol !== 'https:') throw new ForgeError(`the attachment ${name} could not be downloaded: GitHub sent it to an address that is not https`);
    let response: Response;
    try {
      response = await http.fetch(address, {
        redirect: 'manual',
        headers: address.host === 'github.com' ? { Authorization: `Bearer ${http.token}` } : {},
        signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
      });
    } catch (error) {
      // The address of a signed download is never repeated: it works as a password while it lasts.
      throw new ForgeError(`the attachment ${name} could not be downloaded: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (response.status < 300 || response.status >= 400) return response;
    await response.body?.cancel();
    const location = response.headers.get('location');
    if (location === null) throw new ForgeError(`the attachment ${name} could not be downloaded: GitHub sent a redirect without an address`);
    at = new URL(location, address).toString();
  }
  throw new ForgeError(`the attachment ${name} could not be downloaded: more than ${MAX_REDIRECTS} redirects`);
}

/** The body, or null as soon as it is larger than `most` bytes, without reading the rest. */
async function readUpTo(response: Response, most: number, name: string): Promise<Uint8Array | null> {
  const reader = response.body?.getReader();
  if (reader === undefined) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > most) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } catch (error) {
    throw new ForgeError(`the attachment ${name} could not be downloaded: ${error instanceof Error ? error.message : String(error)}`);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

/** A file name's extension in lower case without the dot, or empty when it has none. */
export function extensionOf(name: string): string {
  const match = /\.([A-Za-z0-9]{1,16})$/.exec(name);
  return match ? match[1]!.toLowerCase() : '';
}

function lastSegment(address: string): string {
  try {
    const path = new URL(address).pathname;
    return path.slice(path.lastIndexOf('/') + 1);
  } catch {
    return '';
  }
}

function decoded(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function unescaped(html: string): string {
  return html.replaceAll('&amp;', '&').replaceAll('&quot;', '"').replaceAll('&#39;', "'").replaceAll('&lt;', '<').replaceAll('&gt;', '>');
}
