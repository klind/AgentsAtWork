import { describe, expect, it } from 'vitest';
import type { BudgetCap, JobEvent } from '../../src/runtime/machine/events.js';
import { transition } from '../../src/runtime/machine/machine.js';
import { DEFAULT_POLICY, zeroCounters } from '../../src/runtime/machine/policy.js';
import { drive, newJob, repeat } from '../support/drive.js';

const caps = DEFAULT_POLICY.caps;

const outOfBudget = (cap: BudgetCap): JobEvent => ({
  type: 'BudgetExceeded',
  cap,
  spent: { costUsd: 25.1, tokens: 8_012_345, turns: 1512, hours: 6.02 },
  budget: { job_cost_usd: 25, job_tokens: 8_000_000, job_turns: 1500, job_hours: 6 },
});

describe('caps park rather than error', () => {
  it('parks when build repairs run out', () => {
    const loop: JobEvent[] = [{ type: 'BuildFailed' }, { type: 'BuildRepairCompleted' }];
    const { job, effects } = drive(newJob({ state: 'BuildGate' }), [
      ...repeat(caps.build_repairs, loop),
      { type: 'BuildFailed' },
    ]);
    expect(job.state).toBe('NeedsHuman');
    expect(job.reason).toBe('cap reached: build_repairs');
    expect(job.resumeState).toBe('BuildGate');
    // Before the pull request, the work goes to the code host, and the park is explained, before anyone is told.
    expect(effects).toEqual([{ kind: 'kill-session' }, { kind: 'publish-work' }, { kind: 'triage' }, { kind: 'notify', about: 'parked' }]);
  });

  it('names the loop that reached its cap, for every loop that parks, and none on another park', () => {
    const spent = { ...zeroCounters(), build_repairs: caps.build_repairs, migrations: caps.migrations, session_recoveries: caps.session_recoveries + 1 };
    const loop = (state: 'BuildGate' | 'Migrating' | 'Implementing', event: JobEvent) => {
      const result = transition(newJob({ state, counters: spent }), event, DEFAULT_POLICY);
      if (!result.accepted) throw new Error(result.why);
      expect(result.to).toBe('NeedsHuman');
      return result.loop;
    };
    expect(loop('BuildGate', { type: 'BuildFailed' })).toBe('build_repairs');
    expect(loop('Migrating', { type: 'MigrationCompleted' })).toBe('migrations');
    expect(loop('Implementing', { type: 'SessionInterrupted' })).toBe('session_recoveries');
    expect(loop('Implementing', { type: 'Fault', reason: 'harness crashed' })).toBeUndefined();
  });

  it('publishes nothing at a park once the pull request holds the work', () => {
    const { effects } = drive(newJob({ state: 'FixingCi', published: true }), [{ type: 'Fault', reason: 'harness crashed' }]);
    expect(effects).toEqual([{ kind: 'kill-session' }, { kind: 'triage' }, { kind: 'notify', about: 'parked' }]);
  });

  it('explains every park before telling of it, but the one it lifts by itself after a usage limit', () => {
    const budget = drive(newJob({ state: 'Reviewing', published: true }), [outOfBudget('job_cost_usd')]);
    expect(budget.effects).toEqual([{ kind: 'kill-session' }, { kind: 'triage' }, { kind: 'notify', about: 'parked' }]);
    const limited = drive(newJob({ state: 'Implementing', published: true }), [{ type: 'RateLimited', resetAt: '2026-09-19T18:00:00Z' }]);
    expect(limited.effects.some((effect) => effect.kind === 'triage')).toBe(false);
  });

  it('remembers what a park that waits for a person looks like, apart from a fault', () => {
    const { job, effects } = drive(newJob({ state: 'Fixing' }), [{ type: 'PersonNeeded', about: 'disagreement', reason: 'the engineer declined finding r1 a second time' }]);
    expect(job.state).toBe('NeedsHuman');
    expect(job.reason).toBe('the engineer declined finding r1 a second time');
    expect(job.resumeState).toBe('Fixing');
    expect(effects).toEqual([{ kind: 'kill-session' }, { kind: 'publish-work' }, { kind: 'remember-park' }, { kind: 'triage' }, { kind: 'notify', about: 'parked' }]);
  });

  it('parks when the migration check keeps reporting pending changes', () => {
    const written: JobEvent[] = [{ type: 'MigrationCompleted' }, { type: 'BuildPassed' }];
    const { job } = drive(newJob({ state: 'Migrating' }), [
      ...repeat(caps.migrations, written),
      { type: 'MigrationCompleted' },
    ]);
    expect(job.state).toBe('NeedsHuman');
    expect(job.reason).toContain('cap reached: migrations');
    expect(job.resumeState).toBe('Migrating');
  });

  it('parks when review rounds run out with findings still open', () => {
    const round: JobEvent[] = [
      { type: 'ReviewRoundCompleted', fixable: 1 },
      { type: 'FixCompleted' },
      { type: 'BuildPassed' },
      { type: 'MigrationNotApplicable' },
    ];
    const { job } = drive(newJob({ state: 'Reviewing' }), [
      ...repeat(caps.review_rounds, round),
      { type: 'ReviewRoundCompleted', fixable: 1 },
    ]);
    expect(job.state).toBe('NeedsHuman');
    expect(job.reason).toBe('cap reached: review_rounds');
  });

  it('lets a clean round through even when the review cap is spent', () => {
    const spent = newJob({ state: 'Reviewing', counters: { ...zeroCounters(), review_rounds: caps.review_rounds } });
    expect(drive(spent, [{ type: 'ReviewRoundCompleted', fixable: 0 }]).job.state).toBe('ProvingTests');
  });

  it('parks when the fix_proof sessions run out and the tests still pass with the code undone, unlike coverage', () => {
    const fix: JobEvent[] = [{ type: 'NotProven' }, { type: 'ProofFixCompleted' }, { type: 'BuildPassed' }];
    const { job } = drive(newJob({ state: 'ProvingTests', published: true }), [...repeat(caps.proof_fixes, fix), { type: 'NotProven' }]);
    expect(job.state).toBe('NeedsHuman');
    expect(job.reason).toBe('cap reached: proof_fixes');
    // Once the pull request is open, a resume goes back to the poller, as from the build gate.
    expect(job.resumeState).toBe('AwaitingCi');
  });

  it('never lets coverage block: out of top-ups means carry on', () => {
    const topUp: JobEvent[] = [
      { type: 'CoverageBelowTarget' },
      { type: 'CoverageTopUpCompleted' },
      { type: 'BuildPassed' },
      { type: 'MigrationNotApplicable' },
      { type: 'ReviewRoundCompleted', fixable: 0 },
    ];
    const { job } = drive(newJob({ flow: 'greenfield', state: 'CoverageGate' }), [
      ...repeat(caps.coverage_topups, topUp),
      { type: 'CoverageBelowTarget' },
    ]);
    expect(job.state).toBe('ProvingTests');
    expect(job.coverageDone).toBe(true);
  });

  it('parks when CI fixes run out', () => {
    // A red check is the job's own once the base is found not to fail the same tests.
    const red: JobEvent[] = [
      { type: 'ChecksFailed', checks: ['build'] },
      { type: 'BaseNotRed', checks: ['build'], why: 'the test passes on main', alsoOnBase: [] },
    ];
    const fix: JobEvent[] = [...red, { type: 'CiFixCompleted' }, { type: 'BuildPassed' }, { type: 'ProofSettled', result: 'proven' }];
    const { job } = drive(newJob({ state: 'AwaitingCi', published: true }), [...repeat(caps.ci_fixes, fix), ...red]);
    expect(job.state).toBe('NeedsHuman');
    expect(job.reason).toBe('cap reached: ci_fixes');
  });

  it('never parks on questions: past the cap it says so once, then only records them', () => {
    const question: JobEvent = { type: 'QuestionAsked', reviewer: 'bob', reviewIds: [2] };
    const round: JobEvent[] = [question, { type: 'QuestionAnswered' }];
    const answered = drive(
      newJob({ state: 'ReadyToMerge', published: true }),
      repeat(caps.question_rounds, round),
    ).job;
    expect(answered.counters.question_rounds).toBe(caps.question_rounds);

    const told = drive(answered, [question]);
    expect(told.job.state).toBe('ReadyToMerge');
    expect(told.effects).toEqual([{ kind: 'comment', about: 'question-limit-reached' }]);

    // A person asked, so it is a transition and lands in the ledger, but nothing happens.
    const later = drive(told.job, [question]);
    expect(later.job).toEqual(told.job);
    expect(later.effects).toEqual([]);
  });

  it('parks on a job-wide budget cap from any working state, saying which level and how much was used', () => {
    const reason = (cap: BudgetCap) => {
      const { job } = drive(newJob({ state: 'Implementing' }), [outOfBudget(cap)]);
      expect(job.state).toBe('NeedsHuman');
      return job.reason;
    };
    expect(reason('job_cost_usd')).toBe('budget used up: cost, $25.10 of $25.00');
    expect(reason('job_hours')).toBe('budget used up: time, 6.02 of 6 hours');
    expect(reason('job_tokens')).toBe('budget used up: tokens, 8,012,345 of 8,000,000 tokens');
    expect(reason('job_turns')).toBe('budget used up: turns, 1,512 of 1,500 turns');
  });
});

describe('resume', () => {
  it('returns to the parked state, resets the caps, and reports what was consumed', () => {
    const parked = drive(newJob({ state: 'BuildGate' }), [
      ...repeat(caps.build_repairs, [{ type: 'BuildFailed' }, { type: 'BuildRepairCompleted' }] as JobEvent[]),
      { type: 'BuildFailed' },
    ]).job;

    const result = transition(parked, { type: 'ResumeRequested', by: 'kristian' }, DEFAULT_POLICY);
    if (!result.accepted) throw new Error(result.why);
    expect(result.to).toBe('BuildGate');
    expect(result.consumed?.build_repairs).toBe(caps.build_repairs);
    expect(result.job.counters).toEqual(zeroCounters());
    expect(result.job.resumeState).toBeNull();
    expect(result.job.reason).toBeNull();
    // What a person did while the job was parked is taken in before any work.
    expect(result.effects).toEqual([{ kind: 'take-in' }, { kind: 'build' }]);
  });

  it('sends post-PR work back to the poller instead of replaying a lost request', () => {
    const { job } = drive(newJob({ state: 'FixingCi', published: true }), [
      { type: 'Fault', reason: 'harness crashed' },
      { type: 'ResumeRequested', by: 'kristian' },
    ]);
    expect(job.state).toBe('AwaitingCi');
  });

  it('also goes back to the poller when a post-PR fix parked in the local build', () => {
    const { job } = drive(newJob({ state: 'BuildGate', published: true }), [
      { type: 'Fault', reason: 'disk full' },
      { type: 'ResumeRequested', by: 'kristian' },
    ]);
    expect(job.state).toBe('AwaitingCi');
  });

  it('goes back to the poller when a post-PR round parked in its proof, and proves again where it parked before the pull request', () => {
    const after = drive(newJob({ state: 'ProvingTests', published: true }), [
      { type: 'Fault', reason: 'disk full' },
      { type: 'ResumeRequested', by: 'kristian' },
    ]);
    expect(after.job.state).toBe('AwaitingCi');
    const before = drive(newJob({ state: 'ProvingTests' }), [
      { type: 'Fault', reason: 'disk full' },
      { type: 'ResumeRequested', by: 'kristian' },
    ]);
    expect(before.job.state).toBe('ProvingTests');
    expect(before.effects).toEqual([{ kind: 'take-in' }, { kind: 'prove' }]);
  });

  it('re-runs the pre-job check after a failed one is fixed', () => {
    const { path, effects } = drive(newJob(), [
      { type: 'PreflightFailed', reason: 'coder token expired' },
      { type: 'ResumeRequested', by: 'kristian' },
    ]);
    expect(path).toEqual(['Received', 'NeedsHuman', 'Received']);
    expect(effects).toEqual([{ kind: 'take-in' }, { kind: 'preflight' }]);
  });
});

describe('sessions', () => {
  it('parks on a rate limit and schedules its own resume', () => {
    const { job, effects } = drive(newJob({ state: 'Implementing' }), [
      { type: 'RateLimited', resetAt: '2026-09-19T18:00:00Z' },
    ]);
    expect(job.state).toBe('NeedsHuman');
    expect(job.resumeState).toBe('Implementing');
    expect(effects).toEqual([
      { kind: 'kill-session' },
      { kind: 'publish-work' },
      { kind: 'schedule-resume', at: '2026-09-19T18:00:00Z' },
      { kind: 'notify', about: 'parked' },
    ]);
  });

  it('recovers within budget, re-grounds once past it, then parks', () => {
    const interrupted: JobEvent = { type: 'SessionInterrupted' };
    const first = drive(newJob({ state: 'Implementing' }), [interrupted]);
    expect(first.job.state).toBe('Implementing');
    expect(first.effects).toEqual([{ kind: 'recover-session', mode: 'resume-or-restart' }]);

    const second = drive(first.job, [interrupted]);
    expect(second.job.state).toBe('Implementing');
    expect(second.effects).toEqual([{ kind: 'recover-session', mode: 'reground' }]);

    const third = drive(second.job, [interrupted]);
    expect(third.job.state).toBe('NeedsHuman');
    expect(third.job.reason).toBe('cap reached: session_recoveries');
  });

  it('resumes a session a restart cut off without using a recovery, however often', () => {
    const restarted: JobEvent = { type: 'SessionInterrupted', restart: true };
    const third = drive(newJob({ state: 'Implementing' }), [restarted, restarted, restarted]);
    expect(third.job.state).toBe('Implementing');
    expect(third.job.counters.session_recoveries).toBe(0);
    expect(third.effects).toEqual([{ kind: 'recover-session', mode: 'resume-or-restart' }]);
  });

  it('ignores session events in states that run no session', () => {
    const result = transition(newJob({ state: 'AwaitingCi' }), { type: 'SessionInterrupted' }, DEFAULT_POLICY);
    expect(result.accepted).toBe(false);
  });
});
