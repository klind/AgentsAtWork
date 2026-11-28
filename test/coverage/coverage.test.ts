import { describe, expect, it } from 'vitest';
import { CoverageReportError, lineRanges, measure, parseChangedLines, parseReport } from '../../src/runtime/coverage/coverage.js';

const WORKTREE = '/work/job';

describe('reading a coverage report', () => {
  it('reads LCOV, with paths in full or relative to the worktree', () => {
    const text = ['TN:', 'SF:/work/job/src/a.ts', 'DA:1,3', 'DA:2,0', 'end_of_record', 'SF:src/b.ts', 'DA:7,1,abc', 'end_of_record', ''].join('\n');
    const hits = parseReport(text, 'lcov', WORKTREE);
    expect([...hits.keys()]).toEqual(['src/a.ts', 'src/b.ts']);
    expect(hits.get('src/a.ts')).toEqual(new Map([[1, 3], [2, 0]]));
    expect(hits.get('src/b.ts')).toEqual(new Map([[7, 1]]));
  });

  it('counts a line run when any listing of its file ran it', () => {
    const text = ['SF:src/a.ts', 'DA:1,0', 'end_of_record', 'SF:src/a.ts', 'DA:1,2', 'end_of_record'].join('\n');
    expect(parseReport(text, 'lcov', WORKTREE).get('src/a.ts')).toEqual(new Map([[1, 2]]));
  });

  it('reads Cobertura, from its first source, and skips the lines its methods repeat', () => {
    const text = `<?xml version="1.0"?>
<coverage line-rate="0.5">
  <sources><source>/work/job/src</source></sources>
  <packages><package name="p"><classes>
    <class name="A" filename="a &amp; b.cs" line-rate="0.5">
      <methods><method name="m"><lines><line number="1" hits="9"/></lines></method></methods>
      <lines><line number="1" hits="1"/><line hits="0" number="2" branch="false"/></lines>
    </class>
  </classes></package></packages>
</coverage>`;
    expect(parseReport(text, 'cobertura', WORKTREE).get('src/a & b.cs')).toEqual(new Map([[1, 1], [2, 0]]));
  });

  it('refuses a report that is not the format named', () => {
    expect(() => parseReport('<coverage></coverage>', 'lcov', WORKTREE)).toThrow(CoverageReportError);
    expect(() => parseReport('SF:a.ts\nDA:1,1\n', 'cobertura', WORKTREE)).toThrow(CoverageReportError);
    expect(() => parseReport('SF:a.ts\nDA:one,1\n', 'lcov', WORKTREE)).toThrow('a DA line that is not a line number and a count');
  });
});

describe('the lines a job changed', () => {
  it('reads each hunk of the new side, and nothing of a deleted file', () => {
    const diff = [
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -3,0 +4,3 @@ function',
      '@@ -10 +13 @@',
      '@@ -20,2 +23,0 @@',
      'diff --git a/old.ts b/old.ts',
      '--- a/old.ts',
      '+++ /dev/null',
      '@@ -1,5 +0,0 @@',
    ].join('\n');
    expect(parseChangedLines(diff)).toEqual(new Map([['src/a.ts', [4, 5, 6, 13]]]));
  });
});

describe('measuring the changed lines', () => {
  const hits = new Map([
    ['src/a.ts', new Map([[4, 1], [5, 0], [6, 2], [13, 0]])],
    ['src/b.ts', new Map([[1, 1]])],
  ]);

  it('counts only the changed lines the report lists, and names those no test ran', () => {
    const changed = new Map([['src/a.ts', [3, 4, 5, 6, 13]], ['README.md', [1, 2]]]);
    expect(measure(changed, hits)).toEqual({ total: 4, covered: 2, percent: 50, uncovered: [{ file: 'src/a.ts', lines: [5, 13] }] });
  });

  it('rounds down, so a share just under the target is never shown as reaching it', () => {
    const many = new Map([['src/c.ts', new Map([[1, 1], [2, 1], [3, 0]])]]);
    expect(measure(new Map([['src/c.ts', [1, 2, 3]]]), many).percent).toBe(66.6);
  });

  it('has nothing to measure when the report lists none of the changed lines', () => {
    expect(measure(new Map([['README.md', [1]]]), hits)).toEqual({ total: 0, covered: 0, percent: null, uncovered: [] });
  });

  it('writes line numbers in short', () => {
    expect(lineRanges([3, 4, 5, 9, 12, 13])).toBe('3-5, 9, 12-13');
    expect(lineRanges([7])).toBe('7');
  });
});
