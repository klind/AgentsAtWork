import type { CiJob, CiReads } from '../../adapters/forge/forge.js';
import type { FailedTest } from '../../adapters/stack/failed-tests.js';
import type { RedBaseCheck } from '../machine/events.js';
import type { State } from '../machine/states.js';
import type { LedgerEntry } from '../store/job-store.js';

/**
 * A base branch that is itself red (decided 2026-11-22, DESIGN.md section 15). When a job's required
 * checks go red, the base branch's own CI on the base commit the job's branch contains is read; when
 * it failed every test the checks failed, the failure is not the job's, and the job waits until the
 * base's CI job that failed them passes in a newer run. This module decides; the effect handlers
 * read, tell, and report.
 */

/** How often a job waiting on the base, or on the base's run to end, looks again. */
export const LOOK_AGAIN_MS = 60_000;
/** At most this many of the base branch's newest push runs are read for one that fixed it. */
const NEWER_RUNS = 50;

const failed = (job: CiJob) => job.conclusion === 'failure' || job.conclusion === 'timed_out';

/** A CI job of the base branch that failed, with the tests its log names. */
export interface FailedOnBase extends RedBaseCheck {
  tests: string[];
}

/** What the base branch's CI says about one commit. */
export type BaseLook = { kind: 'pending'; why: string } | { kind: 'none'; why: string } | { kind: 'ran'; failed: FailedOnBase[] };

/**
 * The base branch's push runs of `commit`: not ended yet, none at all, or ended, with each CI job that
 * failed or ran out of time and the tests its log names. A run that was cancelled is left out, as
 * after a merge.
 */
export async function lookAtBase(ci: CiReads, repo: string, branch: string, commit: string, read: (log: string) => FailedTest[]): Promise<BaseLook> {
  const runs = await ci.runs(repo, { branch, event: 'push', headSha: commit, limit: 20 });
  if (runs.length === 0) return { kind: 'none', why: `${branch} has no CI run of ${commit.slice(0, 12)}, the commit of ${branch} the branch contains` };
  const going = runs.find((run) => run.status !== 'completed');
  if (going) return { kind: 'pending', why: `${going.workflow} on ${branch} for ${commit.slice(0, 12)} has not ended` };
  const failedJobs: FailedOnBase[] = [];
  for (const run of runs.filter((one) => one.conclusion !== 'cancelled' && one.conclusion !== 'success')) {
    for (const job of (await ci.jobs(repo, run.id, run.attempt)).filter(failed)) {
      failedJobs.push({ workflow: run.workflow, job: job.name, url: job.url || run.url, tests: read(await ci.jobLog(repo, job.id)).map((test) => test.name) });
    }
  }
  return { kind: 'ran', failed: failedJobs };
}

/** The tests one of the job's red checks failed, as its log names them; null when it has no log to read. */
export interface RedCheck {
  check: string;
  tests: string[] | null;
}

export type Verdict = { red: true; tests: string[]; blocking: RedBaseCheck[] } | { red: false; why: string; alsoOnBase: string[] };

/**
 * Whether the base is to blame (decided 2026-11-22): only when every test that failed in the job's
 * red checks also failed on the base, matched by name. A red check whose log names no test, or has
 * none, cannot be compared, and the job's own CI fix runs. Either way the tests that fail on the base
 * too are named, for the CI fix to leave alone.
 */
export function judge(branch: string, checks: readonly RedCheck[], base: readonly FailedOnBase[]): Verdict {
  const onBase = new Set(base.flatMap((one) => one.tests));
  const tests = [...new Set(checks.flatMap((one) => one.tests ?? []))];
  const alsoOnBase = tests.filter((test) => onBase.has(test));
  const unnamed = checks.filter((one) => one.tests === null || one.tests.length === 0);
  if (unnamed.length > 0) {
    const names = unnamed.map((one) => one.check).join(', ');
    return { red: false, why: `the log of ${names} names no failed test, so it cannot be compared with ${branch}`, alsoOnBase };
  }
  if (alsoOnBase.length < tests.length) {
    const own = tests.length - alsoOnBase.length;
    return { red: false, why: `${own} of the ${tests.length} failed ${tests.length === 1 ? 'test passes' : 'tests pass'} on ${branch}`, alsoOnBase };
  }
  const blocking = base.filter((one) => one.tests.some((test) => tests.includes(test))).map(({ workflow, job, url }) => ({ workflow, job, url }));
  return { red: true, tests, blocking };
}

/** Whether each base CI job that held the job back has passed since, with the run that showed it. */
export type Fixed = { fixed: true; passed: (RedBaseCheck & { passedUrl: string })[] } | { fixed: false; why: string };

/**
 * Whether the base was fixed (decided 2026-11-22): for each base CI job that held the job back, the
 * newest ended push run of its workflow on a commit after `commit` passed it. A run again of
 * `commit` itself is not a fix: that commit's code still fails, and a pass there was chance. The
 * base's other CI jobs do not matter.
 */
export async function baseFixed(ci: CiReads, repo: string, branch: string, commit: string, blocking: readonly RedBaseCheck[]): Promise<Fixed> {
  const runs = (await ci.runs(repo, { branch, event: 'push', limit: NEWER_RUNS })).filter((run) => run.status === 'completed' && run.headSha !== commit && run.conclusion !== 'cancelled');
  const after = new Map<string, boolean>();
  const isAfter = async (sha: string) => {
    if (!after.has(sha)) after.set(sha, await ci.contains(repo, commit, sha));
    return after.get(sha)!;
  };
  const passed: (RedBaseCheck & { passedUrl: string })[] = [];
  for (const check of blocking) {
    // Newest first, as the code host lists them.
    let newest: (typeof runs)[number] | null = null;
    for (const run of runs.filter((one) => one.workflow === check.workflow)) {
      if (await isAfter(run.headSha)) {
        newest = run;
        break;
      }
    }
    if (newest === null) return { fixed: false, why: `no run of ${check.workflow} on ${branch} after ${commit.slice(0, 12)} has ended` };
    const job = (await ci.jobs(repo, newest.id, newest.attempt)).find((one) => one.name === check.job);
    if (!job || job.conclusion !== 'success') return { fixed: false, why: `${check.workflow} / ${check.job} has not passed on ${branch} since ${commit.slice(0, 12)}` };
    passed.push({ ...check, passedUrl: job.url || newest.url });
  }
  return { fixed: true, passed };
}

/** The states in which a job waits on the base: for its run to end, or for it to be fixed. */
const WAITING: ReadonlySet<State> = new Set<State>(['CheckingBase', 'WaitingOnBase']);

/**
 * The milliseconds the job spent waiting on the base since `since`, from the transitions in its
 * ledger (decided 2026-11-22): taken off its hours, since a waiting job spends nothing.
 */
export function waitedOnBase(ledger: readonly LedgerEntry[], since: string, now: Date): number {
  const from = Date.parse(since);
  let state: State | null = null;
  let entered = 0;
  let waited = 0;
  const add = (until: number) => {
    if (state !== null && WAITING.has(state)) waited += Math.max(0, until - Math.max(entered, from));
  };
  for (const entry of ledger) {
    if (entry.to === null || (entry.kind !== 'Transition' && entry.kind !== 'JobReceived')) continue;
    const at = Date.parse(entry.at);
    add(at);
    state = entry.to;
    entered = at;
  }
  add(now.getTime());
  return waited;
}
