import { describe, expect, it } from 'vitest';
import type { JobEvent } from '../../src/runtime/machine/events.js';
import { transition } from '../../src/runtime/machine/machine.js';
import { DEFAULT_POLICY, zeroCounters } from '../../src/runtime/machine/policy.js';
import type { State } from '../../src/runtime/machine/states.js';
import { TO_AWAITING_CI, TO_REVIEWING, drive, newJob } from '../support/drive.js';

describe('brownfield', () => {
  it('runs from spec to merge', () => {
    const { job, path } = drive(newJob(), [
      ...TO_AWAITING_CI,
      { type: 'ChecksPassed' },
      { type: 'ApprovedAndGreen' },
      { type: 'MergePreconditionsMet' },
      { type: 'PullRequestMerged' },
    ]);
    expect(path).toEqual([
      'Received',
      'PreparingWorktree',
      'Implementing',
      'BuildGate',
      'Migrating',
      'Reviewing',
      'ProvingTests',
      'OpeningPullRequest',
      'AwaitingCi',
      'Approving',
      'ReadyToMerge',
      'Merging',
      'Merged',
    ]);
    expect(job.reason).toBeNull();
  });

  it('fixes findings, rebuilds, and reviews again until a round is clean', () => {
    const { job, path } = drive(newJob(), [
      ...TO_REVIEWING,
      { type: 'ReviewRoundCompleted', fixable: 3 },
      { type: 'FixCompleted' },
      { type: 'BuildPassed' },
      { type: 'MigrationNotApplicable' },
      { type: 'ReviewRoundCompleted', fixable: 0 },
    ]);
    expect(path.slice(5)).toEqual(['Reviewing', 'Fixing', 'BuildGate', 'Migrating', 'Reviewing', 'ProvingTests']);
    expect(job.counters.review_rounds).toBe(1);
  });

  it('skips the coverage gate by default', () => {
    const { path } = drive(newJob(), [...TO_REVIEWING, { type: 'ReviewRoundCompleted', fixable: 0 }]);
    expect(path).not.toContain('CoverageGate');
  });
});

describe('greenfield', () => {
  const toReviewing = [
    { type: 'PreflightPassed' },
    { type: 'WorktreeReady', approval: 'not_required' },
    { type: 'GenerationPassCompleted', pass: 'foundation' },
    { type: 'GenerationPassCompleted', pass: 'slice:orders' },
    { type: 'GenerationCompleted' },
    { type: 'BuildPassed' },
    { type: 'MigrationCompleted' },
    { type: 'BuildPassed' },
    { type: 'MigrationNotApplicable' },
  ] as const;

  it('generates, gates coverage once, and merges one pull request like any other job', () => {
    const { path } = drive(newJob({ flow: 'greenfield' }), [
      ...toReviewing,
      { type: 'ReviewRoundCompleted', fixable: 0 },
      { type: 'CoverageMet' },
      { type: 'ProofSettled', result: 'proven' },
      { type: 'PullRequestOpened' },
      { type: 'ChecksPassed' },
      { type: 'ApprovedAndGreen' },
      { type: 'MergePreconditionsMet' },
      { type: 'PullRequestMerged' },
    ]);
    expect(path).toEqual([
      'Received',
      'PreparingWorktree',
      'Generating',
      'Generating',
      'Generating',
      'BuildGate',
      'Migrating',
      'BuildGate', // the migration that was written gets built before anyone reviews it
      'Migrating',
      'Reviewing',
      'CoverageGate',
      'ProvingTests',
      'OpeningPullRequest',
      'AwaitingCi',
      'Approving',
      'ReadyToMerge',
      'Merging',
      'Merged',
    ]);
  });

  it('loops a coverage top-up back through build and review, then gates again', () => {
    const { job, path, effects } = drive(newJob({ flow: 'greenfield' }), [
      ...toReviewing,
      { type: 'ReviewRoundCompleted', fixable: 0 },
      { type: 'CoverageBelowTarget' },
    ]);
    expect(effects).toEqual([{ kind: 'session', phase: 'coverage_topup' }]);

    const after = drive(job, [
      { type: 'CoverageTopUpCompleted' },
      { type: 'BuildPassed' },
      { type: 'MigrationNotApplicable' },
      { type: 'ReviewRoundCompleted', fixable: 0 },
      { type: 'CoverageMet' },
    ]);
    expect(path.at(-1)).toBe('CoverageGate');
    expect(after.path).toEqual([
      'CoverageGate',
      'BuildGate',
      'Migrating',
      'Reviewing',
      'CoverageGate',
      'ProvingTests',
    ]);
    expect(after.job.coverageDone).toBe(true);
  });

  it('does not run the coverage gate twice once it has passed', () => {
    const { path } = drive(newJob({ flow: 'greenfield', state: 'Reviewing', coverageDone: true }), [
      { type: 'ReviewRoundCompleted', fixable: 0 },
    ]);
    expect(path).toEqual(['Reviewing', 'ProvingTests']);
  });
});

describe('the proof that the tests check the change (decided 2026-11-23)', () => {
  it('proves the tests after review converges, and opens the pull request whatever the proof settles on', () => {
    for (const result of ['proven', 'cannot-tell', 'nothing-to-check'] as const) {
      const proving = drive(newJob(), [...TO_REVIEWING, { type: 'ReviewRoundCompleted', fixable: 0 }]);
      expect(proving.job.state).toBe('ProvingTests');
      expect(proving.effects).toEqual([{ kind: 'prove' }]);
      const { path, effects } = drive(proving.job, [{ type: 'ProofSettled', result }]);
      expect(path).toEqual(['ProvingTests', 'OpeningPullRequest']);
      expect(effects).toEqual([{ kind: 'open-pull-request' }]);
    }
  });

  it('sends tests that pass with the code undone to a fix_proof session, then builds, reviews, and proves again', () => {
    const proving = drive(newJob(), [...TO_REVIEWING, { type: 'ReviewRoundCompleted', fixable: 0 }]).job;
    const fixing = drive(proving, [{ type: 'NotProven' }]);
    expect(fixing.job.state).toBe('ProvingTests');
    expect(fixing.job.counters.proof_fixes).toBe(1);
    expect(fixing.effects).toEqual([{ kind: 'session', phase: 'fix_proof' }]);

    const { path } = drive(fixing.job, [
      { type: 'ProofFixCompleted' },
      { type: 'BuildPassed' },
      { type: 'MigrationNotApplicable' },
      { type: 'ReviewRoundCompleted', fixable: 0 },
      { type: 'ProofSettled', result: 'proven' },
    ]);
    expect(path).toEqual(['ProvingTests', 'BuildGate', 'Migrating', 'Reviewing', 'ProvingTests', 'OpeningPullRequest']);
  });

  it('proves each later round before its push, and builds a fix_proof session there with no review', () => {
    const proving = drive(newJob({ state: 'BuildGate', published: true }), [{ type: 'BuildPassed' }]);
    expect(proving.job.state).toBe('ProvingTests');
    expect(proving.effects).toEqual([{ kind: 'prove' }]);

    const fixed = drive(proving.job, [{ type: 'NotProven' }, { type: 'ProofFixCompleted' }, { type: 'BuildPassed' }, { type: 'ProofSettled', result: 'proven' }]);
    expect(fixed.path).toEqual(['ProvingTests', 'ProvingTests', 'BuildGate', 'ProvingTests', 'AwaitingCi']);
    expect(fixed.effects).toEqual([{ kind: 'push' }, { kind: 'describe-pull-request' }]);
  });

  it('asks for approval after the proof when the job is attended', () => {
    const { path } = drive(newJob({ state: 'ProvingTests', approvalRequired: true }), [{ type: 'ProofSettled', result: 'proven' }]);
    expect(path).toEqual(['ProvingTests', 'AwaitingApproval']);
  });

  it('ends the job when its pull request is merged or closed during the proof, and hears nothing about it before', () => {
    expect(drive(newJob({ state: 'ProvingTests', published: true }), [{ type: 'PullRequestMerged' }]).job.state).toBe('Merged');
    expect(drive(newJob({ state: 'ProvingTests', published: true }), [{ type: 'PullRequestClosed' }]).job.state).toBe('Cancelled');
    expect(transition(newJob({ state: 'ProvingTests' }), { type: 'PullRequestMerged' }, DEFAULT_POLICY).accepted).toBe(false);
  });
});

describe('attended approval', () => {
  const toApproval = [...TO_REVIEWING, { type: 'ReviewRoundCompleted', fixable: 0 }, { type: 'ProofSettled', result: 'proven' }] as const;

  it('stops before the first push and continues on approve', () => {
    const { job, effects } = drive(newJob({ approvalRequired: true }), [...toApproval]);
    expect(job.state).toBe('AwaitingApproval');
    expect(effects).toEqual([{ kind: 'notify', about: 'approval-needed' }]);
    expect(drive(job, [{ type: 'Approved', by: 'kristian' }]).job.state).toBe('OpeningPullRequest');
  });

  it('is attended when the repository asks, though the spec did not', () => {
    const ready = drive(newJob({ approvalRequired: false }), [
      { type: 'PreflightPassed' },
      { type: 'WorktreeReady', approval: 'required' },
    ]).job;
    expect(ready.approvalRequired).toBe(true);
    const { job } = drive(ready, [
      { type: 'ImplementationCompleted' },
      { type: 'BuildPassed' },
      { type: 'MigrationNotApplicable' },
      { type: 'ReviewRoundCompleted', fixable: 0 },
      { type: 'ProofSettled', result: 'proven' },
    ]);
    expect(job.state).toBe('AwaitingApproval');
  });

  it('stays attended when the spec asks, though the repository does not: neither overrides the other', () => {
    const { job } = drive(newJob({ approvalRequired: true }), [...toApproval]);
    expect(job.approvalRequired).toBe(true);
    expect(job.state).toBe('AwaitingApproval');
  });

  it('ends as Cancelled on decline', () => {
    const parked = drive(newJob({ approvalRequired: true }), [...toApproval]).job;
    const { job } = drive(parked, [{ type: 'Declined', by: 'kristian' }]);
    expect(job.state).toBe('Cancelled');
    expect(job.reason).toBe('declined by kristian');
  });

  it('stops after the coverage gate for greenfield', () => {
    const { path } = drive(newJob({ flow: 'greenfield', approvalRequired: true, state: 'CoverageGate' }), [
      { type: 'CoverageMet' },
      { type: 'ProofSettled', result: 'proven' },
    ]);
    expect(path).toEqual(['CoverageGate', 'ProvingTests', 'AwaitingApproval']);
  });
});

describe('merge handling', () => {
  it('parks in HumanDriven when the spec says auto_merge: false', () => {
    const { job, effects } = drive(newJob({ autoMerge: false }), [...TO_AWAITING_CI, { type: 'ChecksPassed' }, { type: 'ApprovedAndGreen' }]);
    expect(job.state).toBe('HumanDriven');
    expect(job.reason).toBe('auto-merge is off for this job, so a person merges');
    expect(effects).toEqual([{ kind: 'notify', about: 'human-driven' }]);
  });

  it('keeps why a person merges through a question, and drops it once the pipeline merges again', () => {
    const handed = drive(newJob({ state: 'ReadyToMerge', published: true }), [{ type: 'HumanMergeRequired', reason: 'it changes files that a person must merge: infra/README.md' }]);
    const asked = drive(handed.job, [{ type: 'QuestionAsked', reviewer: 'bob', reviewIds: [2] }, { type: 'QuestionAnswered' }]);
    expect(asked.path).toEqual(['HumanDriven', 'AnsweringQuestion', 'HumanDriven']);
    expect(asked.job.reason).toBe('it changes files that a person must merge: infra/README.md');

    const takenBack = drive(newJob({ state: 'HumanDriven', autoMerge: false, published: true, reason: 'auto-merge is off for this job, so a person merges' }), [{ type: 'AutoMergeLabelAdded' }]);
    expect(takenBack.job.state).toBe('ReadyToMerge');
    expect(takenBack.job.reason).toBeNull();
  });

  it('hands a HumanDriven job to the pipeline when the label is added', () => {
    const { job, path } = drive(newJob({ state: 'HumanDriven', autoMerge: false, published: true }), [
      { type: 'AutoMergeLabelAdded' },
      { type: 'MergePreconditionsMet' },
    ]);
    expect(path).toEqual(['HumanDriven', 'ReadyToMerge', 'Merging']);
    expect(job.autoMerge).toBe(true);
  });

  it('keeps a handed-over job with the pipeline through a later CI fix', () => {
    const { path } = drive(newJob({ state: 'HumanDriven', autoMerge: false, published: true }), [
      { type: 'AutoMergeLabelAdded' },
      { type: 'ChecksFailed', checks: ['test', 'lint'] },
      { type: 'BaseNotRed', checks: ['test', 'lint'], why: 'the tests pass on main', alsoOnBase: [] },
      { type: 'CiFixCompleted' },
      { type: 'BuildPassed' },
      { type: 'ProofSettled', result: 'proven' },
      { type: 'ChecksPassed' },
      { type: 'ApprovedAndGreen' },
    ]);
    expect(path).toEqual(['HumanDriven', 'ReadyToMerge', 'CheckingBase', 'FixingCi', 'BuildGate', 'ProvingTests', 'AwaitingCi', 'Approving', 'ReadyToMerge']);
  });

  it.each(['ReadyToMerge', 'Merging'] as const)('gives the merge back to a human when the label is removed in %s', (state) => {
    const { job, effects } = drive(newJob({ state, published: true }), [{ type: 'AutoMergeLabelRemoved' }]);
    expect(job.state).toBe('HumanDriven');
    expect(job.autoMerge).toBe(false);
    expect(job.reason).toBe('the auto-merge label was removed from the pull request, so a person merges');
    expect(effects).toEqual([{ kind: 'notify', about: 'human-driven' }]);
  });

  it('remembers a veto that arrives while the job is busy, and routes by it at the next green', () => {
    const vetoed = drive(newJob({ state: 'FixingCi', published: true }), [{ type: 'AutoMergeLabelRemoved' }]);
    expect(vetoed.job.state).toBe('FixingCi');
    expect(vetoed.job.autoMerge).toBe(false);
    expect(vetoed.effects).toEqual([]);

    const { job } = drive(vetoed.job, [{ type: 'CiFixCompleted' }, { type: 'BuildPassed' }, { type: 'ProofSettled', result: 'proven' }, { type: 'ChecksPassed' }, { type: 'ApprovedAndGreen' }]);
    expect(job.state).toBe('HumanDriven');
  });

  it('records a label change on a parked job without disturbing why it is parked', () => {
    const parked = drive(newJob({ state: 'AwaitingCi', published: true }), [{ type: 'NoRequiredChecks' }]).job;
    const { job } = drive(parked, [{ type: 'AutoMergeLabelRemoved' }]);
    expect(job).toMatchObject({
      state: 'NeedsHuman',
      autoMerge: false,
      resumeState: 'AwaitingCi',
      reason: 'no required checks on the base branch',
    });
  });

  it('ignores label events before any pull request exists', () => {
    const result = transition(newJob({ state: 'BuildGate' }), { type: 'AutoMergeLabelRemoved' }, DEFAULT_POLICY);
    expect(result.accepted).toBe(false);
  });

  it('never auto-merges a change to human-merge paths', () => {
    const { job } = drive(newJob({ state: 'ReadyToMerge' }), [
      { type: 'HumanMergeRequired', reason: 'touches deploy/' },
    ]);
    expect(job.state).toBe('HumanDriven');
    expect(job.reason).toBe('touches deploy/');
  });

  it('completes the job when a human merges the pull request', () => {
    const { job } = drive(newJob({ state: 'HumanDriven' }), [{ type: 'PullRequestMerged' }]);
    expect(job.state).toBe('Merged');
  });

  it('cancels the job when the pull request is closed', () => {
    const { job, effects } = drive(newJob({ state: 'FixingCi' }), [{ type: 'PullRequestClosed' }]);
    expect(job.state).toBe('Cancelled');
    expect(job.reason).toBe('pull request closed');
    expect(effects[0]).toEqual({ kind: 'kill-session' });
  });
});

describe('pull request handling', () => {
  const open = (state: State) => newJob({ state, published: true });

  it('fixes a red check, builds the fix locally, and only then pushes it', () => {
    // A red check first asks whether the base fails the same tests (decided 2026-11-22).
    const checking = drive(open('AwaitingCi'), [{ type: 'ChecksFailed', checks: ['test', 'lint'] }]);
    expect(checking.job.state).toBe('CheckingBase');
    expect(checking.job.counters.ci_fixes).toBe(0);
    expect(checking.effects).toEqual([{ kind: 'check-base', checks: ['test', 'lint'] }]);

    const fixing = drive(checking.job, [{ type: 'BaseNotRed', checks: ['test', 'lint'], why: 'the lint log names no failed test', alsoOnBase: ['a > b'] }]);
    expect(fixing.job.state).toBe('FixingCi');
    expect(fixing.job.counters.ci_fixes).toBe(1);
    expect(fixing.effects).toEqual([{ kind: 'session', phase: 'fix_ci', detail: { checks: 'test, lint', alsoOnBase: 'a > b' } }]);

    const building = drive(fixing.job, [{ type: 'CiFixCompleted' }]);
    expect(building.job.state).toBe('BuildGate');
    expect(building.effects).toEqual([{ kind: 'build' }]);

    // The fix's tests are proved before it is pushed (decided 2026-11-23).
    const proving = drive(building.job, [{ type: 'BuildPassed' }]);
    expect(proving.job.state).toBe('ProvingTests');
    expect(proving.effects).toEqual([{ kind: 'prove' }]);

    const pushed = drive(proving.job, [{ type: 'ProofSettled', result: 'proven' }]);
    expect(pushed.job.state).toBe('AwaitingCi');
    // The description is brought up to date after the push (decided 2026-11-22).
    expect(pushed.effects).toEqual([{ kind: 'push' }, { kind: 'describe-pull-request' }]);
  });

  it('waits on a red base with no attempt spent, says why on the job, and takes the fixed base in when it passes', () => {
    const blocking = [{ workflow: 'ci', job: 'test', url: 'https://ci/jobs/9' }];
    const waiting = drive(open('AwaitingCi'), [
      { type: 'ChecksFailed', checks: ['test'] },
      { type: 'BaseRed', checks: ['test'], branch: 'main', commit: 'm1', tests: ['a > one', 'a > two'], blocking },
    ]);
    expect(waiting.job.state).toBe('WaitingOnBase');
    expect(waiting.job.counters.ci_fixes).toBe(0);
    expect(waiting.job.reason).toBe('waiting: main is red: the tests "a > one", "a > two" also fail there, in ci / test (https://ci/jobs/9)');
    expect(waiting.effects).toEqual([{ kind: 'watch-base', branch: 'main', commit: 'm1', blocking }]);

    const fixed = drive(waiting.job, [{ type: 'BaseFixed' }]);
    expect(fixed.job.state).toBe('AwaitingCi');
    expect(fixed.job.reason).toBeNull();
    expect(fixed.effects).toEqual([{ kind: 'take-in-base' }, { kind: 'describe-pull-request' }]);
  });

  it('keeps the auto-merge label in step while it waits on the base, and parks with its own reason when told to', () => {
    const waiting = drive(open('WaitingOnBase'), [{ type: 'AutoMergeLabelRemoved' }]);
    expect(waiting.job).toMatchObject({ state: 'WaitingOnBase', autoMerge: false });
    const parked = drive(open('WaitingOnBase'), [{ type: 'Fault', reason: 'disk full' }]);
    expect(parked.job).toMatchObject({ state: 'NeedsHuman', reason: 'disk full' });
    expect(drive(open('WaitingOnBase'), [{ type: 'PullRequestMerged' }]).job.state).toBe('Merged');
    expect(drive(open('CheckingBase'), [{ type: 'PullRequestClosed' }]).job).toMatchObject({ state: 'Cancelled', reason: 'pull request closed' });
  });

  it('sends a red check that the base does not explain to the CI fix, and parks when the fixes run out', () => {
    const spent = newJob({ state: 'CheckingBase', published: true, counters: { ...zeroCounters(), ci_fixes: DEFAULT_POLICY.caps.ci_fixes } });
    const { job } = drive(spent, [{ type: 'BaseNotRed', checks: ['test'], why: 'no run', alsoOnBase: [] }]);
    expect(job).toMatchObject({ state: 'NeedsHuman', reason: 'cap reached: ci_fixes' });
    // A base found red waits even with no fix left, since the wait spends none.
    expect(drive(spent, [{ type: 'BaseRed', checks: ['test'], branch: 'main', commit: 'm1', tests: ['t'], blocking: [] }]).job.state).toBe('WaitingOnBase');
  });

  it('repairs a fix that does not build instead of pushing it', () => {
    const { path, effects } = drive(open('FixingCi'), [{ type: 'CiFixCompleted' }, { type: 'BuildFailed' }]);
    expect(path).toEqual(['FixingCi', 'BuildGate', 'BuildGate']);
    expect(effects).toEqual([{ kind: 'session', phase: 'build_repair' }]);
  });

  it('marks the job published when its pull request opens', () => {
    expect(drive(newJob(), TO_AWAITING_CI).job.published).toBe(true);
  });

  it('still ends the job if the pull request is merged or closed during a local build', () => {
    expect(drive(open('BuildGate'), [{ type: 'PullRequestMerged' }]).job.state).toBe('Merged');
    expect(drive(open('BuildGate'), [{ type: 'PullRequestClosed' }]).job.state).toBe('Cancelled');
  });

  it('routes a human review to its own fix session and budget', () => {
    const { job } = drive(open('AwaitingCi'), [
      { type: 'ChangesRequested', reviewer: 'alice', reviewIds: [1] },
      { type: 'ReviewAddressed' },
      { type: 'BuildPassed' },
      { type: 'ProofSettled', result: 'proven' },
    ]);
    expect(job.state).toBe('AwaitingCi');
    expect(job.counters.human_review_rounds).toBe(1);
    expect(job.counters.review_rounds).toBe(0);
  });

  it('acts on no review once the merge is handed over, and says so, spending no cap', () => {
    const events: JobEvent[] = [
      { type: 'ChangesRequested', reviewer: 'alice', reviewIds: [7, 8] },
      { type: 'QuestionAsked', reviewer: 'bob', reviewIds: [9] },
    ];
    for (const event of events) {
      if (event.type !== 'ChangesRequested' && event.type !== 'QuestionAsked') continue;
      const { job, effects } = drive(open('Merging'), [event]);
      expect(job).toMatchObject({ state: 'Merging', awaitingReviewers: false, counters: zeroCounters() });
      expect(effects).toEqual([{ kind: 'comment', about: 'review-after-hand-over', reviewIds: event.reviewIds }]);
    }
  });

  it("merges after a person's change request is fixed only once they approve", () => {
    const asked = drive(open('ReadyToMerge'), [{ type: 'ChangesRequested', reviewer: 'alice', reviewIds: [7] }]);
    expect(asked.job).toMatchObject({ autoMerge: true, awaitingReviewers: true });
    expect(asked.effects).toEqual([{ kind: 'session', phase: 'address_review', detail: { reviewIds: '7' } }]);
    const fixed = drive(asked.job, [{ type: 'ReviewAddressed' }, { type: 'BuildPassed' }, { type: 'ProofSettled', result: 'proven' }, { type: 'ChecksPassed' }, { type: 'ApprovedAndGreen' }]);
    expect(fixed.path).toEqual(['AddressingReview', 'BuildGate', 'ProvingTests', 'AwaitingCi', 'Approving', 'AwaitingReviewer']);
    const { job, path } = drive(fixed.job, [{ type: 'ReviewersApproved' }]);
    expect(path).toEqual(['AwaitingReviewer', 'ReadyToMerge']);
    expect(job.awaitingReviewers).toBe(false);
  });

  it("gives the merge back to a person after the reviewer's approval when a person owned it, and takes nothing back", () => {
    const asked = drive(newJob({ state: 'HumanDriven', published: true, autoMerge: false }), [{ type: 'ChangesRequested', reviewer: 'alice', reviewIds: [7] }]);
    expect(asked.effects).toEqual([{ kind: 'session', phase: 'address_review', detail: { reviewIds: '7' } }]);
    const { path } = drive(asked.job, [{ type: 'ReviewAddressed' }, { type: 'BuildPassed' }, { type: 'ProofSettled', result: 'proven' }, { type: 'ChecksPassed' }, { type: 'ApprovedAndGreen' }, { type: 'ReviewersApproved' }]);
    expect(path.slice(-2)).toEqual(['AwaitingReviewer', 'HumanDriven']);
  });

  it('starts another round when the person asks for more changes instead of approving', () => {
    const waiting = newJob({ state: 'AwaitingReviewer', published: true, awaitingReviewers: true, counters: { ...zeroCounters(), human_review_rounds: 1 } });
    const { job, effects } = drive(waiting, [{ type: 'ChangesRequested', reviewer: 'alice', reviewIds: [9] }]);
    expect(job).toMatchObject({ state: 'AddressingReview', awaitingReviewers: true, counters: { human_review_rounds: 2 } });
    expect(effects).toEqual([{ kind: 'session', phase: 'address_review', detail: { reviewIds: '9' } }]);
  });

  it.each(['AwaitingCi', 'ReadyToMerge', 'HumanDriven'] as const)(
    'answers a question in %s and goes back to where it left off, repeating only the last look before a merge',
    (state) => {
      const asked = drive(open(state), [{ type: 'QuestionAsked', reviewer: 'bob', reviewIds: [2] }]);
      expect(asked.job.state).toBe('AnsweringQuestion');
      expect(asked.job.stateBeforeQuestion).toBe(state);

      const { job, effects } = drive(asked.job, [{ type: 'QuestionAnswered' }]);
      expect(job.state).toBe(state);
      expect(job.stateBeforeQuestion).toBeNull();
      expect(effects).toEqual(state === 'ReadyToMerge' ? [{ kind: 'check-merge-preconditions' }] : []);
    },
  );

  it('addresses a human review on a human-driven PR and hands it back when green and approved by the reviewer', () => {
    const { job, path, effects } = drive(newJob({ state: 'HumanDriven', published: true, autoMerge: false }), [
      { type: 'ChangesRequested', reviewer: 'alice', reviewIds: [1] },
      { type: 'ReviewAddressed' },
      { type: 'BuildPassed' },
      { type: 'ProofSettled', result: 'proven' },
      { type: 'ChecksPassed' },
      { type: 'ApprovedAndGreen' },
      { type: 'ReviewersApproved' },
    ]);
    expect(path).toEqual(['HumanDriven', 'AddressingReview', 'BuildGate', 'ProvingTests', 'AwaitingCi', 'Approving', 'AwaitingReviewer', 'HumanDriven']);
    expect(job.counters.human_review_rounds).toBe(1);
    expect(effects).toEqual([{ kind: 'notify', about: 'human-driven' }]);
  });

  it('answers a question on a human-driven PR and stays human-driven, without notifying again', () => {
    const { path, effects } = drive(newJob({ state: 'HumanDriven', published: true, autoMerge: false }), [
      { type: 'QuestionAsked', reviewer: 'bob', reviewIds: [2] },
      { type: 'QuestionAnswered' },
    ]);
    expect(path).toEqual(['HumanDriven', 'AnsweringQuestion', 'HumanDriven']);
    expect(effects).toEqual([]);
  });

  it('resolves a conflict on a human-driven PR and hands it back when green', () => {
    const { job, path } = drive(newJob({ state: 'HumanDriven', published: true, autoMerge: false }), [
      { type: 'ConflictDetected' },
      { type: 'ConflictResolved' },
      { type: 'BuildPassed' },
      { type: 'ProofSettled', result: 'cannot-tell' },
      { type: 'ChecksPassed' },
      { type: 'ApprovedAndGreen' },
    ]);
    expect(path).toEqual(['HumanDriven', 'ResolvingConflict', 'BuildGate', 'ProvingTests', 'AwaitingCi', 'Approving', 'HumanDriven']);
    expect(job.counters.conflict_resolutions).toBe(1);
  });

  it('leaves red checks on a human-driven PR to the human', () => {
    const job = newJob({ state: 'HumanDriven', published: true, autoMerge: false });
    expect(transition(job, { type: 'ChecksFailed', checks: ['test', 'lint'] }, DEFAULT_POLICY).accepted).toBe(false);
  });

  it('remembers where the question arrived across a session recovery', () => {
    const { job } = drive(open('ReadyToMerge'), [
      { type: 'QuestionAsked', reviewer: 'bob', reviewIds: [2] },
      { type: 'SessionInterrupted' },
      { type: 'QuestionAnswered' },
    ]);
    expect(job.state).toBe('ReadyToMerge');
  });

  it('forgets it when the job parks instead, and resumes through the poller', () => {
    const { job } = drive(open('ReadyToMerge'), [
      { type: 'QuestionAsked', reviewer: 'bob', reviewIds: [2] },
      { type: 'Fault', reason: 'harness crashed' },
      { type: 'ResumeRequested', by: 'kristian' },
    ]);
    expect(job.state).toBe('AwaitingCi');
    expect(job.stateBeforeQuestion).toBeNull();
  });

  it('resolves a conflict that appears while waiting to merge', () => {
    const { path } = drive(open('Merging'), [
      { type: 'ConflictDetected' },
      { type: 'ConflictResolved' },
      { type: 'BuildPassed' },
      { type: 'ProofSettled', result: 'cannot-tell' },
    ]);
    expect(path).toEqual(['Merging', 'ResolvingConflict', 'BuildGate', 'ProvingTests', 'AwaitingCi']);
  });

  it('parks when the base branch has no required checks', () => {
    const { job } = drive(newJob({ state: 'AwaitingCi' }), [{ type: 'NoRequiredChecks' }]);
    expect(job.state).toBe('NeedsHuman');
    expect(job.reason).toBe('no required checks on the base branch');
  });
});

describe('approval on green (decided 2026-11-01)', () => {
  it('approves at once when nothing was committed since the last review', () => {
    const { effects } = drive(newJob(), [...TO_AWAITING_CI, { type: 'ChecksPassed' }]);
    expect(effects).toEqual([{ kind: 'approve' }]);
  });

  it('reviews the commits made after the pull request opened, then approves', () => {
    const { job, path } = drive(newJob({ state: 'AwaitingCi', published: true }), [
      { type: 'ChecksPassed' },
      { type: 'ReviewNeeded' },
      { type: 'ReviewRoundCompleted', fixable: 0 },
      { type: 'ApprovedAndGreen' },
    ]);
    expect(path).toEqual(['AwaitingCi', 'Approving', 'Reviewing', 'Approving', 'ReadyToMerge']);
    expect(job.state).toBe('ReadyToMerge');
  });

  it('sends what that review finds to the engineer, and pushes the fix', () => {
    const { job, path, effects } = drive(newJob({ state: 'AwaitingCi', published: true }), [
      { type: 'ChecksPassed' },
      { type: 'ReviewNeeded' },
      { type: 'ReviewRoundCompleted', fixable: 1 },
      { type: 'FixCompleted' },
      { type: 'BuildPassed' },
      { type: 'ProofSettled', result: 'proven' },
    ]);
    expect(path).toEqual(['AwaitingCi', 'Approving', 'Reviewing', 'Fixing', 'BuildGate', 'ProvingTests', 'AwaitingCi']);
    expect(effects).toEqual([{ kind: 'push' }, { kind: 'describe-pull-request' }]);
    expect(job.counters.review_rounds).toBe(1);
  });

  it('ends the job when the pull request is merged or closed while it is approved', () => {
    expect(drive(newJob({ state: 'Approving', published: true }), [{ type: 'PullRequestMerged' }]).job.state).toBe('Merged');
    expect(drive(newJob({ state: 'Approving', published: true }), [{ type: 'PullRequestClosed' }]).job.state).toBe('Cancelled');
  });
});

describe('the update from the base before the first push', () => {
  const TO_OPENING: JobEvent[] = [...TO_REVIEWING, { type: 'ReviewRoundCompleted', fixable: 0 }, { type: 'ProofSettled', result: 'proven' }];
  const REBASED: JobEvent = { type: 'BaseRebased', head: 'abc', remote: null };

  it('builds a clean rebase and goes back to the push with no review, and pushes without updating again', () => {
    const { job, path } = drive(newJob(), [...TO_OPENING, REBASED, { type: 'BuildPassed' }, { type: 'MigrationNotApplicable' }, { type: 'PullRequestOpened' }]);
    expect(path.slice(-5)).toEqual(['OpeningPullRequest', 'BuildGate', 'Migrating', 'OpeningPullRequest', 'AwaitingCi']);
    expect(job).toMatchObject({ published: true, rebased: false });
  });

  it('keeps an approval through a clean rebase', () => {
    const { path } = drive(newJob({ approvalRequired: true }), [...TO_OPENING, { type: 'Approved', by: 'kim' }, REBASED, { type: 'BuildPassed' }, { type: 'MigrationNotApplicable' }]);
    expect(path.slice(-5)).toEqual(['AwaitingApproval', 'OpeningPullRequest', 'BuildGate', 'Migrating', 'OpeningPullRequest']);
  });

  it('reviews a repair of the rebased code, and asks for approval again, before the push', () => {
    const { job, path } = drive(newJob({ approvalRequired: true }), [
      ...TO_OPENING,
      { type: 'Approved', by: 'kim' },
      REBASED,
      { type: 'BuildFailed' },
      { type: 'BuildRepairCompleted' },
      { type: 'BuildPassed' },
      { type: 'MigrationNotApplicable' },
      { type: 'ReviewRoundCompleted', fixable: 0 },
      { type: 'ProofSettled', result: 'proven' },
    ]);
    expect(path.slice(-8)).toEqual(['OpeningPullRequest', 'BuildGate', 'BuildGate', 'BuildGate', 'Migrating', 'Reviewing', 'ProvingTests', 'AwaitingApproval']);
    expect(job.rebased).toBe(false);
  });

  it('reviews a migration written after a rebase', () => {
    const { path } = drive(newJob(), [...TO_OPENING, REBASED, { type: 'BuildPassed' }, { type: 'MigrationCompleted' }, { type: 'BuildPassed' }, { type: 'MigrationNotApplicable' }]);
    expect(path.at(-1)).toBe('Reviewing');
  });

  it('sends a conflict to the conflict session, then builds and reviews the settled code', () => {
    const { job, path } = drive(newJob(), [...TO_OPENING, { type: 'ConflictDetected' }, { type: 'ConflictResolved' }, { type: 'BuildPassed' }, { type: 'MigrationNotApplicable' }]);
    expect(path.slice(-5)).toEqual(['OpeningPullRequest', 'ResolvingConflict', 'BuildGate', 'Migrating', 'Reviewing']);
    expect(job.counters.conflict_resolutions).toBe(1);
  });

  it('parks when conflicts before the first push reach their cap', () => {
    const policy = { ...DEFAULT_POLICY, caps: { ...DEFAULT_POLICY.caps, conflict_resolutions: 0 } };
    const { job } = drive(newJob(), [...TO_OPENING, { type: 'ConflictDetected' }], policy);
    expect(job).toMatchObject({ state: 'NeedsHuman', reason: 'cap reached: conflict_resolutions' });
  });

  it("builds and reviews a person's commits taken in from the published branch", () => {
    const { path } = drive(newJob(), [...TO_OPENING, { type: 'BranchTakenIn' }, { type: 'BuildPassed' }, { type: 'MigrationNotApplicable' }]);
    expect(path.slice(-4)).toEqual(['OpeningPullRequest', 'BuildGate', 'Migrating', 'Reviewing']);
  });

  it('sends a conflict of the base merged before a CI fix to the conflict session, and pushes the result', () => {
    const { job, path } = drive(newJob(), [...TO_AWAITING_CI, { type: 'ChecksFailed', checks: ['build'] }, { type: 'BaseNotRed', checks: ['build'], why: 'the test passes on main', alsoOnBase: [] }, { type: 'ConflictDetected' }, { type: 'ConflictResolved' }, { type: 'BuildPassed' }, { type: 'ProofSettled', result: 'cannot-tell' }]);
    expect(path.slice(-5)).toEqual(['FixingCi', 'ResolvingConflict', 'BuildGate', 'ProvingTests', 'AwaitingCi']);
    expect(job.counters).toMatchObject({ ci_fixes: 1, conflict_resolutions: 1 });
  });
});
