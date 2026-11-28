import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { HarnessAdapter } from '../../adapters/harness/harness.js';
import type { Person } from '../config/config.js';
import type { Executor } from '../executor/executor.js';
import type { Logger } from '../log.js';
import type { Notifier } from '../notify/notify.js';
import type { Teampack } from '../teampack/teampack.js';
import { installedAt, loginDir, modelFor, tryLogin } from './people.js';

/**
 * Whether each person's agent logins still work (DESIGN.md section 13, setup decision 13). Three
 * things are told apart: no login in the person's folder at all, a login a session of one turn
 * fails on (expired or revoked), and a token old enough to renew before it runs out on its own.
 * `doctor` shows the lines, and the runtime looks once a day and tells the team.
 */

/** What was found about one person's login to one tool. */
export type LoginFindingKind = 'works' | 'missing' | 'failed' | 'ageing';

export interface LoginFinding {
  email: string;
  tool: string;
  kind: LoginFindingKind;
  /** What was found, in one line without the email. Never a secret. */
  found: string;
  /** For every kind but `works`: what to do, with the command to run. */
  remedy?: string;
}

const DAY_MS = 86_400_000;

/** The finding for a person with no login to the tool, or null when their folder holds one. */
export function missingLogin(person: Person, harness: HarnessAdapter, peopleDir: string): LoginFinding | null {
  const folder = loginDir(peopleDir, person.email, harness.id);
  if (harness.login.present(folder)) return null;
  return { email: person.email, tool: harness.id, kind: 'missing', found: `no ${harness.id} login in ${folder}`, remedy: `Add it with agentsatwork people add ${person.email}.` };
}

/**
 * The finding for a token past the days after which it is renewed, or null. A tool's own login
 * renews itself, and a token whose install date is not on record (placed by hand) has no age to
 * tell; installing it again with `people add` starts its count.
 */
export function ageingLogin(person: Person, harness: HarnessAdapter, peopleDir: string, now: Date): LoginFinding | null {
  if (harness.login.kind !== 'token') return null;
  const since = installedAt(peopleDir, person.email)[harness.id];
  const at = since === undefined ? Number.NaN : Date.parse(since);
  if (Number.isNaN(at)) return null;
  const days = Math.floor((now.getTime() - at) / DAY_MS);
  if (days <= harness.login.renewAfterDays) return null;
  return {
    email: person.email,
    tool: harness.id,
    kind: 'ageing',
    found: `the ${harness.id} token was installed on ${since!.slice(0, 10)}, ${days} days ago, past the ${harness.login.renewAfterDays} after which it is renewed before it runs out`,
    remedy: `Ask ${person.email} for a new token, and install it with agentsatwork people add ${person.email}. ${harness.login.how}`.trim(),
  };
}

export interface LiveCheckDeps {
  peopleDir: string;
  teampack: Pick<Teampack, 'roles'>;
  /** What a job's session sees without a login: `session_env`, and no gh or git login. */
  base: Record<string, string>;
  executor: Executor;
  secretPaths: string[];
  timeoutMs?: number;
}

/** A session of one turn on the person's login to the tool, which the folder must hold. */
export async function liveLogin(person: Person, harness: HarnessAdapter, deps: LiveCheckDeps): Promise<LoginFinding> {
  const folder = loginDir(deps.peopleDir, person.email, harness.id);
  const tried = await tryLogin(harness, {
    folder,
    base: deps.base,
    model: modelFor(deps.teampack, harness.id),
    executor: deps.executor,
    secretPaths: deps.secretPaths,
    ...(deps.timeoutMs === undefined ? {} : { timeoutMs: deps.timeoutMs }),
  });
  if (tried.works) {
    const since = installedAt(deps.peopleDir, person.email)[harness.id];
    return { email: person.email, tool: harness.id, kind: 'works', found: `the ${harness.id} login works in a session of one turn${since ? `, installed on ${since.slice(0, 10)}` : ''}` };
  }
  return {
    email: person.email,
    tool: harness.id,
    kind: 'failed',
    // The tool's own words say which: an expired or revoked login is the usual cause, the tool's
    // service not answering now and then.
    found: `the ${harness.id} login fails in a session of one turn, most likely expired or revoked: ${tried.said}`,
    remedy: `Ask ${person.email} for a new login, and install it with agentsatwork people add ${person.email}, which tries it before it replaces the old one.`,
  };
}

/** Every person's login to every tool: missing, or else its age and a session of one turn on it. */
export async function checkLogins(people: readonly Person[], harnesses: readonly HarnessAdapter[], deps: LiveCheckDeps & { now: Date }): Promise<LoginFinding[]> {
  const findings: LoginFinding[] = [];
  for (const person of people) {
    for (const harness of harnesses) {
      const missing = missingLogin(person, harness, deps.peopleDir);
      if (missing) {
        findings.push(missing);
        continue;
      }
      const ageing = ageingLogin(person, harness, deps.peopleDir, deps.now);
      if (ageing) findings.push(ageing);
      findings.push(await liveLogin(person, harness, deps));
    }
  }
  return findings;
}

/** The file in the people folder that holds the last daily look at the logins. */
export const CHECKED_FILE = 'checked.json';

/** One daily look at the logins: when, and what it found. */
export interface LoginRound {
  at: string;
  findings: LoginFinding[];
}

/** The last daily look, or null when there was none or its file does not read. */
export function lastLoginRound(peopleDir: string): LoginRound | null {
  const file = join(peopleDir, CHECKED_FILE);
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<LoginRound>;
    if (typeof parsed.at !== 'string' || Number.isNaN(Date.parse(parsed.at)) || !Array.isArray(parsed.findings)) return null;
    return { at: parsed.at, findings: parsed.findings };
  } catch {
    return null;
  }
}

/** Whether a day has passed since the last look. Kept in a file, so a restart does not look again. */
export function loginRoundDue(peopleDir: string, now: Date): boolean {
  const last = lastLoginRound(peopleDir);
  return last === null || now.getTime() - Date.parse(last.at) >= DAY_MS;
}

export interface LoginRoundDeps extends LiveCheckDeps {
  people: readonly Person[];
  harnesses: readonly HarnessAdapter[];
  logger: Logger;
  notify?: { send: Notifier; dashboardUrl: string };
  /** In dry run nothing is posted, as for a job's notifications; the log still says what was found. */
  dryRun: boolean;
  now?: () => Date;
}

/**
 * The daily look at every person's logins, as the earlier pipeline's daily account health job
 * does: what it found is written to the people folder and logged, and when anything needs doing,
 * one notification names each email, tool, and the command to run. It is told again every day
 * until it is done. It costs one small session per person and tool on their own subscription.
 */
export async function runLoginRound(deps: LoginRoundDeps): Promise<LoginRound> {
  const now = (deps.now ?? (() => new Date()))();
  const findings = await checkLogins(deps.people, deps.harnesses, { ...deps, now });
  const round: LoginRound = { at: now.toISOString(), findings };
  mkdirSync(deps.peopleDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(deps.peopleDir, CHECKED_FILE), `${JSON.stringify(round, null, 2)}\n`, { mode: 0o600 });

  const problems = findings.filter((finding) => finding.kind !== 'works');
  deps.logger.info('agent logins checked', {
    people: deps.people.length,
    works: findings.length - problems.length,
    problems: problems.map((problem) => `${problem.email}: ${problem.found}`),
  });
  if (problems.length > 0 && deps.notify && deps.dryRun) {
    deps.logger.info('dry run: no notification is posted', { about: 'logins' });
  } else if (problems.length > 0 && deps.notify) {
    try {
      await deps.notify.send({ about: 'logins', problems, dashboard: deps.notify.dashboardUrl });
    } catch (error) {
      deps.logger.error('the notification could not be posted', { about: 'logins', error: error instanceof Error ? error.message : String(error) });
    }
  }
  return round;
}
