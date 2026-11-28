import { isAbsolute, join, relative, resolve } from 'node:path';

/**
 * Coverage of the lines a job changed (decided 2026-11-06): the share of changed lines that a test
 * ran, as code hosts' patch coverage counts it. A line the report does not list, such as a comment,
 * a blank line, or a line of a file that is not code, is not counted either way.
 */

/** The two report formats a repository may name (decided 2026-11-06). */
export type CoverageFormat = 'lcov' | 'cobertura';

/** Per file, as a path relative to the worktree, the hits of every line the report lists. */
export type LineHits = Map<string, Map<number, number>>;

/** The report could not be read as the format the repository named. */
export class CoverageReportError extends Error {}

/**
 * Read a coverage report. `worktree` is where paths in it are made relative to: a path the report
 * writes in full is cut to the worktree, one it writes relative is taken from the worktree, or, in
 * Cobertura, from the report's first `<source>`.
 */
export function parseReport(text: string, format: CoverageFormat, worktree: string): LineHits {
  return format === 'lcov' ? parseLcov(text, worktree) : parseCobertura(text, worktree);
}

function addHits(hits: LineHits, file: string, line: number, count: number): void {
  let lines = hits.get(file);
  if (!lines) hits.set(file, (lines = new Map()));
  // A file listed twice, as by two test runs or two classes in one file, is run where either ran it.
  lines.set(line, Math.max(lines.get(line) ?? 0, count));
}

const toWorktree = (worktree: string, path: string, from = worktree): string => relative(worktree, resolve(from, path)).split('\\').join('/');

function parseLcov(text: string, worktree: string): LineHits {
  const hits: LineHits = new Map();
  let file: string | undefined;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line.startsWith('SF:')) file = toWorktree(worktree, line.slice(3));
    else if (line === 'end_of_record') file = undefined;
    else if (line.startsWith('DA:')) {
      if (file === undefined) throw new CoverageReportError(`a DA line comes before any SF line: ${line}`);
      const [number, count] = line.slice(3).split(',');
      if (!/^\d+$/.test(number ?? '') || !/^\d+$/.test(count ?? '')) throw new CoverageReportError(`a DA line that is not a line number and a count: ${line}`);
      addHits(hits, file, Number(number), Number(count));
    }
  }
  if (!text.includes('SF:')) throw new CoverageReportError('it names no file (no SF line), so it is not an LCOV report');
  return hits;
}

const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unescapeXml = (value: string): string => value.replace(/&(amp|lt|gt|quot|apos);/g, (_, name: string) => XML_ENTITIES[name]!);

/** The attributes of one XML start tag, by name. */
function attributes(tag: string): Record<string, string> {
  return Object.fromEntries([...tag.matchAll(/([A-Za-z_:-]+)\s*=\s*"([^"]*)"/g)].map((match) => [match[1]!, unescapeXml(match[2]!)]));
}

function parseCobertura(text: string, worktree: string): LineHits {
  if (!/<coverage\b/.test(text)) throw new CoverageReportError('it has no <coverage> element, so it is not a Cobertura report');
  const source = /<source>([^<]*)<\/source>/.exec(text)?.[1]?.trim();
  const from = source === undefined || source === '' ? worktree : isAbsolute(unescapeXml(source)) ? unescapeXml(source) : join(worktree, unescapeXml(source));
  const hits: LineHits = new Map();
  for (const match of text.matchAll(/<class\b([^>]*)>([\s\S]*?)<\/class>/g)) {
    const filename = attributes(match[1]!).filename;
    if (filename === undefined) throw new CoverageReportError('a <class> element has no filename');
    const file = toWorktree(worktree, filename, from);
    // Methods repeat their lines inside the class; the class's own <lines> list them all.
    const body = match[2]!.replace(/<methods>[\s\S]*?<\/methods>/g, '');
    for (const line of body.matchAll(/<line\b([^>]*)\/?>/g)) {
      const { number, hits: count } = attributes(line[1]!);
      if (!/^\d+$/.test(number ?? '') || !/^\d+$/.test(count ?? '')) throw new CoverageReportError(`a <line> element without a whole number and hits in ${filename}`);
      addHits(hits, file, Number(number), Number(count));
    }
  }
  return hits;
}

/** Per file, as a path relative to the worktree, the line numbers the job added or changed. */
export type ChangedLines = Map<string, number[]>;

/**
 * Read the changed lines from `git diff --unified=0`: each hunk's new side, by its header. A file
 * that was deleted has none.
 */
export function parseChangedLines(diff: string): ChangedLines {
  const changed: ChangedLines = new Map();
  let file: string | undefined;
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++ ')) {
      const target = line.slice(4);
      file = target === '/dev/null' ? undefined : target.replace(/^b\//, '');
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!hunk || file === undefined) continue;
    const start = Number(hunk[1]);
    const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
    const lines = changed.get(file) ?? [];
    for (let at = start; at < start + count; at++) lines.push(at);
    if (lines.length > 0) changed.set(file, lines);
  }
  return changed;
}

export interface Measured {
  /** Changed lines the report lists, and how many of them a test ran. */
  total: number;
  covered: number;
  /** Covered out of total, in percent, rounded down to one decimal. Null when no changed line is listed. */
  percent: number | null;
  /** Per file, the changed lines no test ran. */
  uncovered: { file: string; lines: number[] }[];
}

/** The coverage of the changed lines. */
export function measure(changed: ChangedLines, hits: LineHits): Measured {
  let total = 0;
  let covered = 0;
  const uncovered: Measured['uncovered'] = [];
  for (const [file, lines] of changed) {
    const listed = hits.get(file);
    if (!listed) continue;
    const missed: number[] = [];
    for (const line of lines) {
      const count = listed.get(line);
      if (count === undefined) continue;
      total++;
      if (count > 0) covered++;
      else missed.push(line);
    }
    if (missed.length > 0) uncovered.push({ file, lines: missed });
  }
  const percent = total === 0 ? null : Math.floor((covered / total) * 1000) / 10;
  return { total, covered, percent, uncovered };
}

/** Line numbers in short: `3-5, 9, 12-13`. */
export function lineRanges(lines: readonly number[]): string {
  const parts: string[] = [];
  let start = lines[0];
  for (let index = 1; index <= lines.length; index++) {
    const previous = lines[index - 1]!;
    if (lines[index] === previous + 1) continue;
    parts.push(start === previous ? `${previous}` : `${start}-${previous}`);
    start = lines[index];
  }
  return parts.join(', ');
}
