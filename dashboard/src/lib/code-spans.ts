/** A piece of text an agent wrote: plain words, or a `code` span it marked with backticks. */
export interface Span {
  code: boolean;
  text: string;
}

/**
 * Splits text at single backticks, as Markdown marks inline code. A backtick with no partner is
 * kept as written, so text that only mentions one is not changed.
 */
export function codeSpans(text: string): Span[] {
  const spans: Span[] = [];
  const pattern = /`([^`\n]+)`/g;
  let at = 0;
  for (const match of text.matchAll(pattern)) {
    if (match.index > at) spans.push({ code: false, text: text.slice(at, match.index) });
    spans.push({ code: true, text: match[1]! });
    at = match.index + match[0].length;
  }
  if (at < text.length) spans.push({ code: false, text: text.slice(at) });
  return spans;
}
