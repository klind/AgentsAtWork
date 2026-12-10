import { budgetReason } from './budget.js';
import type { EffectSpec, SessionEffectPhase } from './effects.js';
import type { EventOf, EventType, JobEvent } from './events.js';
import type { JobSnapshot } from './job.js';
import type { Counter, Policy } from './policy.js';
import { PULL_REQUEST_STATES, SESSION_STATES, STATES, TERMINAL_STATES, type State } from './states.js';

/**
 * The transition table. For a state and an event type it holds an ordered list of rules; the first
 * rule whose guards all hold decides the transition. A pair with no list, or with no matching rule,
 * means the event does not apply in that state and is ignored.
 */

export interface Ctx<E extends JobEvent = JobEvent> {
  job: JobSnapshot;
  event: E;
  policy: Policy;
}

export interface Guard {
  name: string;
  test(ctx: Ctx): boolean;
}

/** Target of the resume rule: the state the job was parked from, read from the job row. */
export const RESUME = '@resume';

/**
 * Target of the question-answered rule: the state the job was in when the question arrived. A
 * reply-only session changes nothing about the pull request, so the job goes back to wherever it
 * left off and no entry effect runs again (decided 2026-09-19).
 */
export const BACK = '@back';

export interface Rule<E extends JobEvent = JobEvent> {
  /** All must hold. Omitted means the rule always applies. */
  when?: Guard[];
  to: State | typeof RESUME | typeof BACK;
  increment?: Counter;
  /** On a rule that parks because a loop reached its cap: that loop, for the ledger. */
  loop?: Counter;
  coverageDone?: true;
  published?: true;
  /** Whether the branch is rebased and unchanged since, right before the first push. Omitted means unchanged. */
  rebased?: boolean;
  /** Who owns the merge from now on: the pipeline (true) or a human (false). */
  autoMerge?: boolean;
  /** Whether a green pull request waits for the people who requested changes. Omitted means unchanged. */
  awaitingReviewers?: boolean;
  /** For a job that took over a pull request: its whole change has now been reviewed with nothing left to fix. */
  wholeReviewed?: true;
  /** For a job that took over a pull request: the proof of its whole change has now settled. */
  wholeProved?: true;
  /** Whether the job is attended from now on. Omitted means unchanged. */
  approvalRequired?: (ctx: Ctx<E>) => boolean;
  /** Recorded on the job row when the target is `NeedsHuman`, `Cancelled`, or `WaitingOnBase`. */
  reason?: (ctx: Ctx<E>) => string;
  /** Omitted means the entry effects of the target state. */
  effects?: (ctx: Ctx<E>) => EffectSpec[];
}

export type RuleMap = { [T in EventType]?: Rule<EventOf<T>>[] };

// Guards

const underCap = (counter: Counter): Guard => ({
  name: `${counter} under cap`,
  test: ({ job, policy }) => job.counters[counter] < policy.caps[counter],
});

const byRestart: Guard = {
  name: 'cut off by a restart of the runtime',
  test: ({ event }) => event.type === 'SessionInterrupted' && event.restart === true,
};

const atCap = (counter: Counter): Guard => ({
  name: `${counter} at cap`,
  test: ({ job, policy }) => job.counters[counter] === policy.caps[counter],
});

const hasFixableFindings: Guard = {
  name: 'fixable findings',
  test: ({ event }) => event.type === 'ReviewRoundCompleted' && event.fixable > 0,
};

const coverageDue: Guard = {
  name: 'coverage gate due',
  test: ({ job, policy }) => policy.coverageGate[job.flow] && !job.coverageDone,
};

const greenfield: Guard = { name: 'greenfield', test: ({ job }) => job.flow === 'greenfield' };

const approvalRequired: Guard = { name: 'approval required', test: ({ job }) => job.approvalRequired };

const published: Guard = { name: 'pull request open', test: ({ job }) => job.published };

const autoMerge: Guard = { name: 'auto merge', test: ({ job }) => job.autoMerge };

const awaitingReviewers: Guard = { name: 'awaiting reviewers', test: ({ job }) => job.awaitingReviewers };

const rebased: Guard = { name: 'rebased before the first push', test: ({ job }) => job.rebased };

const takenOver: Guard = { name: 'took over a pull request', test: ({ job }) => job.takenOver };

/** A job that took over a pull request, whose whole change no review round has yet left with nothing to fix. */
const wholeUnreviewed: Guard = { name: 'whole change not yet reviewed', test: ({ job }) => job.takenOver && !job.wholeReviewed };

/** A job that took over a pull request, reviewed as a whole, whose whole change is now being proved. */
const wholeUnproved: Guard = { name: 'whole change not yet proved', test: ({ job }) => job.takenOver && job.wholeReviewed && !job.wholeProved };

/**
 * On a pull request the job took over, the label is the only reason the pipeline is there, so
 * removing it cancels the job (assumption 123 (j)), in whatever state the job is. Its pull request
 * is left open: it is the author's.
 */
const labelRemovedCancels: Rule = { when: [takenOver], to: 'Cancelled', reason: () => 'the auto-merge label was removed from the pull request' };

/**
 * Why a person merges, kept on the job while it is human driven (decided 2026-12-10), so the
 * dashboard can say so. Files a person must merge give their own reason, the event's.
 */
const AUTO_MERGE_OFF = 'auto-merge is off for this job, so a person merges';
const LABEL_REMOVED = 'the auto-merge label was removed from the pull request, so a person merges';

// Rule builders

/** A loop body: runs while the counter is under its cap, parks once the cap is reached. */
function capped<E extends JobEvent>(counter: Counter, rule: Rule<E>): Rule<E>[] {
  const park: Rule<E> = { to: 'NeedsHuman', loop: counter, reason: () => `cap reached: ${counter}` };
  if (rule.when) park.when = rule.when;
  return [{ ...rule, when: [...(rule.when ?? []), underCap(counter)], increment: counter }, park];
}

function session(phase: SessionEffectPhase, detail?: Record<string, string>): EffectSpec {
  return detail ? { kind: 'session', phase, detail } : { kind: 'session', phase };
}

/**
 * Where a job goes once review has converged and the coverage gate is out of the way: the proof
 * that its tests prove its change, just before the first push (decided 2026-11-23).
 */
function afterReview<E extends JobEvent>(extra: Pick<Rule<E>, 'coverageDone'> = {}): Rule<E>[] {
  return [{ ...extra, to: 'ProvingTests' }];
}

/**
 * Where a job goes once its proof is settled before the first push: the last step before anything
 * leaves the machine, stopping for approval when asked to. Every job opens exactly one pull request,
 * greenfield included (decided 2026-09-19).
 */
function afterProof<E extends JobEvent>(): Rule<E>[] {
  return [
    { when: [approvalRequired], to: 'AwaitingApproval' },
    { to: 'OpeningPullRequest' },
  ];
}

/**
 * What a human reviewer can ask for on an open pull request. Bound to `HumanDriven` as well
 * (decided 2026-09-19): a person merging the PR does not mean a person fixing everything themselves.
 */
const humanReview = (state: State): RuleMap => ({
  // After the fix the job waits until no person's change request stands, then merges as it would
  // have before (decided 2026-11-01).
  ChangesRequested: capped('human_review_rounds', {
    to: 'AddressingReview',
    awaitingReviewers: true,
    effects: ({ event }) => [session('address_review', { reviewIds: event.reviewIds.join(',') })],
  }),
  // A question never blocks a merge, so this cap does not park (decided 2026-09-19). The first
  // question past it gets one comment saying so. Later ones change nothing, but a person asked, so
  // they still get a rule of their own and with it a row in the ledger.
  QuestionAsked: [
    {
      when: [underCap('question_rounds')],
      to: 'AnsweringQuestion',
      increment: 'question_rounds',
      effects: ({ event }) => [session('answer_question', { reviewIds: event.reviewIds.join(',') })],
    },
    {
      when: [atCap('question_rounds')],
      to: state,
      increment: 'question_rounds',
      effects: () => [{ kind: 'comment', about: 'question-limit-reached' }],
    },
    { to: state, effects: () => [] },
  ],
});

const lateReview = (reviewIds: number[]): EffectSpec => ({ kind: 'comment', about: 'review-after-hand-over', reviewIds });

/** What the poller can report while the pull request is open and the pipeline is driving. */
const livePullRequest = (state: State): RuleMap => ({
  ...humanReview(state),
  // Whether the base branch fails the same tests is looked at before any fix (decided 2026-11-22),
  // so a red check spends no CI fix attempt until it is known to be the job's own.
  ChecksFailed: [{ to: 'CheckingBase', effects: ({ event }) => [{ kind: 'check-base', checks: event.checks }] }],
  // An empty required-checks set never means merge anything (safety invariant 7).
  NoRequiredChecks: [{ to: 'NeedsHuman', reason: () => 'no required checks on the base branch' }],
  ConflictDetected: capped('conflict_resolutions', { to: 'ResolvingConflict' }),
});

/**
 * The label on the pull request decides who owns the merge (decided 2026-09-19): present means the
 * pipeline, absent means a human. While the job is busy elsewhere, a label change only updates the
 * flag, and the next green CI routes by it. The poller reports a label event whenever the label on
 * the PR disagrees with the flag, so a change that arrives where it is not handled is not lost.
 */
const LABEL_TRACKING_STATES: ReadonlySet<State> = new Set<State>([
  'AwaitingCi',
  'Approving',
  'CheckingBase',
  'WaitingOnBase',
  'BuildGate',
  'ProvingTests',
  'FixingCi',
  'AddressingReview',
  'ResolvingConflict',
  'AwaitingReviewer',
  'NeedsHuman',
]);

function labelTracking(state: State): RuleMap {
  // The build gate, the proof, and the parked state also occur before any pull request exists.
  const when = state === 'BuildGate' || state === 'ProvingTests' || state === 'NeedsHuman' ? { when: [published] } : {};
  return {
    AutoMergeLabelAdded: [{ ...when, to: state, autoMerge: true, effects: () => [] }],
    AutoMergeLabelRemoved: [labelRemovedCancels, { ...when, to: state, autoMerge: false, effects: () => [] }],
  };
}

/** The runtime's part of the pull request's description brought up to date (decided 2026-11-22). */
const DESCRIBE: EffectSpec = { kind: 'describe-pull-request' };

/** A post-PR session changed code: it must build locally before it is pushed (decided 2026-09-19). */
const buildBeforePush: Rule[] = [{ to: 'BuildGate' }];

const specOrRepoAsks = ({ job, event }: Ctx<EventOf<'WorktreeReady'>>): boolean =>
  job.approvalRequired || event.approval === 'required';

/** Each state's own rules, before the rules bound to groups of states are added (read by graph.ts). */
export const SPECIFIC: Readonly<Record<State, RuleMap>> = {
  Received: {
    PreflightPassed: [{ to: 'PreparingWorktree' }],
    PreflightFailed: [{ to: 'NeedsHuman', reason: ({ event }) => `preflight failed: ${event.reason}` }],
  },
  PreparingWorktree: {
    // The job is attended when the spec or the repository says so (decided 2026-10-03). Neither
    // overrides the other: the spec's word is on the row since intake, the repository's arrives here.
    WorktreeReady: [
      // A pull request taken over is open already: the job waits on its checks first, and reviews
      // the whole change at green (assumption 123 (c)). Neither `approval: required` applies (o).
      { when: [takenOver], to: 'AwaitingCi', published: true },
      { when: [greenfield], to: 'Generating', approvalRequired: specOrRepoAsks },
      { to: 'Implementing', approvalRequired: specOrRepoAsks },
    ],
  },
  Generating: {
    // The generation runner walks its own passes; the machine only records each one.
    GenerationPassCompleted: [{ to: 'Generating', effects: () => [] }],
    GenerationCompleted: [{ to: 'BuildGate' }],
  },
  Implementing: {
    ImplementationCompleted: [{ to: 'BuildGate' }],
  },
  BuildGate: {
    BuildPassed: [
      // Once the pull request is open, a passing build is proved, then pushed, and CI takes over.
      { when: [published], to: 'ProvingTests' },
      { to: 'Migrating' },
    ],
    // A repair is new code from the engineer, so after a rebase it is reviewed before the push.
    BuildFailed: capped('build_repairs', { to: 'BuildGate', rebased: false, effects: () => [session('build_repair')] }),
    BuildRepairCompleted: [{ to: 'BuildGate' }],
  },
  Migrating: {
    // A clean rebase right before the first push passed the gate: the job's own changes were
    // reviewed already, and what came in is other people's reviewed code (decided 2026-11-22).
    MigrationNotApplicable: [{ when: [rebased], to: 'OpeningPullRequest' }, { to: 'Reviewing' }],
    // A migration was written: new code nobody has compiled, so build again before review sees it
    // (decided 2026-09-19). The next pass finds nothing pending and carries on. A check command that
    // keeps reporting pending changes would loop here, hence the cap.
    MigrationCompleted: [
      // A written migration is new code, so after a rebase it is reviewed too.
      { when: [underCap('migrations')], to: 'BuildGate', increment: 'migrations', rebased: false },
      {
        to: 'NeedsHuman',
        loop: 'migrations',
        rebased: false,
        reason: () => 'cap reached: migrations (does the migration check still report pending changes?)',
      },
    ],
  },
  Reviewing: {
    ReviewRoundCompleted: [
      // Once the pull request is open, each round is told in its description (decided 2026-11-22).
      ...capped<EventOf<'ReviewRoundCompleted'>>('review_rounds', { when: [published, hasFixableFindings], to: 'Fixing', effects: () => [DESCRIBE, ...entryEffects('Fixing')] }),
      ...capped<EventOf<'ReviewRoundCompleted'>>('review_rounds', { when: [hasFixableFindings], to: 'Fixing' }),
      // A pull request taken over, its whole change reviewed with nothing left to fix: the coverage
      // gate and the proof of the whole change follow, as for the pipeline's own work (assumption 123 (i)).
      { when: [published, wholeUnreviewed, coverageDue], to: 'CoverageGate', wholeReviewed: true },
      { when: [published, wholeUnreviewed], to: 'ProvingTests', wholeReviewed: true },
      // A round on the commits made after the pull request opened: nothing to fix, so on to approval.
      { when: [published], to: 'Approving', effects: () => [DESCRIBE, ...entryEffects('Approving')] },
      { when: [coverageDue], to: 'CoverageGate' },
      ...afterReview<EventOf<'ReviewRoundCompleted'>>(),
    ],
  },
  Fixing: {
    // Any code change rebuilds and re-runs every reviewer.
    FixCompleted: [{ to: 'BuildGate' }],
  },
  CoverageGate: {
    CoverageMet: afterReview({ coverageDone: true }),
    CoverageBelowTarget: [
      {
        when: [underCap('coverage_topups')],
        to: 'CoverageGate',
        increment: 'coverage_topups',
        effects: () => [session('coverage_topup')],
      },
      // Coverage never blocks: out of top-ups means carry on, not park.
      ...afterReview<EventOf<'CoverageBelowTarget'>>({ coverageDone: true }),
    ],
    // The new tests are built, tested, and reviewed like any other change, then measured again.
    CoverageTopUpCompleted: [{ to: 'BuildGate' }],
  },
  // Just before each push, the round's tests must fail with its code undone (decided 2026-11-23).
  ProvingTests: {
    // Proven, or the check cannot tell, or there is nothing to check: none of these blocks.
    ProofSettled: [
      // The whole change of a pull request taken over is proved: pushed when anything was added to
      // it since the review, and back to its checks, then approval (assumption 123 (i)).
      { when: [wholeUnproved], to: 'AwaitingCi', wholeProved: true, effects: () => [{ kind: 'push', unchanged: 'allowed' }] },
      { when: [published], to: 'AwaitingCi', effects: () => [{ kind: 'push' }, DESCRIBE] },
      ...afterProof<EventOf<'ProofSettled'>>(),
    ],
    // The tests pass with the change undone: back to the engineer, and the job parks once the
    // sessions run out, unlike the coverage gate, which carries on.
    NotProven: capped('proof_fixes', { to: 'ProvingTests', effects: () => [session('fix_proof')] }),
    // The changed tests are built and, before the first push, reviewed like any other change, then proved again.
    ProofFixCompleted: [{ to: 'BuildGate' }],
  },
  AwaitingApproval: {
    Approved: [{ to: 'OpeningPullRequest' }],
    Declined: [{ to: 'Cancelled', reason: ({ event }) => `declined by ${event.by}` }],
  },
  // The branch is brought up to date with the base right before the first push, every time the job
  // comes here from review or approval, by a rebase (decided 2026-11-22).
  OpeningPullRequest: {
    // Clean, and the base had moved: the gate runs on the result, then the job comes back here.
    BaseRebased: [{ to: 'BuildGate', rebased: true }],
    // A person's commits on the published branch: built and reviewed like any change.
    BranchTakenIn: [{ to: 'BuildGate', rebased: false }],
    // The rebase stopped on a conflict: the engineer settles it, as after the pull request opens.
    ConflictDetected: capped('conflict_resolutions', { to: 'ResolvingConflict' }),
    PullRequestOpened: [{ to: 'AwaitingCi', published: true, rebased: false }],
  },
  AwaitingCi: {
    ...livePullRequest('AwaitingCi'),
    // Green: the reviewer account approves, on the strength of the local review (decided 2026-11-01).
    ChecksPassed: [{ to: 'Approving' }],
  },
  // A red required check, compared with the base branch's CI (decided 2026-11-22).
  CheckingBase: {
    // The base fails every test the checks failed: the job waits, spending no CI fix attempt, and the
    // time it waits is not counted against its hours.
    BaseRed: [
      {
        to: 'WaitingOnBase',
        reason: ({ event }) =>
          `waiting: ${event.branch} is red: ${event.tests.length === 1 ? 'the test' : 'the tests'} ${event.tests.map((test) => `"${test}"`).join(', ')} also ${event.tests.length === 1 ? 'fails' : 'fail'} there, in ${event.blocking.map((one) => `${one.workflow} / ${one.job} (${one.url})`).join(', ')}`,
        effects: ({ event }) => [{ kind: 'watch-base', branch: event.branch, commit: event.commit, blocking: event.blocking }],
      },
    ],
    // The job's own failure, at least in part: the CI fix as before, told which tests also fail on the base.
    BaseNotRed: capped('ci_fixes', {
      to: 'FixingCi',
      effects: ({ event }) => [session('fix_ci', { checks: event.checks.join(', '), alsoOnBase: event.alsoOnBase.join('\n') })],
    }),
  },
  WaitingOnBase: {
    // The base is merged in and pushed, so the checks run again; a red one is compared again.
    BaseFixed: [{ to: 'AwaitingCi', effects: () => [{ kind: 'take-in-base' }, DESCRIBE] }],
  },
  Approving: {
    // Commits nobody has reviewed yet are reviewed first, those commits only.
    ReviewNeeded: [{ to: 'Reviewing' }],
    ApprovedAndGreen: [{ when: [awaitingReviewers], to: 'AwaitingReviewer' }, { when: [autoMerge], to: 'ReadyToMerge' }, { to: 'HumanDriven', reason: () => AUTO_MERGE_OFF }],
  },
  FixingCi: {
    CiFixCompleted: buildBeforePush,
    // The base merged at the start of the fix conflicted (decided 2026-11-22): settled first, and the
    // checks run again on the result before anything is fixed.
    ConflictDetected: capped('conflict_resolutions', { to: 'ResolvingConflict' }),
  },
  AddressingReview: { ReviewAddressed: buildBeforePush },
  // Back to where the question came from without that state's work, except the last look before the
  // merge: a question it found first cut it short, so it runs again.
  AnsweringQuestion: { QuestionAnswered: [{ to: BACK, effects: ({ job }) => (job.stateBeforeQuestion === 'ReadyToMerge' ? entryEffects('ReadyToMerge') : []) }] },
  ResolvingConflict: { ConflictResolved: buildBeforePush },
  ReadyToMerge: {
    ...livePullRequest('ReadyToMerge'),
    MergePreconditionsMet: [{ to: 'Merging' }],
    HumanMergeRequired: [{ to: 'HumanDriven', reason: ({ event }) => event.reason }],
    // Removing the label is the veto, and it gives the merge back to a human.
    AutoMergeLabelRemoved: [labelRemovedCancels, { to: 'HumanDriven', autoMerge: false, reason: () => LABEL_REMOVED }],
  },
  Merging: {
    ...livePullRequest('Merging'),
    AutoMergeLabelRemoved: [labelRemovedCancels, { to: 'HumanDriven', autoMerge: false, reason: () => LABEL_REMOVED }],
    // Often thrown out with another pull request of the same queue batch: handed over again
    // (decided 2026-11-01). A red check comes as `ChecksFailed` instead.
    MergeEvicted: capped('merge_queue_evictions', { to: 'ReadyToMerge' }),
    // Once the merge is handed over, a review is not acted on (decided 2026-11-01): the code host
    // cannot stop people from reviewing, so they are told to raise it as a new change. No cap is spent.
    ChangesRequested: [{ to: 'Merging', effects: ({ event }) => [lateReview(event.reviewIds)] }],
    QuestionAsked: [{ to: 'Merging', effects: ({ event }) => [lateReview(event.reviewIds)] }],
  },
  // A fixed change request, green and approved by the pipeline: the people who asked look again.
  // Their approval gives the merge back to whoever owned it before (decided 2026-11-01).
  AwaitingReviewer: {
    ...livePullRequest('AwaitingReviewer'),
    ReviewersApproved: [
      { when: [autoMerge], to: 'ReadyToMerge', awaitingReviewers: false },
      { to: 'HumanDriven', awaitingReviewers: false, reason: () => AUTO_MERGE_OFF },
    ],
  },
  HumanDriven: {
    // Red checks stay with the human here; reviews and questions do not.
    ...humanReview('HumanDriven'),
    // Nor do conflicts (decided 2026-09-19): a conflicting PR cannot be merged by anyone, and CI
    // cannot even run on it.
    ConflictDetected: capped('conflict_resolutions', { to: 'ResolvingConflict' }),
    // Adding the label hands the merge to the pipeline, and it stays handed over through later fixes.
    AutoMergeLabelAdded: [{ to: 'ReadyToMerge', autoMerge: true }],
  },
  NeedsHuman: {
    ResumeRequested: [{ to: RESUME }],
  },
  Merged: {},
  Cancelled: {},
};

/** Rules bound to groups of states. A state's own rule list for the same event takes precedence. */
function shared(state: State): RuleMap {
  if (TERMINAL_STATES.has(state)) return {};
  const rules: RuleMap = {
    CancelRequested: [{ to: 'Cancelled', reason: ({ event }) => `cancelled by ${event.by}` }],
    AutoMergeLabelRemoved: [labelRemovedCancels],
  };
  if (state !== 'NeedsHuman') {
    rules.Fault = [{ to: 'NeedsHuman', reason: ({ event }) => event.reason }];
    rules.PersonNeeded = [
      {
        to: 'NeedsHuman',
        reason: ({ event }) => event.reason,
        effects: () => [{ kind: 'remember-park' }, { kind: 'notify', about: 'parked' }],
      },
    ];
    rules.BudgetExceeded = [{ to: 'NeedsHuman', reason: ({ event }) => budgetReason(event) }];
  }
  if (SESSION_STATES.has(state)) {
    rules.SessionInterrupted = [
      // An orderly stop of the runtime (a restart after a config change, an update) is not the
      // job's trouble, so it uses no recovery (decided by Kristian on 2026-11-28).
      {
        when: [byRestart],
        to: state,
        effects: () => [{ kind: 'recover-session', mode: 'resume-or-restart' }],
      },
      {
        when: [underCap('session_recoveries')],
        to: state,
        increment: 'session_recoveries',
        effects: () => [{ kind: 'recover-session', mode: 'resume-or-restart' }],
      },
      // Past the budget, one fresh session re-grounded with the spec, the plan, and the diff so far.
      {
        when: [atCap('session_recoveries')],
        to: state,
        increment: 'session_recoveries',
        effects: () => [{ kind: 'recover-session', mode: 'reground' }],
      },
      { to: 'NeedsHuman', loop: 'session_recoveries', reason: () => 'cap reached: session_recoveries' },
    ];
    // No account or model hopping: park, and come back when the limit resets.
    rules.RateLimited = [
      {
        to: 'NeedsHuman',
        reason: ({ event }) => `rate limited until ${event.resetAt}`,
        effects: ({ event }) => [
          { kind: 'schedule-resume', at: event.resetAt },
          { kind: 'notify', about: 'parked' },
        ],
      },
    ];
  }
  if (PULL_REQUEST_STATES.has(state)) {
    // Merging a PR by hand completes the job; closing one cancels it.
    rules.PullRequestMerged = [{ to: 'Merged' }];
    rules.PullRequestClosed = [{ to: 'Cancelled', reason: () => 'pull request closed' }];
  }
  if (LABEL_TRACKING_STATES.has(state)) Object.assign(rules, labelTracking(state));
  if (state === 'BuildGate' || state === 'ProvingTests') {
    // The build gate and the proof also run after the pull request is open, so a merge or a close can arrive here.
    rules.PullRequestMerged = [{ when: [published], to: 'Merged' }];
    rules.PullRequestClosed = [{ when: [published], to: 'Cancelled', reason: () => 'pull request closed' }];
  }
  return rules;
}

export const TABLE: Readonly<Record<State, RuleMap>> = Object.fromEntries(
  STATES.map((state) => [state, { ...shared(state), ...SPECIFIC[state] }]),
) as Record<State, RuleMap>;

/** What entering a state asks the workers to do. */
export function entryEffects(to: State): EffectSpec[] {
  switch (to) {
    case 'Received':
      return [{ kind: 'preflight' }];
    case 'PreparingWorktree':
      return [{ kind: 'prepare-worktree' }];
    case 'Generating':
      return [session('generate')];
    case 'Implementing':
      return [session('implement')];
    case 'BuildGate':
      return [{ kind: 'build' }];
    case 'Migrating':
      return [{ kind: 'migrate' }];
    case 'Reviewing':
      return [{ kind: 'review' }];
    case 'Fixing':
      return [session('fix_findings')];
    case 'CoverageGate':
      return [{ kind: 'coverage' }];
    case 'ProvingTests':
      return [{ kind: 'prove' }];
    case 'AwaitingApproval':
      return [{ kind: 'notify', about: 'approval-needed' }];
    case 'OpeningPullRequest':
      return [{ kind: 'open-pull-request' }];
    case 'AwaitingCi':
      return []; // the poller drives this state
    case 'Approving':
      return [{ kind: 'approve' }];
    case 'CheckingBase':
    case 'WaitingOnBase':
      return []; // the rule that enters each names the checks or the base CI jobs its effect needs
    case 'FixingCi':
      return [session('fix_ci')];
    case 'AddressingReview':
      return [session('address_review')];
    case 'AnsweringQuestion':
      return [session('answer_question')];
    case 'ResolvingConflict':
      return [session('resolve_conflict')];
    case 'ReadyToMerge':
      return [{ kind: 'check-merge-preconditions' }];
    case 'Merging':
      return [{ kind: 'enable-auto-merge' }];
    case 'AwaitingReviewer':
      return []; // the poller drives this state
    case 'HumanDriven':
      return [{ kind: 'notify', about: 'human-driven' }];
    case 'NeedsHuman':
      return [{ kind: 'notify', about: 'parked' }];
    case 'Merged':
      // The checks after the merge come last: they may wait up to two hours on the code host's CI.
      return [{ kind: 'cleanup-worktree' }, { kind: 'notify', about: 'merged' }, { kind: 'follow-base-ci' }, { kind: 'flaky-tests' }, { kind: 'slow-tests' }];
    case 'Cancelled':
      return [{ kind: 'cleanup-worktree' }, { kind: 'notify', about: 'cancelled' }];
  }
}

/**
 * Where a job parked in `from` continues (decided 2026-09-19). Before any pull request exists it
 * returns to where it stopped. Once one exists, the poller re-detects what needs doing from the
 * pull request itself, which is safer than replaying a request whose detail is gone.
 */
export function resumeTarget(from: State, job: JobSnapshot): State {
  return job.published ? 'AwaitingCi' : from;
}
