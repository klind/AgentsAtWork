/**
 * Every state a job can be in (DESIGN.md section 5). A job is always in exactly one.
 */
export const STATES = [
  'Received',
  'PreparingWorktree',
  'Generating',
  'Implementing',
  'BuildGate',
  'Migrating',
  'Reviewing',
  'Fixing',
  'CoverageGate',
  // Just before each push: the round's tests must fail with its code undone (decided 2026-11-23).
  'ProvingTests',
  'AwaitingApproval',
  'OpeningPullRequest',
  'AwaitingCi',
  'Approving',
  // A red required check: whether the base branch fails the same tests is looked at first.
  'CheckingBase',
  // The base branch fails every test the job's checks failed: the job waits for it to be fixed.
  'WaitingOnBase',
  'FixingCi',
  'AddressingReview',
  'AnsweringQuestion',
  'ResolvingConflict',
  'ReadyToMerge',
  'Merging',
  'AwaitingReviewer',
  'HumanDriven',
  'NeedsHuman',
  'Merged',
  'Cancelled',
] as const;

export type State = (typeof STATES)[number];

/** Terminal states are never left. */
export const TERMINAL_STATES: ReadonlySet<State> = new Set<State>(['Merged', 'Cancelled']);

/** States in which a harness session may be running, including the gates that only run repair sessions. */
export const SESSION_STATES: ReadonlySet<State> = new Set<State>([
  'Generating',
  'Implementing',
  'BuildGate',
  'Migrating',
  'Reviewing',
  'Fixing',
  'CoverageGate',
  'ProvingTests',
  'FixingCi',
  'AddressingReview',
  'AnsweringQuestion',
  'ResolvingConflict',
]);

/** States in which the pull request may exist on the code host, so a merge or a close can arrive. */
export const PULL_REQUEST_STATES: ReadonlySet<State> = new Set<State>([
  'AwaitingCi',
  'Approving',
  'CheckingBase',
  'WaitingOnBase',
  'FixingCi',
  'AddressingReview',
  'AnsweringQuestion',
  'ResolvingConflict',
  'ReadyToMerge',
  'Merging',
  'AwaitingReviewer',
  'HumanDriven',
  'NeedsHuman',
]);

export function isTerminal(state: State): boolean {
  return TERMINAL_STATES.has(state);
}
