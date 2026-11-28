/**
 * Reading which tests failed from a CI job's log (decided 2026-11-21, DESIGN.md section 14 item 6):
 * each stack adapter knows the console output of its common test runners. The earlier pipeline reads only
 * `dotnet test`. A log no reader recognizes names no test, which files nothing.
 */

/** One failed test: its name as the runner prints it, and the lines the runner printed about it. */
export interface FailedTest {
  name: string;
  output: string;
}

/** A runner's way of naming a failed test: the name in a line, or null when the line names none. */
export type Reader = (line: string, context: ReaderContext) => string | null;

export interface ReaderContext {
  /** The lines before this one, cleaned, for a runner whose name spans lines. */
  lines: readonly string[];
  index: number;
}

/** At most this many lines of output are kept for one test, its own line included. */
const OUTPUT_LINES = 80;

/** GitHub writes a time before every line of a job's log. */
const TIMESTAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z ?/;
// eslint-disable-next-line no-control-regex
const COLOR = /\u001b\[[0-9;]*[A-Za-z]/g;

/** A log line as the runner wrote it: GitHub's time and the terminal colors taken off. */
export function cleanLine(line: string): string {
  return line.replace(TIMESTAMP, '').replace(COLOR, '').replace(/\r$/, '');
}

/** Vitest's summary: `FAIL  src/user.test.ts > UserService > saves profile`. A file-level failure has no `>`. */
export const vitest: Reader = (line) => /^\s*FAIL\s+(\S.*? > .+?)\s*$/.exec(line)?.[1] ?? null;

/** Jest's details: `● UserService › saves profile`. A suite that failed to run names no test. */
export const jest: Reader = (line) => {
  const match = /^\s*● (.+?)\s*$/.exec(line);
  if (!match || /^(?:Test suite failed to run|Console)\b/.test(match[1]!)) return null;
  return match[1]!;
};

/**
 * Mocha's list after `N failing`: `  1) UserService` then, more deeply indented, `saves profile:`.
 * The name is the pieces from the numbered line to the line ending in a colon.
 */
export const mocha: Reader = (line, { lines, index }) => {
  const start = /^\s*\d+\) (.+?)\s*$/.exec(line);
  if (!start) return null;
  // Only inside the failing list, which starts with a line `N failing`.
  if (!lines.slice(0, index).some((before) => /^\s*\d+ failing\s*$/.test(before))) return null;
  const pieces = [start[1]!];
  if (pieces[0]!.endsWith(':')) return pieces[0]!.slice(0, -1);
  for (let next = index + 1; next < Math.min(lines.length, index + 6); next += 1) {
    const piece = lines[next]!.trim();
    if (piece === '') return null;
    if (piece.endsWith(':')) return [...pieces, piece.slice(0, -1)].join(' ');
    pieces.push(piece);
  }
  return null;
};

/** Node's own runner: TAP's `not ok 3 - saves profile`, or the spec reporter's `✖ saves profile (1.2ms)`. */
export const nodeTest: Reader = (line) =>
  /^\s*not ok \d+ - (.+?)(?:\s+#\s.*)?\s*$/.exec(line)?.[1] ?? /^\s*✖ (.+?) \(\d+(?:\.\d+)?m?s\)\s*$/.exec(line)?.[1] ?? null;

/** `dotnet test`: `Failed MyApp.Tests.UserServiceTests.Saves_profile [12 ms]`. The name holds a dot. */
export const dotnetTest: Reader = (line) => /^\s*Failed (\S*\.\S+) \[[^\]]*\]\s*$/.exec(line)?.[1] ?? null;

/**
 * Maven Surefire: `[ERROR] com.acme.UserServiceTest.savesProfile -- Time elapsed: 0.01 s <<< FAILURE!`,
 * or before Surefire 3 `[ERROR] savesProfile(com.acme.UserServiceTest)  Time elapsed: ... <<< FAILURE!`.
 * The class's own `Tests run: ...` line names no test.
 */
export const maven: Reader = (line) => {
  if (!/<<< (?:FAILURE|ERROR)!/.test(line) || /^\[ERROR\] Tests run:/.test(line)) return null;
  const now = /^\[ERROR\] (\S+\.\S+?)\s+--\s+Time elapsed/.exec(line);
  if (now) return now[1]!;
  const before = /^\[ERROR\] (\w+)\((\S+)\)\s+Time elapsed/.exec(line);
  return before ? `${before[2]}.${before[1]}` : null;
};

/** Gradle: `UserServiceTest > savesProfile() FAILED`. A task line `> Task :test FAILED` names no test. */
export const gradle: Reader = (line) => {
  if (/^\s*> Task /.test(line)) return null;
  const match = /^\s*(\S[^>]*?) > (.+?) FAILED\s*$/.exec(line);
  return match ? `${match[1]} > ${match[2]}` : null;
};

/**
 * The tests a log says failed, each once, in the order first named, with what the runner printed
 * about each: its line and those after it, up to the next failed test or 80 lines.
 */
export function failedTestsIn(log: string, readers: readonly Reader[]): FailedTest[] {
  const lines = log.split('\n').map(cleanLine);
  const named: { index: number; name: string }[] = [];
  lines.forEach((line, index) => {
    for (const read of readers) {
      const name = read(line, { lines, index });
      if (name !== null && name.trim() !== '') {
        named.push({ index, name: name.trim() });
        return;
      }
    }
  });
  const found = new Map<string, FailedTest>();
  named.forEach(({ index, name }, at) => {
    if (found.has(name)) return;
    const end = Math.min(named[at + 1]?.index ?? lines.length, index + OUTPUT_LINES);
    found.set(name, { name, output: lines.slice(index, end).join('\n').trimEnd() });
  });
  return [...found.values()];
}
