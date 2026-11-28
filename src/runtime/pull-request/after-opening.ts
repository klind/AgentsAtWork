import type { JobEvent } from '../machine/events.js';
import type { LedgerEntry } from '../store/job-store.js';
import type { WorkAfterOpening } from './text.js';

type Round = { kind: 'ci'; checks: string[] } | { kind: 'change-request'; reviewer: string } | { kind: 'conflict'; files: string[] };

/**
 * The rounds of work since the pull request opened, read from the job's ledger, in order (decided
 * 2026-11-22). A round that changed code counts once its push is out: a CI fix, a person's change
 * request, or the base branch merged in. A person's questions count once they are answered. A
 * round still under way, or one that ended without a push, is not listed.
 */
export function workAfterOpening(ledger: readonly LedgerEntry[]): WorkAfterOpening[] {
  const opened = ledger.findIndex((entry) => entry.kind === 'Transition' && entry.eventType === 'PullRequestOpened');
  if (opened < 0) return [];
  const work: WorkAfterOpening[] = [];
  let round: Round | null = null;
  let question: string | null = null;
  for (const entry of ledger.slice(opened + 1)) {
    if (entry.kind === 'Transition') {
      const event = entry.detail.event as JobEvent | undefined;
      if (entry.to === 'FixingCi' && event?.type === 'BaseNotRed') round = { kind: 'ci', checks: event.checks };
      // A fixed base merged in after the job waited on it (decided 2026-11-22), pushed by that effect itself.
      else if (entry.to === 'AwaitingCi' && event?.type === 'BaseFixed') round = { kind: 'conflict', files: [] };
      else if (entry.to === 'AddressingReview' && event?.type === 'ChangesRequested') round = { kind: 'change-request', reviewer: event.reviewer };
      else if (entry.to === 'ResolvingConflict' && event?.type === 'ConflictDetected') round = { kind: 'conflict', files: [] };
      else if (entry.to === 'AnsweringQuestion' && event?.type === 'QuestionAsked') question = event.reviewer;
      continue;
    }
    if (entry.kind !== 'EffectExecuted') continue;
    const detail = entry.detail;
    if (detail.kind === 'session' && round?.kind === 'conflict' && Array.isArray(detail.conflicted)) {
      round.files = detail.conflicted.filter((file): file is string => typeof file === 'string');
    } else if (detail.kind === 'session' && question !== null && (typeof detail.replied === 'number' || typeof detail.wouldReply === 'number')) {
      work.push({ kind: 'question', reviewer: question, replies: typeof detail.replied === 'number' ? detail.replied : (detail.wouldReply as number) });
      question = null;
    } else if ((detail.kind === 'push' || detail.kind === 'take-in-base') && round !== null) {
      // In dry run nothing is pushed, and the ledger names the commit that would have been.
      const commit = typeof detail.pushed === 'string' ? detail.pushed : typeof detail.wouldPush === 'string' ? detail.wouldPush : null;
      if (commit !== null) work.push({ ...round, commit });
      round = null;
    }
  }
  return work;
}
