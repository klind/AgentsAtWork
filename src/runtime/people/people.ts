import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HarnessAdapter } from '../../adapters/harness/harness.js';
import type { Person } from '../config/config.js';
import type { Executor } from '../executor/executor.js';
import type { Teampack } from '../teampack/teampack.js';

/**
 * The people whose issues become jobs, and their agent logins (DESIGN.md section 13, setup
 * decisions 4 to 8). Each person has a folder named by their email in lower case, under the
 * config's `peopleDir`, and in it a folder per agent tool holding their own login to it. A job runs
 * every session on the logins of the person it was taken for; there is no shared login to fall back on.
 */

/** A person's folder. */
export function personDir(peopleDir: string, email: string): string {
  return join(peopleDir, email.toLowerCase());
}

/** A person's folder for one agent tool, which holds their login to it. */
export function loginDir(peopleDir: string, email: string, harnessId: string): string {
  return join(personDir(peopleDir, email), harnessId);
}

/** The person on the list whose GitHub login this is, compared without regard to case as GitHub does. */
export function personOfLogin(people: readonly Person[], login: string): Person | undefined {
  return people.find((person) => person.github.toLowerCase() === login.toLowerCase());
}

/** The person on the list with this email, compared without regard to case. */
export function personOfEmail(people: readonly Person[], email: string): Person | undefined {
  return people.find((person) => person.email.toLowerCase() === email.toLowerCase());
}

/** The ids of the agent tools the teampack's roles use, in the order the roles name them. */
export function harnessesUsed(teampack: Pick<Teampack, 'roles'>): string[] {
  return [...new Set(Object.values(teampack.roles).map((role) => role.harness))];
}

/** The model of the first role that uses the tool, which a login check asks. */
export function modelFor(teampack: Pick<Teampack, 'roles'>, harnessId: string): string {
  return Object.values(teampack.roles).find((role) => role.harness === harnessId)?.model ?? '';
}

/** The file in a person's folder that says when each of their logins was installed, by tool. */
export const INSTALLED_FILE = 'installed.json';

/** When each of the person's logins was installed, by tool id, in ISO 8601. Empty when nothing is on record. */
export function installedAt(peopleDir: string, email: string): Record<string, string> {
  const file = join(personDir(peopleDir, email), INSTALLED_FILE);
  if (!existsSync(file)) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
  } catch {
    return {};
  }
}

/** Record that the person's login to the tool was installed now (setup decision 13: its age is checked daily). */
export function recordInstalled(peopleDir: string, email: string, harnessId: string, at: Date): void {
  const folder = personDir(peopleDir, email);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  writeFileSync(join(folder, INSTALLED_FILE), `${JSON.stringify({ ...installedAt(peopleDir, email), [harnessId]: at.toISOString() }, null, 2)}\n`, { mode: 0o600 });
}

/** What a one-turn session on a person's login came to. */
export type LoginCheck = { works: true } | { works: false; said: string };

const CHECK_TIMEOUT_MS = 180_000;

/**
 * Whether a login works, found out the only sure way: a session of one turn on it, as the
 * earlier pipeline's script for adding an account does (setup decisions 8 and 13). Claude Code
 * says it is logged in with any token at all, so asking the tool is not enough. It costs one small
 * session on the person's subscription. The session runs read-only in an empty folder of its own.
 */
export async function tryLogin(
  harness: HarnessAdapter,
  request: { folder: string; base: Record<string, string>; model: string; executor: Executor; secretPaths: string[]; timeoutMs?: number },
): Promise<LoginCheck> {
  const dir = mkdtempSync(join(tmpdir(), 'agentsatwork-login-'));
  try {
    const result = await harness.run({
      role: { model: request.model, maxTurns: 1, readOnly: true },
      cwd: dir,
      prompt: 'Reply with the one word: ready',
      systemPrompt: 'AgentsAtWork is checking that this login works. Reply with the one word you are asked for, and do nothing else.',
      transcriptPath: join(dir, 'check.jsonl'),
      executor: request.executor,
      env: { ...request.base, ...harness.login.env(request.folder) },
      secretPaths: request.secretPaths,
      timeoutMs: request.timeoutMs ?? CHECK_TIMEOUT_MS,
    });
    if (!result.isError) return { works: true };
    return { works: false, said: oneLine(result.resultText) };
  } catch (error) {
    return { works: false, said: oneLine(error instanceof Error ? error.message : String(error)) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A tool's answer on one line, short enough for a doctor line or a notification. */
function oneLine(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line === '' ? 'the session ended with an error and said nothing' : line.length > 300 ? `${line.slice(0, 297)}...` : line;
}

/** The tools among `harnesses` that have no login in the person's folder. */
export function missingLogins(peopleDir: string, email: string, harnesses: readonly HarnessAdapter[]): HarnessAdapter[] {
  return harnesses.filter((harness) => !harness.login.present(loginDir(peopleDir, email, harness.id)));
}

/** A job's session cannot start: its person, or their login to the tool, is not there. */
export class NoLogin extends Error {}

/**
 * The environment of one session of a job: `session_env`, with the login of the job's person to the
 * session's tool on top. Refused when the job names no person or the person has no login to the
 * tool, never run on someone else's.
 */
export function personsSessionEnv(base: Record<string, string>, peopleDir: string, person: string | null, harness: HarnessAdapter): Record<string, string> {
  if (person === null) {
    throw new NoLogin('the job names no person whose agent logins run it: it was made before people were kept, or by hand. Cancel it, and assign its issue to the coder again');
  }
  const folder = loginDir(peopleDir, person, harness.id);
  if (!harness.login.present(folder)) {
    throw new NoLogin(`${person} has no ${harness.id} login on this server (looked in ${folder}). The operator runs agentsatwork people add ${person}`);
  }
  return { ...base, ...harness.login.env(folder) };
}
