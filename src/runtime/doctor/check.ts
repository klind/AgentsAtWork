/**
 * One line of `agentsatwork doctor` (DESIGN.md section 13): what was checked, whether it holds, and
 * when it does not, what to do about it. The component that knows the answer writes the line.
 */
export interface CheckLine {
  /** The area of the doctor table: `Harness`, `Code host`, `Teampack`, and so on. */
  area: string;
  passed: boolean;
  /** What was found, in one line. Never a secret. */
  found: string;
  /** For a failed check: the exact thing to do. */
  remedy?: string;
}

export const pass = (area: string, found: string): CheckLine => ({ area, passed: true, found });
export const fail = (area: string, found: string, remedy: string): CheckLine => ({ area, passed: false, found, remedy });

/** The lines as the command prints them: one per check, the remedy under each failure. */
export function render(lines: readonly CheckLine[]): string {
  const width = Math.max(...lines.map((line) => line.area.length));
  return lines
    .map((line) => `${line.passed ? 'ok  ' : 'FAIL'}  ${line.area.padEnd(width)}  ${line.found}\n${line.remedy === undefined ? '' : `      ${''.padEnd(width)}  fix: ${line.remedy}\n`}`)
    .join('');
}
