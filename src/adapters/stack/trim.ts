const MAX_TAIL_LINES = 400;
const MAX_ERROR_BLOCK_LINES = 100;

/** Colors and cursor movement, which a terminal understands and a prompt does not. */
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

/**
 * A log trimmer for one stack's error signatures. A log runs to megabytes; a session needs the
 * first error and the end. This is the earlier pipeline's trimmer: the block that starts at the first
 * line matching `firstError`, when it is not already in the tail, then the tail.
 */
export function trimmer(firstError: RegExp): (raw: string) => string {
  return (raw) => {
    const text = raw.replace(ANSI, '').replace(/\r\n?/g, '\n').trim();
    if (text === '') return '';
    const lines = text.split('\n');
    const parts: string[] = [];

    const at = lines.findIndex((line) => firstError.test(line));
    if (at >= 0 && at < lines.length - MAX_TAIL_LINES) {
      parts.push('=== First error block ===', ...lines.slice(at, at + MAX_ERROR_BLOCK_LINES), '');
    }
    parts.push(`=== Last ${Math.min(MAX_TAIL_LINES, lines.length)} lines ===`, ...lines.slice(-MAX_TAIL_LINES));
    return `${parts.join('\n')}\n`;
  };
}
