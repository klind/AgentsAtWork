import { createHash } from 'node:crypto';
import { ConfigError, readFrontMatter } from '../config/reader.js';
import type { Flow } from '../machine/job.js';

/**
 * One unit of work, as a person or a conversation hands it in (DESIGN.md section 4). It has no id:
 * the runtime names the job (decided 2026-10-17).
 */
export interface Spec {
  /** `owner/name`. Checked against the allow list at intake, not here. */
  repo: string;
  flow: Flow;
  autoMerge: boolean;
  /** Whether this spec asks for a person's approval before the first push. The repo may ask too. */
  approval: 'required' | 'not_required';
  /** The title of the job's pull request (decided 2026-10-04), so it is required. */
  title: string;
  author?: string;
  trackerRef?: string;
  /** The PRD, TRD, or change plan: everything after the front matter. */
  body: string;
}

const REQUIRED = ['title', 'repo', 'flow', 'auto_merge', 'approval'] as const;
/** Pure information: leaving one out changes nothing the runtime does. */
const INFORMATION = ['author', 'tracker_ref'] as const;

/**
 * Validate a spec: Markdown with YAML front matter. As strict as the config (decided 2026-10-03):
 * every key that changes what the runtime does must be written, an unknown key is refused, and
 * every problem is reported at once. A spec is untrusted input, so nothing here is guessed.
 */
export function parseSpec(text: string, file: string): Spec {
  const { reader, root, body } = readFrontMatter(text, file);

  root.must(...REQUIRED);
  // An id written by hand cannot be kept unique by many people (decided 2026-10-17).
  if (root.has('id')) {
    root.problem('id', 'is not a spec setting: the runtime names every job. Remove the line; a ticket key goes in tracker_ref');
    root.string('id');
  }
  const repo = root.string('repo');
  if (repo !== undefined && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) root.problem('repo', 'expected owner/name');

  // One place holds the base branch (decided 2026-10-03), and it is not the spec.
  if (root.has('target_branch')) {
    root.problem('target_branch', "is not a spec setting: the base branch comes from the repository's own .agentsatwork.yml");
    root.string('target_branch');
  }

  const title = root.string('title');
  if (title !== undefined && title.trim() === '') root.problem('title', 'must not be empty');
  if (title !== undefined && /[\r\n]/.test(title)) root.problem('title', 'must be one line');

  // The values after `??` are never used: any problem throws below.
  const spec: Spec = {
    title: title?.trim() ?? '',
    repo: repo ?? '',
    flow: root.oneOf('flow', ['brownfield', 'greenfield']) ?? 'brownfield',
    autoMerge: root.boolean('auto_merge') ?? false,
    approval: root.oneOf('approval', ['required', 'not_required']) ?? 'required',
    body,
  };
  const author = root.string('author');
  if (author !== undefined) spec.author = author;
  const trackerRef = root.string('tracker_ref');
  if (trackerRef !== undefined) spec.trackerRef = trackerRef;

  root.done([...REQUIRED, ...INFORMATION]);
  if (spec.body === '') reader.report('(body)', 'the spec has no text after the front matter');
  if (reader.problems.length > 0) throw new ConfigError(file, reader.problems);
  return spec;
}

/**
 * The hash a spec is known by, to refuse an exact duplicate while its job runs (decided 2026-10-17).
 * Line endings and whitespace at the end of a line or the file do not count; every other character does.
 */
export function specHash(text: string): string {
  const normal = text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .trim();
  return createHash('sha256').update(normal).digest('hex');
}

/**
 * The part of a job's branch name taken from the spec's title: lower case letters and digits joined
 * by hyphens, at most 40 characters, cut at a hyphen. Empty when the title has no letter or digit.
 */
export function titleSlug(title: string): string {
  const slug = title
    .normalize('NFKD')
    // The accents NFKD splits off a letter, so "ü" becomes "u".
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (slug.length <= 40) return slug;
  const cut = slug.slice(0, 41);
  const end = cut.lastIndexOf('-');
  return (end > 0 ? cut.slice(0, end) : cut.slice(0, 40)).replace(/-+$/, '');
}
