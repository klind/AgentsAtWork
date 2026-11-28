/**
 * How a job's state shows (decided 2026-11-28): red for a job that needs a person, green for
 * merged, yellow for one that waits on someone else, gray for one in progress or cancelled. Blue
 * stays the color of what a person can do.
 */
export type Tone = 'bad' | 'good' | 'warn' | 'idle';

const NAMES: Record<string, string> = {
  Received: 'Received',
  PreparingWorktree: 'Preparing worktree',
  Generating: 'Generating',
  Implementing: 'Implementing',
  BuildGate: 'Build gate',
  Migrating: 'Migrating',
  Reviewing: 'Reviewing',
  Fixing: 'Fixing',
  CoverageGate: 'Coverage gate',
  ProvingTests: 'Proving tests',
  AwaitingApproval: 'Awaiting approval',
  OpeningPullRequest: 'Opening pull request',
  AwaitingCi: 'Awaiting CI',
  Approving: 'Approving',
  CheckingBase: 'Checking base',
  WaitingOnBase: 'Waiting on base',
  FixingCi: 'Fixing CI',
  AddressingReview: 'Addressing review',
  AnsweringQuestion: 'Answering question',
  ResolvingConflict: 'Resolving conflict',
  ReadyToMerge: 'Ready to merge',
  Merging: 'Merging',
  AwaitingReviewer: 'Awaiting reviewer',
  HumanDriven: 'Human driven',
  NeedsHuman: 'Needs a person',
  Merged: 'Merged',
  Cancelled: 'Cancelled',
};

export function stateName(state: string): string {
  return NAMES[state] ?? state;
}

export function stateTone(state: string): Tone {
  if (state === 'NeedsHuman') return 'bad';
  if (state === 'Merged') return 'good';
  if (state === 'AwaitingApproval' || state === 'AwaitingReviewer' || state === 'WaitingOnBase' || state === 'HumanDriven') return 'warn';
  return 'idle';
}

export function isEnded(state: string): boolean {
  return state === 'Merged' || state === 'Cancelled';
}

/**
 * Whether the runtime is at work on the job: a session, a gate, or waiting on CI, which it watches
 * itself. Not while the job waits on a person (red or yellow), and not once it has ended.
 */
export function isWorking(state: string, dryRunEnded = false): boolean {
  return stateTone(state) === 'idle' && !isEnded(state) && !dryRunEnded;
}

/** What a job at the end of a dry run waits on: nothing (decided by Kristian, 2026-11-28). */
export const DRY_RUN_ENDED = 'Dry run: the pull request was not opened, so nothing comes after this. Cancel the job when you are done looking.';
