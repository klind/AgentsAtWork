import type { Job, LedgerEntry } from './api';

/**
 * The stages a job goes through, in order, as the job page's stage bar shows them (asked for by
 * Kristian, 2026-11-28; the grouping is assumption 117 in DESIGN.md). Each groups the states of
 * the runtime's machine that belong to it; a loop such as review and fix stays within one stage.
 */
export interface Stage {
  label: string;
  states: readonly string[];
}

const ALL_STAGES: readonly Stage[] = [
  { label: 'Received', states: ['Received'] },
  { label: 'Worktree', states: ['PreparingWorktree'] },
  { label: 'Implement', states: ['Generating', 'Implementing'] },
  { label: 'Build', states: ['BuildGate', 'Migrating'] },
  { label: 'Review', states: ['Reviewing', 'Fixing'] },
  { label: 'Tests', states: ['CoverageGate', 'ProvingTests'] },
  { label: 'Approval', states: ['AwaitingApproval'] },
  { label: 'Pull request', states: ['OpeningPullRequest'] },
  { label: 'CI and review', states: ['AwaitingCi', 'CheckingBase', 'WaitingOnBase', 'FixingCi', 'AddressingReview', 'AnsweringQuestion', 'ResolvingConflict', 'AwaitingReviewer', 'Approving'] },
  { label: 'Merge', states: ['ReadyToMerge', 'Merging', 'HumanDriven'] },
  { label: 'Merged', states: ['Merged'] },
];

/** The stages of this job: Approval only when the job asks for it. */
export function stagesOf(job: Pick<Job, 'approvalRequired'>): Stage[] {
  return ALL_STAGES.filter((stage) => stage.label !== 'Approval' || job.approvalRequired);
}

/** Where the job is on its stages: the index of its stage, and how it stands there. */
export interface Progress {
  at: number;
  /** `working` at a stage now, `parked` there for a person, `cancelled` there, `done` once merged. */
  how: 'working' | 'parked' | 'cancelled' | 'done';
  /**
   * The furthest stage the job has reached, never before `at`. A job that loops back, say from
   * Review to Build after a fix, keeps the stages it reached blue (Kristian, 2026-11-29).
   */
  furthest: number;
}

/**
 * A parked or cancelled job is placed at the stage of the state it left for NeedsHuman or Cancelled,
 * read from the ledger's last transition into it. -1 when no stage is known. The furthest stage is
 * read from every transition in the ledger.
 */
export function progressOf(job: Pick<Job, 'state' | 'approvalRequired'>, ledger: readonly LedgerEntry[]): Progress {
  const stages = stagesOf(job);
  const index = (state: string | null) => (state === null ? -1 : stages.findIndex((stage) => stage.states.includes(state)));
  const reached = (at: number) =>
    ledger.reduce((most, entry) => (entry.kind === 'Transition' ? Math.max(most, index(entry.from), index(entry.to)) : most), at);
  if (job.state === 'Merged') return { at: stages.length - 1, how: 'done', furthest: stages.length - 1 };
  if (job.state === 'NeedsHuman' || job.state === 'Cancelled') {
    const left = [...ledger].reverse().find((entry) => entry.kind === 'Transition' && entry.to === job.state);
    const at = index(left?.from ?? null);
    return { at, how: job.state === 'NeedsHuman' ? 'parked' : 'cancelled', furthest: reached(at) };
  }
  const at = index(job.state);
  return { at, how: 'working', furthest: reached(at) };
}
