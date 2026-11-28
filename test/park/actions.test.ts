import { describe, expect, it } from 'vitest';
import { transition } from '../../src/runtime/machine/machine.js';
import { COUNTERS, DEFAULT_POLICY } from '../../src/runtime/machine/policy.js';
import { personActions } from '../../src/runtime/park/actions.js';
import { newJob } from '../support/drive.js';

/**
 * The list of what a person can do with a parked job states how the runtime behaves (decided
 * 2026-11-21). These tests hold the two together: when a park reacts differently, the list is wrong,
 * and one of these fails.
 */
const BUDGET = { job_hours: 6, job_cost_usd: 25, job_tokens: 8_000_000, job_turns: 1500 };
const text = personActions({
  caps: DEFAULT_POLICY.caps,
  budget: BUDGET,
  jobPage: 'http://127.0.0.1:5199/dashboard/jobs/j1',
  pullRequest: 'https://github.com/acme/api/pull/7',
  issue: 'https://github.com/acme/api/issues/12',
  branch: 'agentsatwork/x',
  autoMergeLabel: 'agentsatwork:merge',
});
const policy = DEFAULT_POLICY;

describe('what a person can do with a parked job', () => {
  it('names the real places and values of this job', () => {
    expect(text).toContain('the Resume button on the job\'s page on the dashboard, http://127.0.0.1:5199/dashboard/jobs/j1');
    expect(text).toContain('Where: the pull request, https://github.com/acme/api/pull/7, or the issue, https://github.com/acme/api/issues/12.');
    expect(text).toContain('the branch agentsatwork/x');
    expect(text).toContain('`agentsatwork:merge`');
    expect(text).toContain('6 hours, $25, 8000000 tokens, 1500 turns');
    for (const counter of COUNTERS) expect(text).toContain(`${counter} ${policy.caps[counter]}`);
  });

  it('says Resume takes commits in first, counts every loop from zero, and goes back where the job stopped', () => {
    const parked = newJob({ state: 'NeedsHuman', resumeState: 'Fixing', reason: 'x', counters: { ...newJob().counters, review_rounds: 4 } });
    const resumed = transition(parked, { type: 'ResumeRequested', by: 'test' }, policy);
    expect(resumed.accepted && resumed.to).toBe('Fixing');
    expect(resumed.accepted && resumed.effects[0]).toEqual({ kind: 'take-in' });
    expect(resumed.accepted && resumed.job.counters.review_rounds).toBe(0);
    expect(text).toContain('Commits a person pushed to the job\'s branch since the park are taken in');
    expect(text).toContain('A job with no pull request yet goes back to the step it stopped at');
    expect(text).toContain('Every loop counts from zero again');

    // With a pull request, the job goes to waiting for its checks, whatever it stopped at.
    const published = transition(newJob({ state: 'Fixing', published: true }), { type: 'Fault', reason: 'x' }, policy);
    expect(published.accepted && published.job.resumeState).toBe('AwaitingCi');
    expect(text).toContain('A job with a pull request goes to waiting for its checks');
  });

  it('says a cancel, a merge by hand, and a closed pull request end a parked job, and the label is recorded', () => {
    const parked = newJob({ state: 'NeedsHuman', resumeState: 'AwaitingCi', published: true, reason: 'x' });
    const cancelled = transition(parked, { type: 'CancelRequested', by: 'dashboard' }, policy);
    expect(cancelled.accepted && cancelled.to).toBe('Cancelled');
    const merged = transition(parked, { type: 'PullRequestMerged' }, policy);
    expect(merged.accepted && merged.to).toBe('Merged');
    const closed = transition(parked, { type: 'PullRequestClosed' }, policy);
    expect(closed.accepted && closed.to).toBe('Cancelled');
    const labelled = transition(parked, { type: 'AutoMergeLabelAdded' }, policy);
    expect(labelled.accepted && labelled.to).toBe('NeedsHuman');
    expect(labelled.accepted && labelled.job.autoMerge).toBe(true);
    expect(text).toContain('the job ends as merged');
    expect(text).toContain('closing its pull request, cancels it too');
    expect(text).toContain('it is recorded while the job is parked, and acted on after Resume');
  });

  it('leaves out what the job does not have', () => {
    const bare = personActions({ caps: policy.caps, budget: BUDGET, jobPage: null, pullRequest: null, issue: null, branch: null, autoMergeLabel: null });
    expect(bare).toContain('Where: nowhere for this job: it has no pull request and no issue.');
    expect(bare).toContain('the branch (the job has none yet)');
    expect(bare).toContain('It does nothing for a job with no pull request.');
  });
});
