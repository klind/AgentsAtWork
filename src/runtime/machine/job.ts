import type { Counters } from './policy.js';
import type { State } from './states.js';

export type Flow = 'brownfield' | 'greenfield';

/**
 * The part of the job row the state machine reads and writes. Everything else on the row
 * (branch, worktree path, leases) belongs to other components.
 */
export interface JobSnapshot {
  state: State;
  flow: Flow;
  /**
   * Whether the pipeline currently owns the merge. Starts as the spec's `auto_merge`; after that the
   * label on the pull request drives it.
   */
  autoMerge: boolean;
  approvalRequired: boolean;
  counters: Counters;
  /** Set once the pull request has been opened. From then on a passing build is pushed, not reviewed. */
  published: boolean;
  /** Set once the coverage gate has passed or given up, so it never runs again for this job. */
  coverageDone: boolean;
  /**
   * Set when the branch was rebased on the base right before the first push, cleanly, and has not
   * been changed since (decided 2026-11-22). While set, a passing gate and migration check lead
   * straight to the push, with no review, and the push fetches nothing again.
   */
  rebased: boolean;
  /** Where a parked job continues from. Set only while the job is in `NeedsHuman`. */
  resumeState: State | null;
  /** Where the job was when a question arrived. Set only while the job is in `AnsweringQuestion`. */
  stateBeforeQuestion: State | null;
  /**
   * Set once a person's change request was worked on (decided 2026-11-01). While set, a green and
   * approved pull request waits until no change request stands instead of merging.
   */
  awaitingReviewers: boolean;
  /** Why the job is parked or was cancelled. */
  reason: string | null;
}
