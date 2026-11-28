import { ForgeError, RateLimited, type CiJob, type CiReads, type CiRun } from '../../adapters/forge/forge.js';
import type { FailedTest } from '../../adapters/stack/failed-tests.js';
import type { SlowTests } from '../repo/repo-config.js';

/**
 * The checks after a merge (decided 2026-11-21, DESIGN.md section 14 item 6), as the earlier
 * pipeline has them: they only read the code host's CI runs and run no build, test, or agent. This module
 * decides; the effect handlers wait, file, and tell.
 */

/** A check gives up this long after the merge. */
export const CHECK_HOURS = 2;
/** The slow-suite check takes no CI run on the base branch for the merge as none after this. */
export const NO_RUN_MINUTES = 30;
/** Following the base branch's CI stops looking for a run that contains the merge after this. */
export const NO_COVERING_RUN_MINUTES = 15;
/** How often a check that waits looks again. */
export const LOOK_AGAIN_MS = 60_000;
/** A failed CI job that names more failed tests than this is taken for the runner machine's. */
export const MAX_FAILED_TESTS_PER_JOB = 5;
/** How far back the merge queue's runs of the pull request are read. */
const QUEUE_DAYS = 7;
/** At most this many earlier runs of each kind are read for a step's earlier timings. */
const BASELINE_RUNS = 20;
/** At most this many earlier timings of a step make its median. */
const BASELINE_SAMPLES = 10;
/** Below this many earlier timings there is no trend, only the ceiling. */
const MIN_SAMPLES = 3;

/** The merged pull request as the checks know it. */
export interface MergedPullRequest {
  repo: string;
  number: number;
  url: string;
  baseBranch: string;
  headBranch: string;
}

const failed = (job: CiJob) => job.conclusion === 'failure' || job.conclusion === 'timed_out';
const passed = (job: CiJob) => job.conclusion === 'success';

// The flaky tests.

/** A CI job that failed and then passed on the same code. */
export interface FlakyJob {
  workflow: string;
  job: string;
  failedJobId: number;
  failedUrl: string;
  passedUrl: string;
}

/**
 * The CI jobs of the pull request that failed and then passed on the same code (decided
 * 2026-11-21, as the earlier pipeline finds them): within one run, a job that failed in one attempt and
 * passed in a later one; across the merge queue's runs of one workflow, a job that failed in one
 * run and passed in a later one with no commit of the pull request between them. A run whose jobs
 * cannot be read is named in `unread` and left out.
 */
export async function flakyJobs(ci: CiReads, pr: MergedPullRequest, now: Date): Promise<{ jobs: FlakyJob[]; unread: string[] }> {
  const unread: string[] = [];
  const found = new Map<number, FlakyJob>();
  const add = (workflow: string, failedJob: CiJob, passedJob: CiJob) => {
    if (!found.has(failedJob.id)) found.set(failedJob.id, { workflow, job: failedJob.name, failedJobId: failedJob.id, failedUrl: failedJob.url, passedUrl: passedJob.url });
  };
  /** Every attempt's jobs of a run, first attempt first; null when they cannot be read. */
  const attemptsOf = async (run: CiRun): Promise<CiJob[][] | null> => {
    try {
      const attempts: CiJob[][] = [];
      for (let attempt = 1; attempt <= run.attempt; attempt += 1) attempts.push(await ci.jobs(pr.repo, run.id, attempt));
      return attempts;
    } catch (error) {
      if (!(error instanceof ForgeError) || error instanceof RateLimited) throw error;
      unread.push(`${run.workflow} run ${run.url}: ${error.message}`);
      return null;
    }
  };
  const withinRun = (run: CiRun, attempts: CiJob[][]) => {
    const names = new Set(attempts.flat().map((job) => job.name));
    for (const name of names) {
      const tries = attempts.map((jobs) => jobs.find((job) => job.name === name));
      const firstPass = tries.findIndex((job) => job !== undefined && passed(job));
      if (firstPass <= 0) continue;
      const lastFailure = tries.slice(0, firstPass).findLast((job) => job !== undefined && failed(job));
      if (lastFailure) add(run.workflow, lastFailure, tries[firstPass]!);
    }
  };

  const branchRuns = await ci.runs(pr.repo, { branch: pr.headBranch, limit: 100 });
  for (const run of branchRuns.filter((one) => one.attempt > 1)) {
    const attempts = await attemptsOf(run);
    if (attempts) withinRun(run, attempts);
  }

  const since = new Date(now.getTime() - QUEUE_DAYS * 24 * 3_600_000).toISOString();
  const queuePrefix = `gh-readonly-queue/${pr.baseBranch}/pr-${pr.number}-`;
  const queueRuns = (await ci.runs(pr.repo, { event: 'merge_group', since, limit: 100 })).filter((run) => run.headBranch.startsWith(queuePrefix));
  const latest = new Map<number, CiJob[]>();
  for (const run of queueRuns) {
    const attempts = await attemptsOf(run);
    if (!attempts) continue;
    withinRun(run, attempts);
    latest.set(run.id, attempts.at(-1) ?? []);
  }
  const commits = queueRuns.length > 1 ? (await ci.commitTimes(pr)).map((at) => Date.parse(at)) : [];
  const byWorkflow = new Map<string, CiRun[]>();
  for (const run of queueRuns) if (latest.has(run.id)) byWorkflow.set(run.workflow, [...(byWorkflow.get(run.workflow) ?? []), run]);
  for (const [workflow, runs] of byWorkflow) {
    const ordered = [...runs].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    ordered.forEach((earlier, at) => {
      for (const later of ordered.slice(at + 1)) {
        const from = Date.parse(earlier.createdAt);
        const to = Date.parse(later.createdAt);
        // A commit between the two runs means the code changed, which is not chance.
        if (Number.isNaN(from) || Number.isNaN(to) || commits.some((commit) => commit > from && commit < to)) continue;
        for (const failedJob of latest.get(earlier.id)!.filter(failed)) {
          const passedJob = latest.get(later.id)!.find((job) => job.name === failedJob.name && passed(job));
          if (passedJob) add(workflow, failedJob, passedJob);
        }
      }
    });
  }
  return { jobs: [...found.values()], unread };
}

/** A flaky test to file: the test, what it printed, and the jobs it failed and passed in. */
export interface FlakyTest extends FailedTest {
  flaky: FlakyJob;
}

/**
 * The tests behind the flaky CI jobs, each once. A job whose log names no failed test, or more than
 * five, is taken for the runner machine's and named in `machine` (decided 2026-11-21, as in
 * the earlier pipeline).
 */
export async function flakyTests(
  ci: CiReads,
  repo: string,
  jobs: readonly FlakyJob[],
  read: (log: string) => FailedTest[],
): Promise<{ tests: FlakyTest[]; machine: string[] }> {
  const tests = new Map<string, FlakyTest>();
  const machine: string[] = [];
  for (const flaky of jobs) {
    const named = read(await ci.jobLog(repo, flaky.failedJobId));
    if (named.length === 0 || named.length > MAX_FAILED_TESTS_PER_JOB) {
      machine.push(`${flaky.workflow} / ${flaky.job}: ${named.length === 0 ? 'its log names no failed test' : `its log names ${named.length} failed tests`}`);
      continue;
    }
    for (const test of named) if (!tests.has(test.name)) tests.set(test.name, { ...test, flaky });
  }
  return { tests: [...tests.values()], machine };
}

// The slow suites.

/** The test step of one CI job, timed. */
export interface Timed {
  workflow: string;
  job: string;
  seconds: number;
  url: string;
}

/** The seconds a successful step named `step` took in a job, or null when the job has no such step. */
export function stepSeconds(job: CiJob, step: string): number | null {
  const found = job.steps.find((one) => one.name === step && one.conclusion === 'success');
  if (!found || found.startedAt === null || found.completedAt === null) return null;
  const seconds = (Date.parse(found.completedAt) - Date.parse(found.startedAt)) / 1000;
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
}

/**
 * The limit a step is held to (decided 2026-11-21, the earlier pipeline's rule with the repository's
 * numbers): the ceiling below three earlier timings; otherwise the smaller of the ceiling and the
 * larger of the median raised by the trend and the median raised by the least rise that counts.
 */
export function slowLimit(samples: readonly number[], limits: SlowTests): { limit: number; median: number | null } {
  if (samples.length < MIN_SAMPLES) return { limit: limits.ceilingSeconds, median: null };
  const sorted = [...samples].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
  const trend = Math.max(median * (1 + limits.trendPercent / 100), median + limits.minRiseSeconds);
  return { limit: Math.min(limits.ceilingSeconds, trend), median };
}

/** A test step over its limit. */
export interface SlowStep extends Timed {
  limit: number;
  median: number | null;
  samples: number;
  /** Over the ceiling, not only over its trend. */
  overCeiling: boolean;
}

export type Measured = { ready: false; why: string } | { ready: true; timed: Timed[]; runs: CiRun[] };

/**
 * The test steps of the base branch's CI for the merge commit. Not ready while a run has not ended.
 * A push run that reused the merge queue's build has no test step; the queue's run of the same
 * workflow and commit is timed instead, as the earlier pipeline does.
 */
export async function measure(ci: CiReads, pr: MergedPullRequest, commit: string, step: string): Promise<Measured> {
  const runs = await ci.runs(pr.repo, { branch: pr.baseBranch, event: 'push', headSha: commit, limit: 20 });
  if (runs.length === 0) return { ready: false, why: 'no CI run on the base branch for the merge yet' };
  const going = runs.find((run) => run.status !== 'completed');
  if (going) return { ready: false, why: `${going.workflow} has not ended` };
  const timed: Timed[] = [];
  let queueRuns: CiRun[] | null = null;
  for (const run of runs) {
    let jobs = await ci.jobs(pr.repo, run.id, run.attempt);
    let url = run.url;
    if (!jobs.some((job) => stepSeconds(job, step) !== null)) {
      queueRuns ??= await ci.runs(pr.repo, { event: 'merge_group', headSha: commit, limit: 20 });
      const queued = queueRuns.find((one) => one.workflow === run.workflow && one.status === 'completed' && one.conclusion === 'success');
      if (!queued) continue;
      jobs = await ci.jobs(pr.repo, queued.id, queued.attempt);
      url = queued.url;
    }
    for (const job of jobs) {
      const seconds = stepSeconds(job, step);
      if (seconds !== null) timed.push({ workflow: run.workflow, job: job.name, seconds, url: job.url || url });
    }
  }
  return { ready: true, timed, runs };
}

/**
 * The steps over their limits, from the earlier runs of the base branch and the merge queue. When
 * more steps than the repository allows cross only their trend in one merge, the runner machines
 * were likely slow that day, and none of those is kept; steps over the ceiling always are.
 */
export async function slowSteps(ci: CiReads, pr: MergedPullRequest, commit: string, timed: readonly Timed[], limits: SlowTests): Promise<SlowStep[]> {
  const earlier = [
    ...(await ci.runs(pr.repo, { branch: pr.baseBranch, event: 'push', limit: BASELINE_RUNS + 5 })),
    ...(await ci.runs(pr.repo, { event: 'merge_group', limit: BASELINE_RUNS + 5 })),
  ]
    .filter((run) => run.headSha !== commit && run.status === 'completed')
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const jobsOf = new Map<number, CiJob[]>();
  const read = async (run: CiRun) => {
    if (!jobsOf.has(run.id)) jobsOf.set(run.id, await ci.jobs(pr.repo, run.id, run.attempt));
    return jobsOf.get(run.id)!;
  };
  const steps: SlowStep[] = [];
  for (const now of timed) {
    const samples: number[] = [];
    let readRuns = 0;
    for (const run of earlier) {
      if (samples.length >= BASELINE_SAMPLES || readRuns >= BASELINE_RUNS * 2) break;
      if (run.workflow !== now.workflow) continue;
      readRuns += 1;
      const job = (await read(run)).find((one) => one.name === now.job);
      const seconds = job ? stepSeconds(job, limits.step) : null;
      if (seconds !== null) samples.push(seconds);
    }
    const { limit, median } = slowLimit(samples, limits);
    if (now.seconds > limit) steps.push({ ...now, limit, median, samples: samples.length, overCeiling: now.seconds > limits.ceilingSeconds });
  }
  const trendOnly = steps.filter((step) => !step.overCeiling);
  return trendOnly.length > limits.maxTrendFindings ? steps.filter((step) => step.overCeiling) : steps;
}

// The base branch's CI after the merge.

export type BaseCi =
  | { settled: false; why: string }
  | { settled: true; outcome: 'none'; why: string }
  | { settled: true; outcome: 'green' | 'red' | 'cancelled'; commit: string; runs: { workflow: string; url: string; conclusion: string | null }[]; failed: { workflow: string; job: string; url: string }[] };

/**
 * The base branch's CI run that contains the merge (decided 2026-11-21): the push runs of the first
 * commit, the merge itself or one after it, that has any; red when a job of a run that was not
 * cancelled failed or ran out of time, as the earlier pipeline judges it. It is the job's own only by
 * containing its merge: other merges may be in it too.
 */
export async function baseCi(ci: CiReads, pr: MergedPullRequest, commit: string, mergedAt: Date, now: Date): Promise<BaseCi> {
  const since = new Date(mergedAt.getTime() - 30 * 60_000).toISOString();
  const runs = (await ci.runs(pr.repo, { branch: pr.baseBranch, event: 'push', since, limit: 100 })).sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  const contains = new Map<string, boolean>();
  let covering: string | null = null;
  for (const run of runs) {
    if (!contains.has(run.headSha)) contains.set(run.headSha, run.headSha === commit || (await ci.contains(pr.repo, commit, run.headSha)));
    if (contains.get(run.headSha)) {
      covering = run.headSha;
      break;
    }
  }
  if (covering === null) {
    if (now.getTime() - mergedAt.getTime() >= NO_COVERING_RUN_MINUTES * 60_000) {
      return { settled: true, outcome: 'none', why: `no CI run on ${pr.baseBranch} contained the merge within ${NO_COVERING_RUN_MINUTES} minutes` };
    }
    return { settled: false, why: `no CI run on ${pr.baseBranch} contains the merge yet` };
  }
  const own = runs.filter((run) => run.headSha === covering);
  const going = own.find((run) => run.status !== 'completed');
  if (going) return { settled: false, why: `${going.workflow} on ${pr.baseBranch} has not ended` };
  const failedJobs: { workflow: string; job: string; url: string }[] = [];
  for (const run of own.filter((one) => one.conclusion !== 'cancelled' && one.conclusion !== 'success')) {
    for (const job of (await ci.jobs(pr.repo, run.id, run.attempt)).filter(failed)) failedJobs.push({ workflow: run.workflow, job: job.name, url: job.url || run.url });
  }
  const outcome = failedJobs.length > 0 ? 'red' : own.every((run) => run.conclusion === 'cancelled') ? 'cancelled' : 'green';
  return { settled: true, outcome, commit: covering, runs: own.map((run) => ({ workflow: run.workflow, url: run.url, conclusion: run.conclusion })), failed: failedJobs };
}

// The issues the checks file.

/**
 * The YAML block of every issue the runtime files itself (decided 2026-11-21): a check's finding
 * after a merge, and a review finding a person files from the job's page. It merges by itself, unasked.
 */
export const BLOCK = ['```yaml', 'flow: brownfield', 'auto_merge: true', 'approval: not_required', '```'];

/** A fence longer than any run of backticks in `text`, so the text cannot close it. */
export function fenced(text: string, info = 'text'): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((match) => match[0].length));
  const fence = '`'.repeat(longest + 1);
  return `${fence}${info}\n${text}\n${fence}`;
}

export const oneLine = (text: string, max: number) => {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length <= max ? line : `${line.slice(0, max - 1)}…`;
};

export interface IssueText {
  title: string;
  body: string;
  /** What is written on the issue instead when the same check finds the same thing while it is open. */
  again: string;
}

/** The issue for a flaky test (decided 2026-11-21): fixed text, the facts and the general rules. */
export function flakyIssue(test: FlakyTest, pr: MergedPullRequest): IssueText {
  const { flaky } = test;
  return {
    title: oneLine(`Fix flaky test: ${test.name}`, 200),
    body: [
      ...BLOCK,
      '',
      '## The problem',
      '',
      `The test \`${test.name}\` failed and then passed on the same code, so it passes or fails by chance. AgentsAtWork found it after ${pr.url} merged.`,
      '',
      `- Failed: ${flaky.failedUrl} (CI job "${flaky.job}" of the workflow "${flaky.workflow}")`,
      `- Passed: ${flaky.passedUrl}`,
      '',
      '## What the test printed when it failed',
      '',
      fenced(test.output),
      '',
      '## What to change',
      '',
      'Find why the test passes or fails by chance (state shared with other tests, the order tests run in, the clock, randomness, a race, a service outside the test) and remove that cause.',
      '',
      '## Rules',
      '',
      '- Do not delete the test, skip it, or weaken what it checks.',
      '- Do not add retries, or a longer timeout, as the fix.',
      "- Follow the team's standards on tests.",
      '',
      '## Done when',
      '',
      'The test passes 20 times in a row when run on its own, and the whole test suite passes.',
      '',
    ].join('\n'),
    again: `Failed again by chance: ${flaky.failedUrl} (CI job "${flaky.job}"), found after ${pr.url} merged.`,
  };
}

const secondsText = (seconds: number) => `${Math.round(seconds)} seconds`;

/** The issue for a test step over its limit (decided 2026-11-21): fixed text, the facts and the general rules. */
export function slowIssue(step: SlowStep, pr: MergedPullRequest, limits: SlowTests): IssueText {
  const against =
    step.median === null
      ? `There are fewer than ${MIN_SAMPLES} earlier timings, so it is held to the ceiling of ${secondsText(limits.ceilingSeconds)}.`
      : `The median of its last ${step.samples} runs is ${secondsText(step.median)}, so its limit is ${secondsText(step.limit)} (the ceiling is ${secondsText(limits.ceilingSeconds)}).`;
  return {
    title: oneLine(`Speed up tests: ${step.job}`, 200),
    body: [
      ...BLOCK,
      '',
      '## The problem',
      '',
      `The step "${limits.step}" of the CI job "${step.job}" in the workflow "${step.workflow}" took ${secondsText(step.seconds)} on ${pr.baseBranch} after ${pr.url} merged. ${against}`,
      '',
      `- The run: ${step.url}`,
      '',
      '## What to change',
      '',
      'Find the tests that take the most time and make them faster: share expensive setup, take out waits and sleeps, avoid real network and disk where a test does not need them, and let tests run in parallel where they can.',
      '',
      '## Rules',
      '',
      '- Do not delete or skip tests, and do not weaken what they check.',
      '- Do not change the CI workflow to hide the time.',
      "- Follow the team's standards on tests.",
      '',
      '## Done when',
      '',
      'The test suite runs clearly faster than before, no test is removed or skipped, and the whole suite passes.',
      '',
    ].join('\n'),
    again: `Measured again after ${pr.url} merged: ${secondsText(step.seconds)} against a limit of ${secondsText(step.limit)}: ${step.url}`,
  };
}
