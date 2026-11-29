import type { Job, LedgerEntry } from './api';

/**
 * Where a job's time went, read from the ledger's state changes (asked for by Kristian,
 * 2026-11-29). Each state belongs to one kind of time; the grouping is an assumption of this
 * page, not of the runtime's machine.
 */
export type TimeKind = 'working' | 'review' | 'ci' | 'person' | 'merge';

const KIND_OF: Record<string, TimeKind> = {
  Received: 'working',
  PreparingWorktree: 'working',
  Generating: 'working',
  Implementing: 'working',
  BuildGate: 'working',
  Migrating: 'working',
  Fixing: 'working',
  CoverageGate: 'working',
  ProvingTests: 'working',
  OpeningPullRequest: 'working',
  CheckingBase: 'working',
  FixingCi: 'working',
  AddressingReview: 'working',
  AnsweringQuestion: 'working',
  ResolvingConflict: 'working',
  Approving: 'working',
  Reviewing: 'review',
  AwaitingCi: 'ci',
  WaitingOnBase: 'ci',
  AwaitingApproval: 'person',
  AwaitingReviewer: 'person',
  HumanDriven: 'person',
  NeedsHuman: 'person',
  ReadyToMerge: 'merge',
  Merging: 'merge',
};

/** The kinds in the order the legend lists them. */
export const TIME_KINDS: readonly TimeKind[] = ['working', 'review', 'ci', 'person', 'merge'];

/** One stretch of the bar: a run of states of one kind. A review stretch is one round. */
export interface TimeSegment {
  kind: TimeKind;
  start: number;
  end: number;
  /** The review round, counted from 1, for a review stretch. */
  round: number | null;
}

export interface TimeSplit {
  start: number;
  end: number;
  segments: TimeSegment[];
  totals: Record<TimeKind, number>;
}

/**
 * The stretches from the job's arrival to its end, or to now while it runs. A state that is not
 * known to the page counts as working. Merged and Cancelled end the bar and take no time.
 */
export function timeSplit(job: Pick<Job, 'createdAt' | 'endedAt'>, ledger: readonly LedgerEntry[], now: number = Date.now()): TimeSplit {
  const received = ledger.find((entry) => entry.kind === 'JobReceived');
  const start = Date.parse(received?.at ?? job.createdAt);
  const end = Math.max(start, job.endedAt === null ? now : Date.parse(job.endedAt));

  // Every moment the job entered a state, in order.
  const entered: { state: string; at: number }[] = [{ state: 'Received', at: start }];
  for (const entry of ledger) {
    if (entry.kind === 'Transition' && entry.to !== null) entered.push({ state: entry.to, at: Date.parse(entry.at) });
  }

  const segments: TimeSegment[] = [];
  let rounds = 0;
  entered.forEach((step, index) => {
    if (step.state === 'Merged' || step.state === 'Cancelled') return;
    const from = Math.min(Math.max(step.at, start), end);
    const to = Math.min(index + 1 < entered.length ? entered[index + 1]!.at : end, end);
    const kind = KIND_OF[step.state] ?? 'working';
    const last = segments[segments.length - 1];
    // Back-to-back states of one kind are one stretch, except that every review is its own round.
    if (last && last.kind === kind && kind !== 'review') {
      last.end = Math.max(last.end, to);
      return;
    }
    if (kind === 'review') rounds += 1;
    segments.push({ kind, start: from, end: Math.max(from, to), round: kind === 'review' ? rounds : null });
  });

  const totals: Record<TimeKind, number> = { working: 0, review: 0, ci: 0, person: 0, merge: 0 };
  for (const segment of segments) totals[segment.kind] += segment.end - segment.start;
  return { start, end, segments, totals };
}
