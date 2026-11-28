import { describe, expect, it } from 'vitest';
import { isTest, parseNameStatus, shellWord, splitChanges, testFilesCommand } from '../../src/runtime/proof/proof.js';

describe('the changes of a round', () => {
  it('reads the output of git diff --name-status --no-renames -z, a type change counting as a change', () => {
    const output = 'A\0test/new.test.ts\0M\0src/a b.ts\0D\0src/gone.ts\0T\0src/link.ts\0';
    expect(parseNameStatus(output)).toEqual([
      { status: 'A', path: 'test/new.test.ts' },
      { status: 'M', path: 'src/a b.ts' },
      { status: 'D', path: 'src/gone.ts' },
      { status: 'M', path: 'src/link.ts' },
    ]);
    expect(parseNameStatus('')).toEqual([]);
  });

  it("tells tests from code by the repository's patterns, with ** across folders", () => {
    const patterns = ['**/*.test.ts', 'test/**'];
    expect(isTest('src/tasks/tasks.test.ts', patterns)).toBe(true);
    expect(isTest('tasks.test.ts', patterns)).toBe(true);
    expect(isTest('test/helpers/db.ts', patterns)).toBe(true);
    expect(isTest('src/tasks/tasks.ts', patterns)).toBe(false);
    expect(isTest('src/test/x.ts', patterns)).toBe(false);

    const { tests, code } = splitChanges(
      [
        { status: 'A', path: 'src/tasks.test.ts' },
        { status: 'M', path: 'src/tasks.ts' },
        { status: 'D', path: 'test/old.ts' },
      ],
      patterns,
    );
    expect(tests.map((change) => change.path)).toEqual(['src/tasks.test.ts', 'test/old.ts']);
    expect(code.map((change) => change.path)).toEqual(['src/tasks.ts']);
  });
});

describe('the command that runs the changed test files', () => {
  it('puts every file in the place of {files}, each one word for the shell, whatever it holds', () => {
    expect(shellWord("it's here")).toBe(`'it'\\''s here'`);
    expect(testFilesCommand('npx vitest run {files}', ['test/a.test.ts', 'test/b c.test.ts'])).toBe("npx vitest run 'test/a.test.ts' 'test/b c.test.ts'");
    expect(testFilesCommand('node --test {files} && echo {files}', ['$(rm -rf).ts'])).toBe("node --test '$(rm -rf).ts' && echo '$(rm -rf).ts'");
  });
});
