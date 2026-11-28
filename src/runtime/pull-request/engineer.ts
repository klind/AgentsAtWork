import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SessionRun } from '../sessions/session.js';

/**
 * The engineer's own account of its work, for the pull request's description (decided 2026-11-22):
 * what was done and why, and how it is known to work. The engineer writes it and keeps it current
 * in every session that changes code; the runtime puts it inside its part of the description.
 */
export const ENGINEER_FILE = join('.agent', 'pull-request.md');

export interface EngineerAccount {
  /** What was done, and why. */
  summary: string;
  /** How the change is known to work: for a bug fix, the regression test's red run and green run. */
  testPlan: string;
}

/** The engineer's file cannot be read. The message says everything that is wrong. */
export class EngineerAccountError extends Error {}

const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const SECTIONS = [
  { key: 'summary', heading: 'Summary' },
  { key: 'testPlan', heading: 'Test plan' },
] as const;

/**
 * The two sections of the engineer's file. Each is the heading of that name, at any level, and runs
 * to the next heading of the same level or higher, so the engineer may use smaller headings inside
 * it. A section that is missing or has no text is refused, and every problem is named at once.
 */
export function parseEngineerAccount(text: string): EngineerAccount {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const problems: string[] = [];
  const account: Partial<Record<(typeof SECTIONS)[number]['key'], string>> = {};
  for (const { key, heading } of SECTIONS) {
    const start = lines.findIndex((line) => {
      const match = HEADING.exec(line);
      return match !== null && match[2]!.toLowerCase() === heading.toLowerCase();
    });
    if (start < 0) {
      problems.push(`it has no heading named ${heading}`);
      continue;
    }
    const level = HEADING.exec(lines[start]!)![1]!.length;
    const body: string[] = [];
    for (const line of lines.slice(start + 1)) {
      const match = HEADING.exec(line);
      if (match && match[1]!.length <= level) break;
      body.push(line);
    }
    const written = body.join('\n').trim();
    if (written === '') problems.push(`its ${heading} section is empty`);
    else account[key] = written;
  }
  if (problems.length > 0) throw new EngineerAccountError(problems.join(', and '));
  return account as EngineerAccount;
}

/** The engineer's account in the worktree. */
export function readEngineerAccount(worktree: string): EngineerAccount {
  const file = join(worktree, ENGINEER_FILE);
  if (!existsSync(file)) throw new EngineerAccountError(`there is no file at ${ENGINEER_FILE}`);
  try {
    return parseEngineerAccount(readFileSync(file, 'utf8'));
  } catch (error) {
    if (error instanceof EngineerAccountError) throw new EngineerAccountError(`${ENGINEER_FILE}: ${error.message}`);
    throw error;
  }
}

/**
 * Check the engineer's file after a session that changed code (decided 2026-11-22). When it cannot
 * be read, the same session is told what is wrong and asked once to fix it, as the plan's
 * Requirements are. `ok` is false when that session failed, and `fault` says why the job parks when
 * the file is still not readable after it.
 */
export async function checkEngineerAccount(worktree: string, askAgain: (prompt: string) => Promise<SessionRun>): Promise<{ ok: true } | { ok: false; fault?: string }> {
  try {
    readEngineerAccount(worktree);
    return { ok: true };
  } catch (error) {
    if (!(error instanceof EngineerAccountError)) throw error;
    const again =
      `Your account of the work for the pull request cannot be read: ${error.message}. Write \`${ENGINEER_FILE}\` with two ` +
      'sections: `## Summary`, what you did and why, and `## Test plan`, how you know it works, including for a bug fix ' +
      'the regression test failing before the fix and passing after it. Do not commit the file, and change nothing else.';
    const retry = await askAgain(again);
    if (retry.result.isError) return { ok: false };
    try {
      readEngineerAccount(worktree);
      return { ok: true };
    } catch (second) {
      if (!(second instanceof EngineerAccountError)) throw second;
      return { ok: false, fault: `the engineer's account for the pull request could not be read, twice: ${second.message}` };
    }
  }
}
