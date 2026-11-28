import { describe, expect, it } from 'vitest';
import type { CiJob, CiRun } from '../../src/adapters/forge/forge.js';
import { nodeStack } from '../../src/adapters/stack/node/node.js';
import { issueSpec } from '../../src/runtime/intake/issues.js';
import {
  baseCi,
  flakyIssue,
  flakyJobs,
  flakyTests,
  measure,
  slowIssue,
  slowLimit,
  slowSteps,
  type MergedPullRequest,
} from '../../src/runtime/postmerge/postmerge.js';
import type { SlowTests } from '../../src/runtime/repo/repo-config.js';
import { parseSpec } from '../../src/runtime/spec/spec.js';
import { fakeCi } from '../support/ci.js';

const PR: MergedPullRequest = { repo: 'acme/api', number: 7, url: 'https://github.com/acme/api/pull/7', baseBranch: 'main', headBranch: 'agentsatwork/abc-health' };
const LIMITS: SlowTests = { step: 'Test', ceilingSeconds: 480, trendPercent: 25, minRiseSeconds: 45, maxTrendFindings: 3 };

let nextId = 1;
const run = (fields: Partial<CiRun>): CiRun => ({
  id: nextId++,
  workflow: 'ci',
  event: 'pull_request',
  headBranch: PR.headBranch,
  headSha: 'head',
  attempt: 1,
  status: 'completed',
  conclusion: 'success',
  createdAt: '2026-11-21T10:00:00Z',
  url: `https://github.com/acme/api/actions/runs/${nextId}`,
  ...fields,
});
const job = (name: string, conclusion: string | null, fields: Partial<CiJob> = {}): CiJob => ({
  id: nextId++,
  name,
  status: 'completed',
  conclusion,
  url: `https://github.com/acme/api/actions/runs/1/job/${nextId}`,
  steps: [],
  ...fields,
});
const testStep = (seconds: number, name = 'Test') => ({ name, conclusion: 'success', startedAt: '2026-11-21T10:00:00Z', completedAt: new Date(Date.parse('2026-11-21T10:00:00Z') + seconds * 1000).toISOString() });

describe('finding flaky CI jobs', () => {
  it('takes a job that failed in one attempt and passed in a later one of the same run', async () => {
    const rerun = run({ attempt: 2 });
    const failedJob = job('test', 'failure');
    const passedJob = job('test', 'success');
    const ci = fakeCi({ runs: [rerun, run({})], jobs: { [`${rerun.id}:1`]: [failedJob, job('lint', 'success')], [`${rerun.id}:2`]: [passedJob, job('lint', 'success')] } });
    const { jobs, unread } = await flakyJobs(ci, PR, new Date('2026-11-21T12:00:00Z'));
    expect(jobs).toEqual([{ workflow: 'ci', job: 'test', failedJobId: failedJob.id, failedUrl: failedJob.url, passedUrl: passedJob.url }]);
    expect(unread).toEqual([]);
  });

  it("takes a job that failed in one merge queue run and passed in a later one, unless a commit came between, and names a run it cannot read", async () => {
    const queue = (createdAt: string) => run({ event: 'merge_group', headBranch: 'gh-readonly-queue/main/pr-7-abc', createdAt });
    const first = queue('2026-11-21T10:00:00Z');
    const second = queue('2026-11-21T10:30:00Z');
    const third = queue('2026-11-21T11:00:00Z');
    const other = run({ event: 'merge_group', headBranch: 'gh-readonly-queue/main/pr-8-abc' });
    const broken = run({ attempt: 2 });
    const failedJob = job('test', 'failure');
    const passedJob = job('test', 'success');
    const ci = fakeCi({
      runs: [first, second, third, other, broken],
      jobs: { [`${first.id}:1`]: [failedJob], [`${second.id}:1`]: [passedJob], [`${third.id}:1`]: [job('test', 'success')], [`${other.id}:1`]: [job('test', 'failure')] },
      unreadable: [broken.id],
    });
    const found = await flakyJobs(ci, PR, new Date('2026-11-21T12:00:00Z'));
    expect(found.jobs.map((one) => [one.failedJobId, one.passedUrl])).toEqual([[failedJob.id, passedJob.url]]);
    expect(found.unread).toEqual([`ci run ${broken.url}: HTTP 502`]);

    // A commit of the pull request between the failure and the pass means the code changed.
    const changed = await flakyJobs({ ...ci, commitTimes: async () => ['2026-11-21T10:10:00Z', '2026-11-21T10:40:00Z'] }, PR, new Date('2026-11-21T12:00:00Z'));
    expect(changed.jobs).toEqual([]);
  });

  it('reads the tests from the failed log, and takes a log naming none or more than five for the machine', async () => {
    const one = { workflow: 'ci', job: 'test', failedJobId: 1, failedUrl: 'f1', passedUrl: 'p1' };
    const none = { ...one, job: 'e2e', failedJobId: 2 };
    const many = { ...one, job: 'unit', failedJobId: 3 };
    const ci = fakeCi({
      runs: [],
      jobs: {},
      logs: {
        1: ' FAIL  src/user.test.ts > UserService > saves profile\nAssertionError: expected 1 to be 2\n',
        2: 'Error: lost connection to the runner\n',
        3: Array.from({ length: 6 }, (_, i) => ` FAIL  a.test.ts > t${i}`).join('\n'),
      },
    });
    const { tests, machine } = await flakyTests(ci, 'acme/api', [one, none, many], (log) => nodeStack.failedTests(log));
    expect(tests.map((test) => [test.name, test.flaky.failedJobId])).toEqual([['src/user.test.ts > UserService > saves profile', 1]]);
    expect(machine).toEqual(['ci / e2e: its log names no failed test', 'ci / unit: its log names 6 failed tests']);
  });
});

describe('the slow-suite limits', () => {
  it('hold a step to the ceiling below three earlier timings, and otherwise to its trend, never above the ceiling', () => {
    expect(slowLimit([100, 100], LIMITS)).toEqual({ limit: 480, median: null });
    // 25% over a median of 100 is 125, but at least 45 seconds over it: 145.
    expect(slowLimit([90, 100, 110], LIMITS)).toEqual({ limit: 145, median: 100 });
    // 25% over 300 is 375, more than 345.
    expect(slowLimit([300, 300, 300, 300], LIMITS)).toEqual({ limit: 375, median: 300 });
    expect(slowLimit([450, 450, 450], LIMITS).limit).toBe(480);
  });

  it("times the merge's test steps once its runs have ended, from the merge queue's run when the push run reused it", async () => {
    const push = run({ event: 'push', headBranch: 'main', headSha: 'merge', status: 'in_progress', conclusion: null });
    const ci = fakeCi({ runs: [push], jobs: {} });
    expect(await measure(ci, PR, 'merge', 'Test')).toEqual({ ready: false, why: 'ci has not ended' });
    expect(await measure(fakeCi({ runs: [], jobs: {} }), PR, 'merge', 'Test')).toEqual({ ready: false, why: 'no CI run on the base branch for the merge yet' });

    push.status = 'completed';
    push.conclusion = 'success';
    const queued = run({ event: 'merge_group', headBranch: 'gh-readonly-queue/main/pr-7-x', headSha: 'merge' });
    const timedJob = job('test', 'success', { steps: [testStep(200)] });
    const reused = fakeCi({ runs: [push, queued], jobs: { [`${push.id}:1`]: [job('test', 'success', { steps: [{ name: 'Checkout', conclusion: 'success', startedAt: null, completedAt: null }] })], [`${queued.id}:1`]: [timedJob] } });
    expect(await measure(reused, PR, 'merge', 'Test')).toMatchObject({ ready: true, timed: [{ workflow: 'ci', job: 'test', seconds: 200, url: timedJob.url }] });
  });

  it('keeps steps over their limits, drops trend-only ones when too many cross at once, and always keeps those over the ceiling', async () => {
    const earlier = Array.from({ length: 4 }, (_, i) => run({ event: 'push', headBranch: 'main', headSha: `old${i}`, createdAt: `2026-11-2${i}T10:00:00Z` }));
    const names = ['a', 'b', 'c', 'd', 'e'];
    const jobs: Record<string, CiJob[]> = {};
    for (const old of earlier) jobs[`${old.id}:1`] = names.map((name) => job(name, 'success', { steps: [testStep(100)] }));
    const ci = fakeCi({ runs: earlier, jobs });
    const timed = (seconds: number[]) => seconds.map((s, i) => ({ workflow: 'ci', job: names[i]!, seconds: s, url: `u${i}` }));

    const two = await slowSteps(ci, PR, 'merge', timed([200, 200, 100]), LIMITS);
    expect(two.map((step) => [step.job, step.limit, step.median, step.samples, step.overCeiling])).toEqual([
      ['a', 145, 100, 4, false],
      ['b', 145, 100, 4, false],
    ]);
    // Four over their trend at once, more than three: the runners were slow that day. The one over the ceiling stays.
    const many = await slowSteps(ci, PR, 'merge', timed([200, 200, 200, 200, 500]), LIMITS);
    expect(many.map((step) => step.job)).toEqual(['e']);
  });
});

describe("following the base branch's CI after the merge", () => {
  const mergedAt = new Date('2026-11-21T10:00:00Z');

  it('waits for a run that contains the merge, and gives up looking after 15 minutes', async () => {
    const before = run({ event: 'push', headBranch: 'main', headSha: 'older', createdAt: '2026-11-21T09:50:00Z' });
    const ci = fakeCi({ runs: [before], jobs: {} });
    expect(await baseCi(ci, PR, 'merge', mergedAt, new Date('2026-11-21T10:05:00Z'))).toEqual({ settled: false, why: 'no CI run on main contains the merge yet' });
    expect(await baseCi(ci, PR, 'merge', mergedAt, new Date('2026-11-21T10:16:00Z'))).toMatchObject({ settled: true, outcome: 'none' });
  });

  it('takes the first commit that contains the merge, waits while its runs go on, and is red with the failed jobs', async () => {
    const later = run({ event: 'push', headBranch: 'main', headSha: 'after', createdAt: '2026-11-21T10:02:00Z', status: 'in_progress', conclusion: null });
    const lint = run({ event: 'push', headBranch: 'main', headSha: 'after', createdAt: '2026-11-21T10:02:01Z', workflow: 'lint' });
    const ci = fakeCi({ runs: [later, lint], jobs: { [`${later.id}:1`]: [job('test', 'failure'), job('build', 'success')] }, contains: (ancestor, commit) => ancestor === 'merge' && commit === 'after' });
    expect(await baseCi(ci, PR, 'merge', mergedAt, new Date('2026-11-21T10:05:00Z'))).toEqual({ settled: false, why: 'ci on main has not ended' });
    later.status = 'completed';
    later.conclusion = 'failure';
    const red = await baseCi(ci, PR, 'merge', mergedAt, new Date('2026-11-21T10:20:00Z'));
    expect(red).toMatchObject({ settled: true, outcome: 'red', commit: 'after', failed: [{ workflow: 'ci', job: 'test' }] });
  });

  it('is green when nothing failed, and cancelled when every run was', async () => {
    const own = run({ event: 'push', headBranch: 'main', headSha: 'merge', createdAt: '2026-11-21T10:01:00Z' });
    expect(await baseCi(fakeCi({ runs: [own], jobs: {} }), PR, 'merge', mergedAt, new Date())).toMatchObject({ outcome: 'green' });
    own.conclusion = 'cancelled';
    expect(await baseCi(fakeCi({ runs: [own], jobs: {} }), PR, 'merge', mergedAt, new Date())).toMatchObject({ outcome: 'cancelled' });
  });
});

describe('the issues a check files', () => {
  const asSpec = (title: string, body: string) => {
    const read = issueSpec({ number: 40, title, body, author: 'coder-bot', url: '' }, 'acme/api');
    if (!('text' in read)) throw new Error(read.problems.join('; '));
    return parseSpec(read.text, 'acme/api#40');
  };

  it('file a flaky test as a job that merges by itself, with what the test printed in a fence it cannot close', () => {
    const text = flakyIssue(
      { name: 'saves profile', output: 'expected ```x``` to be y', flaky: { workflow: 'ci', job: 'test', failedJobId: 1, failedUrl: 'https://f', passedUrl: 'https://p' } },
      PR,
    );
    expect(text.title).toBe('Fix flaky test: saves profile');
    expect(text.body).toContain('````text\nexpected ```x``` to be y\n````');
    expect(asSpec(text.title, text.body)).toMatchObject({ flow: 'brownfield', autoMerge: true, approval: 'not_required', title: 'Fix flaky test: saves profile' });
    expect(text.again).toBe('Failed again by chance: https://f (CI job "test"), found after https://github.com/acme/api/pull/7 merged.');
  });

  it('file a slow step with its timing and limit', () => {
    const text = slowIssue({ workflow: 'ci', job: 'test', seconds: 200, url: 'https://run', limit: 145, median: 100, samples: 4, overCeiling: false }, PR, LIMITS);
    expect(text.title).toBe('Speed up tests: test');
    expect(text.body).toContain('took 200 seconds on main after https://github.com/acme/api/pull/7 merged. The median of its last 4 runs is 100 seconds, so its limit is 145 seconds');
    expect(asSpec(text.title, text.body)).toMatchObject({ autoMerge: true, approval: 'not_required' });
  });
});
