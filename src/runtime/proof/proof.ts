import { matchesGlob } from 'node:path';
import { FILES_PLACEHOLDER } from '../repo/repo-config.js';

/**
 * The proof that a round's tests prove its change (decided 2026-11-23, DESIGN.md section 15): in a
 * throwaway copy of the branch the round's changes to code are undone and its changes to tests kept,
 * the repository's build must pass, and the tests the round changed must then fail with a failed test
 * named. This module holds the parts that need no git and no command.
 */

/** One file a round changed, as `git diff --name-status --no-renames` says: added, deleted, or otherwise changed. */
export interface Change {
  status: 'A' | 'D' | 'M';
  path: string;
}

/**
 * The changes in the output of `git diff --name-status --no-renames -z`. Without renames every entry
 * is a status and one path; a type change counts as a change.
 */
export function parseNameStatus(output: string): Change[] {
  const fields = output.split('\0');
  const changes: Change[] = [];
  for (let at = 0; at + 1 < fields.length; at += 2) {
    const status = fields[at]!.trim();
    const path = fields[at + 1]!;
    if (status === '' || path === '') continue;
    changes.push({ status: status === 'A' ? 'A' : status === 'D' ? 'D' : 'M', path });
  }
  return changes;
}

/** Whether a path is a test by the repository's patterns (decided 2026-11-23). */
export function isTest(path: string, patterns: readonly string[]): boolean {
  return patterns.some((pattern) => matchesGlob(path, pattern));
}

/** A round's changes, told apart: the tests, which are kept, and the code, which is undone. */
export function splitChanges(changes: readonly Change[], patterns: readonly string[]): { tests: Change[]; code: Change[] } {
  const tests: Change[] = [];
  const code: Change[] = [];
  for (const change of changes) (isTest(change.path, patterns) ? tests : code).push(change);
  return { tests, code };
}

/** One word for a shell, whatever it holds. */
export function shellWord(text: string): string {
  return `'${text.replaceAll("'", `'\\''`)}'`;
}

/** The repository's command for the test files, with `{files}` filled with them, each quoted for the shell. */
export function testFilesCommand(template: string, files: readonly string[]): string {
  return template.replaceAll(FILES_PLACEHOLDER, files.map(shellWord).join(' '));
}

/** How one round's proof ended, as kept for the pull request's description. */
export interface ProofRound {
  /** The commit the round ended at. */
  head: string;
  /** Whether the round was the work before the pull request opened, or one pushed after. */
  published: boolean;
  result: 'proven' | 'cannot-tell' | 'nothing-to-check';
  /** For a proven round, the failed tests the stack's reader named. */
  tests: string[];
  /** For a round that is not proven: why. */
  why: string | null;
}
