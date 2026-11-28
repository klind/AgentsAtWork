import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ForgeError, type ForgeAdapter, type PullRequestRef, type PullRequestStatus } from '../../src/adapters/forge/forge.js';
import type { JobEvent } from '../../src/runtime/machine/events.js';
import { eventsOf, pollPullRequests } from '../../src/runtime/pull-request/poller.js';
import type { Job } from '../../src/runtime/store/job-store.js';
import { Scenario } from '../support/scenario.js';

const REPO_CONFIG = `stack: node
base_branch: main
approval: not_required
commands: { build: "true", test: "true", test_files: "true {files}", timeout_min: 1, whole_suite_in_session: true }
test_paths: ["test/**"]
migrations: { enabled: false }
coverage: { enabled: false }
protected_paths: []
human_merge_paths: []
required_checks: { source: ruleset }
auto_merge_label: llm-auto-merge
isolation: host
`;

const OPEN: PullRequestStatus = { state: 'OPEN', headSha: 'abc', labels: ['llm-auto-merge'], checks: [], mergeable: 'MERGEABLE', autoMergeEnabled: false };

/** The events that carry a brownfield job from its start to an open pull request. */
const TO_OPEN_PULL_REQUEST: JobEvent[] = [
  { type: 'PreflightPassed' },
  { type: 'WorktreeReady', approval: 'not_required' },
  { type: 'ImplementationCompleted' },
  { type: 'BuildPassed' },
  { type: 'MigrationNotApplicable' },
  { type: 'ReviewRoundCompleted', fixable: 0 },
  { type: 'ProofSettled', result: 'nothing-to-check' },
  { type: 'PullRequestOpened' },
];

describe('the pull request poller', () => {
  let root: string;
  let scenario: Scenario;
  /** What the stand-in code host says about each pull request, by number. */
  let onHost: Record<number, PullRequestStatus | ForgeError>;
  let asked: PullRequestRef[];
  const logged: { message: string; fields?: Record<string, unknown> }[] = [];
  const infos: { message: string; fields?: Record<string, unknown> }[] = [];

  const forge = {
    status: async (pr: PullRequestRef) => {
      asked.push(pr);
      const status = onHost[pr.number]!;
      if (status instanceof ForgeError) throw status;
      return status;
    },
    reviews: async () => [],
  } as unknown as ForgeAdapter;

  const poll = (dryRun = false) =>
    pollPullRequests({ store: scenario.store, forge, runtimeRoot: root, dryRun, pipelineLogins: ['coder-bot'], logger: { info: (message, fields) => infos.push({ message, ...(fields ? { fields } : {}) }), error: (message, fields) => logged.push({ message, ...(fields ? { fields } : {}) }) } });

  /** A job waiting on CI with its pull request on record. */
  async function waiting(number: number, requiredChecks: string[] = ['build']): Promise<Job> {
    const created = await scenario.job();
    mkdirSync(join(root, 'jobs', created.name), { recursive: true });
    writeFileSync(join(root, 'jobs', created.name, 'repo-config.yml'), REPO_CONFIG);
    const job = await scenario.inject(created.id, TO_OPEN_PULL_REQUEST);
    expect(job.state).toBe('AwaitingCi');
    await scenario.store.pullRequestOpened(job.id, { repo: 'acme/api', number, url: `https://github.com/acme/api/pull/${number}`, baseBranch: 'main', headBranch: `agentsatwork/${job.name}`, requiredChecks });
    return job;
  }

  beforeEach(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'agentsatwork-poller-')));
    scenario = await Scenario.start();
    onHost = {};
    asked = [];
    logged.length = 0;
    infos.length = 0;
  });

  afterEach(async () => {
    await scenario.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('completes a job whose pull request was merged, and cancels one whose pull request was closed', async () => {
    const merged = await waiting(7);
    const closed = await waiting(8);
    const open = await waiting(9);
    onHost = { 7: { ...OPEN, state: 'MERGED' }, 8: { ...OPEN, state: 'CLOSED' }, 9: OPEN };
    await poll();

    expect(await scenario.store.get(merged.id)).toMatchObject({ state: 'Merged' });
    expect(await scenario.store.get(closed.id)).toMatchObject({ state: 'Cancelled', reason: 'pull request closed' });
    expect(await scenario.store.get(open.id)).toMatchObject({ state: 'AwaitingCi', autoMerge: true });
    expect((await scenario.store.pullRequestOf(merged.id))!.state).toBe('merged');
    expect((await scenario.store.pullRequestOf(closed.id))!.state).toBe('closed');

    // A job that has ended is no longer asked about.
    asked = [];
    await poll();
    expect(asked.map((pr) => pr.number)).toEqual([9]);
  });

  it('follows the auto-merge label: taking it off hands the merge to a person, putting it back takes it over', async () => {
    const job = await waiting(7);
    onHost = { 7: { ...OPEN, labels: ['bug'] } };
    await poll();
    expect(await scenario.store.get(job.id)).toMatchObject({ state: 'AwaitingCi', autoMerge: false });

    // Nothing has changed, so nothing is reported and the ledger stays as it is.
    const before = (await scenario.store.ledger(job.id)).length;
    await poll();
    expect((await scenario.store.ledger(job.id)).length).toBe(before);

    onHost = { 7: OPEN };
    await poll();
    expect(await scenario.store.get(job.id)).toMatchObject({ state: 'AwaitingCi', autoMerge: true });
  });

  it('completes a parked job whose pull request a person merged', async () => {
    const job = await waiting(7);
    await scenario.store.apply(job.id, { type: 'Fault', reason: 'the disk is full' });
    onHost = { 7: { ...OPEN, state: 'MERGED' } };
    await poll();
    expect((await scenario.store.get(job.id)).state).toBe('Merged');
  });

  it('carries on with the other pull requests when one cannot be read', async () => {
    const unreadable = await waiting(7);
    const merged = await waiting(8);
    onHost = { 7: new ForgeError('gh pr view 7 failed: HTTP 502'), 8: { ...OPEN, state: 'MERGED' } };
    await poll();

    expect((await scenario.store.get(unreadable.id)).state).toBe('AwaitingCi');
    expect((await scenario.store.get(merged.id)).state).toBe('Merged');
    expect(logged).toMatchObject([{ message: 'pull request could not be read', fields: { jobId: unreadable.id, error: 'gh pr view 7 failed: HTTP 502' } }]);
  });

  it('asks about no job that has no pull request on the code host', async () => {
    // A dry-run pull request exists nowhere, so it has no row and is never asked about.
    const created = await scenario.job();
    await scenario.inject(created.id, TO_OPEN_PULL_REQUEST);
    await poll();
    expect(asked).toEqual([]);
  });

  it('parks a job whose pull request has no required checks, once, and never reads that as green', async () => {
    const job = await waiting(7, []);
    onHost = { 7: { ...OPEN, checks: [{ name: 'lint', status: 'SUCCESS' }] } };
    await poll();
    expect(await scenario.store.get(job.id)).toMatchObject({ state: 'NeedsHuman', reason: 'no required checks on the base branch' });
    expect((await scenario.store.pullRequestOf(job.id))!.requiredChecks).toEqual([]);

    // A parked job is not told the same thing again every round.
    const ignored = scenario.logged.length;
    await poll();
    expect(scenario.logged.length).toBe(ignored);
  });

  it('sends a job to a CI fix for red required checks, all of them together, and for no other check', async () => {
    const job = await waiting(7, ['build', 'test', 'lint']);
    // Still running, or red but not required: nothing to fix.
    onHost = { 7: { ...OPEN, checks: [{ name: 'build', status: 'PENDING' }, { name: 'coverage', status: 'FAILURE' }] } };
    await poll();
    expect((await scenario.store.get(job.id)).state).toBe('AwaitingCi');

    onHost = { 7: { ...OPEN, checks: [{ name: 'build', status: 'FAILURE' }, { name: 'test', status: 'TIMED_OUT' }, { name: 'lint', status: 'SUCCESS' }, { name: 'coverage', status: 'FAILURE' }] } };
    // In dry run a fix could not be pushed, so the checks are not acted on.
    await poll(true);
    expect((await scenario.store.get(job.id)).state).toBe('AwaitingCi');
    await poll();
    // The base is looked at first, and only a red check that is the job's own spends a fix.
    expect(await scenario.store.get(job.id)).toMatchObject({ state: 'CheckingBase', counters: { ci_fixes: 0 } });
    const moved = (await scenario.store.ledger(job.id)).findLast((entry) => entry.kind === 'Transition')!;
    expect(moved.detail.event).toEqual({ type: 'ChecksFailed', checks: ['build', 'test'] });
  });

  it('does not judge the checks while a fix is still on its way to the code host', async () => {
    const job = await waiting(7);
    // A fix was made and built, and its push is queued and not out yet: the red check is the old commit's.
    for (const event of [
      { type: 'ChecksFailed', checks: ['build'] },
      { type: 'BaseNotRed', checks: ['build'], why: 'the test passes on main', alsoOnBase: [] },
      { type: 'CiFixCompleted' },
      { type: 'BuildPassed' },
      { type: 'ProofSettled', result: 'proven' },
    ] as JobEvent[]) {
      await scenario.store.apply(job.id, event);
    }
    expect(await scenario.store.get(job.id)).toMatchObject({ state: 'AwaitingCi', counters: { ci_fixes: 1 } });
    onHost = { 7: { ...OPEN, checks: [{ name: 'build', status: 'FAILURE' }] } };
    await poll();
    expect(await scenario.store.get(job.id)).toMatchObject({ state: 'AwaitingCi', counters: { ci_fixes: 1 } });

    // Once the push is out, a check that is still red is a new failure.
    await scenario.settle();
    await poll();
    expect(await scenario.store.get(job.id)).toMatchObject({ state: 'CheckingBase', counters: { ci_fixes: 1 } });
  });

  it('sends a job whose pull request no longer merges to conflict resolution, and not in dry run', async () => {
    const job = await waiting(7);
    // The code host has not worked it out yet: nothing to act on.
    onHost = { 7: { ...OPEN, mergeable: 'UNKNOWN' } };
    await poll();
    expect((await scenario.store.get(job.id)).state).toBe('AwaitingCi');

    onHost = { 7: { ...OPEN, mergeable: 'CONFLICTING' } };
    // In dry run the merge could not be pushed, so the conflict is not acted on.
    await poll(true);
    expect((await scenario.store.get(job.id)).state).toBe('AwaitingCi');
    await poll();
    expect(await scenario.store.get(job.id)).toMatchObject({ state: 'ResolvingConflict', counters: { conflict_resolutions: 1 } });
  });

  it('does not report the conflict again while the merge is still on its way to the code host', async () => {
    const job = await waiting(7);
    for (const event of [{ type: 'ConflictDetected' }, { type: 'ConflictResolved' }, { type: 'BuildPassed' }, { type: 'ProofSettled', result: 'cannot-tell' }] as JobEvent[]) {
      await scenario.store.apply(job.id, event);
    }
    onHost = { 7: { ...OPEN, mergeable: 'CONFLICTING' } };
    await poll();
    expect(await scenario.store.get(job.id)).toMatchObject({ state: 'AwaitingCi', counters: { conflict_resolutions: 1 } });
  });

  it('does not act on what the code host says while it still names the commit the push replaced', async () => {
    const job = await waiting(7);
    for (const event of [{ type: 'ConflictDetected' }, { type: 'ConflictResolved' }, { type: 'BuildPassed' }, { type: 'ProofSettled', result: 'cannot-tell' }] as JobEvent[]) {
      await scenario.store.apply(job.id, event);
    }
    await scenario.settle();
    // The push is out and replaced abc, but for a moment the code host still names abc as the head.
    await scenario.store.pullRequestPushed(job.id, 'abc');
    onHost = { 7: { ...OPEN, mergeable: 'CONFLICTING', checks: [{ name: 'build', status: 'FAILURE' }] } };
    await poll();
    expect(await scenario.store.get(job.id)).toMatchObject({ state: 'AwaitingCi', counters: { conflict_resolutions: 1, ci_fixes: 0 } });
    expect(infos).toEqual([]);

    // Once it names the pushed commit, a conflict is a new one, and which head it named is logged.
    onHost = { 7: { ...OPEN, headSha: 'def', mergeable: 'CONFLICTING' } };
    await poll();
    expect(await scenario.store.get(job.id)).toMatchObject({ state: 'ResolvingConflict', counters: { conflict_resolutions: 2 } });
    expect(infos).toEqual([{ message: 'the code host says the pull request conflicts', fields: { jobId: job.id, pullRequest: 'https://github.com/acme/api/pull/7', headSha: 'def', mergeable: 'CONFLICTING' } }]);
  });

  it('reports a conflict before the checks, and for a job a person drives too', () => {
    const conflicting: PullRequestStatus = { ...OPEN, mergeable: 'CONFLICTING', checks: [{ name: 'build', status: 'FAILURE' }] };
    expect(eventsOf({ autoMerge: true, state: 'AwaitingCi' }, conflicting, 'llm-auto-merge', ['build'])).toEqual([{ type: 'ConflictDetected' }]);
    expect(eventsOf({ autoMerge: false, state: 'HumanDriven' }, { ...conflicting, labels: [] }, 'llm-auto-merge', ['build'])).toEqual([{ type: 'ConflictDetected' }]);
    // A parked job is left alone, and so is one whose work is under way.
    expect(eventsOf({ autoMerge: true, state: 'NeedsHuman' }, conflicting, 'llm-auto-merge', ['build'])).toEqual([]);
    expect(eventsOf({ autoMerge: true, state: 'FixingCi' }, conflicting, 'llm-auto-merge', ['build'])).toEqual([]);
    expect(eventsOf({ autoMerge: true, state: 'AwaitingCi' }, conflicting, 'llm-auto-merge', null)).toEqual([]);
  });

  it('reports green once every required check has passed, and only to a job waiting on CI', () => {
    const waitingJob = { autoMerge: true, state: 'AwaitingCi' } as const;
    const green: PullRequestStatus = { ...OPEN, checks: [{ name: 'build', status: 'SUCCESS' }, { name: 'test', status: 'SKIPPED' }, { name: 'coverage', status: 'FAILURE' }] };
    expect(eventsOf(waitingJob, green, 'llm-auto-merge', ['build', 'test'])).toEqual([{ type: 'ChecksPassed' }]);
    // A required check that has not reported, or is still running, is not green.
    expect(eventsOf(waitingJob, green, 'llm-auto-merge', ['build', 'test', 'lint'])).toEqual([]);
    expect(eventsOf(waitingJob, { ...green, checks: [{ name: 'build', status: 'PENDING' }] }, 'llm-auto-merge', ['build'])).toEqual([]);
    // Not again once the job has moved on, and not in dry run or while a push is on its way.
    expect(eventsOf({ ...waitingJob, state: 'ReadyToMerge' }, green, 'llm-auto-merge', ['build'])).toEqual([]);
    expect(eventsOf(waitingJob, green, 'llm-auto-merge', null)).toEqual([]);
  });

  it('starts the CI fix only once every required check has ended, so one session gets every red check', () => {
    const waitingJob = { autoMerge: true, state: 'AwaitingCi' } as const;
    const required = ['build', 'test', 'e2e'];
    const at = (e2e: string) => ({ ...OPEN, checks: [{ name: 'build', status: 'FAILURE' }, { name: 'test', status: 'SUCCESS' }, { name: 'e2e', status: e2e }] });
    // A check still running, or not reported at all, holds the fix back.
    expect(eventsOf(waitingJob, at('IN_PROGRESS'), 'llm-auto-merge', required)).toEqual([]);
    expect(eventsOf(waitingJob, at('PENDING'), 'llm-auto-merge', required)).toEqual([]);
    expect(eventsOf(waitingJob, { ...OPEN, checks: at('SUCCESS').checks.slice(0, 2) }, 'llm-auto-merge', required)).toEqual([]);
    // Once all have ended, every red one goes to the fix together, a cancelled one too.
    expect(eventsOf(waitingJob, at('CANCELLED'), 'llm-auto-merge', required)).toEqual([{ type: 'ChecksFailed', checks: ['build', 'e2e'] }]);
    expect(eventsOf(waitingJob, at('SUCCESS'), 'llm-auto-merge', required)).toEqual([{ type: 'ChecksFailed', checks: ['build'] }]);
  });

  it('reports a pull request that came back unmerged from the code host only when nothing is wrong with it', () => {
    const merging = { autoMerge: true, state: 'Merging' } as const;
    const green: PullRequestStatus = { ...OPEN, checks: [{ name: 'build', status: 'SUCCESS' }] };
    expect(eventsOf(merging, green, 'llm-auto-merge', ['build'], true)).toEqual([{ type: 'MergeEvicted', reason: expect.stringContaining('in no merge queue') }]);
    expect(eventsOf(merging, green, 'llm-auto-merge', ['build'], false)).toEqual([]);
    // A red check goes to a fix, and a removed label is the veto.
    expect(eventsOf(merging, { ...green, checks: [{ name: 'build', status: 'FAILURE' }] }, 'llm-auto-merge', ['build'], true)).toEqual([{ type: 'ChecksFailed', checks: ['build'] }]);
    expect(eventsOf(merging, { ...green, labels: [] }, 'llm-auto-merge', ['build'], true)).toEqual([{ type: 'AutoMergeLabelRemoved' }]);
  });

  it('reads a merge or a close before anything else the pull request says', () => {
    const waitingJob = { autoMerge: true, state: 'AwaitingCi' } as const;
    expect(eventsOf(waitingJob, { ...OPEN, state: 'MERGED', labels: [] }, 'llm-auto-merge', [])).toEqual([{ type: 'PullRequestMerged' }]);
    expect(eventsOf({ ...waitingJob, autoMerge: false }, { ...OPEN, state: 'CLOSED' }, 'llm-auto-merge', ['build'])).toEqual([{ type: 'PullRequestClosed' }]);
    expect(eventsOf({ ...waitingJob, autoMerge: false }, OPEN, 'llm-auto-merge', ['build'])).toEqual([{ type: 'AutoMergeLabelAdded' }]);
    expect(eventsOf(waitingJob, OPEN, 'llm-auto-merge', ['build'])).toEqual([]);
    // Both facts are reported: who owns the merge, and that nothing is required.
    expect(eventsOf(waitingJob, { ...OPEN, labels: [] }, 'llm-auto-merge', [])).toEqual([{ type: 'AutoMergeLabelRemoved' }, { type: 'NoRequiredChecks' }]);
    // A job a person drives keeps its label tracking, and its checks stay with the person.
    expect(eventsOf({ autoMerge: false, state: 'HumanDriven' }, { ...OPEN, labels: [] }, 'llm-auto-merge', [])).toEqual([]);
  });
});
