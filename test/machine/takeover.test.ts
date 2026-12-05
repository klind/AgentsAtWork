import { describe, expect, it } from 'vitest';
import type { JobEvent } from '../../src/runtime/machine/events.js';
import { transition } from '../../src/runtime/machine/machine.js';
import { DEFAULT_POLICY } from '../../src/runtime/machine/policy.js';
import { drive, newJob } from '../support/drive.js';

/** A pull request someone else opened, taken over (DESIGN.md section 15, assumption 123). */
const takenOver = () => newJob({ takenOver: true, autoMerge: true });

/** From the takeover to the first review of the whole change. */
const TO_WHOLE_REVIEW: JobEvent[] = [{ type: 'PreflightPassed' }, { type: 'WorktreeReady', approval: 'not_required' }, { type: 'ChecksPassed' }, { type: 'ReviewNeeded' }];

describe('a pull request taken over', () => {
  it('goes from its worktree straight to its checks, as an open pull request', () => {
    const { job, path } = drive(takenOver(), TO_WHOLE_REVIEW.slice(0, 2));
    expect(path).toEqual(['Received', 'PreparingWorktree', 'AwaitingCi']);
    expect(job.published).toBe(true);
  });

  it('reviews the whole change once green, proves it whole, then approves and merges', () => {
    const { job, path, effects } = drive(takenOver(), [...TO_WHOLE_REVIEW, { type: 'ReviewRoundCompleted', fixable: 0 }, { type: 'ProofSettled', result: 'proven' }]);
    expect(path.slice(2)).toEqual(['AwaitingCi', 'Approving', 'Reviewing', 'ProvingTests', 'AwaitingCi']);
    expect(job).toMatchObject({ wholeReviewed: true, wholeProved: true });
    // Nothing was added to the branch, and the checks have seen its head already.
    expect(effects).toContainEqual({ kind: 'push', unchanged: 'allowed' });

    const merged = drive(job, [{ type: 'ChecksPassed' }, { type: 'ApprovedAndGreen' }, { type: 'MergePreconditionsMet' }, { type: 'PullRequestMerged' }]);
    expect(merged.path.slice(1)).toEqual(['Approving', 'ReadyToMerge', 'Merging', 'Merged']);
  });

  it('fixes what the review of the whole change finds, pushes the fix, and reviews again, before the whole proof', () => {
    const { job, path, effects } = drive(takenOver(), [
      ...TO_WHOLE_REVIEW,
      { type: 'ReviewRoundCompleted', fixable: 2 },
      { type: 'FixCompleted' },
      { type: 'BuildPassed' },
      { type: 'ProofSettled', result: 'proven' },
    ]);
    expect(path.slice(4)).toEqual(['Reviewing', 'Fixing', 'BuildGate', 'ProvingTests', 'AwaitingCi']);
    // The fix's own proof: pushed as any fix, with something new on the branch.
    expect(effects).toContainEqual({ kind: 'push' });
    expect(job).toMatchObject({ wholeReviewed: false, wholeProved: false });

    const again = drive(job, [{ type: 'ChecksPassed' }, { type: 'ReviewNeeded' }, { type: 'ReviewRoundCompleted', fixable: 0 }]);
    expect(again.path.slice(1)).toEqual(['Approving', 'Reviewing', 'ProvingTests']);
    expect(again.job).toMatchObject({ wholeReviewed: true, wholeProved: false });
  });

  it('cancels when the auto-merge label is taken off, wherever the job is', () => {
    for (const events of [TO_WHOLE_REVIEW.slice(0, 2), TO_WHOLE_REVIEW]) {
      const { job } = drive(drive(takenOver(), events).job, [{ type: 'AutoMergeLabelRemoved' }]);
      expect(job.state).toBe('Cancelled');
      expect(job.reason).toBe('the auto-merge label was removed from the pull request');
    }
  });

  it('leaves a job of its own on the label as before: a person takes the merge over', () => {
    const own = newJob({ state: 'AwaitingCi', published: true, autoMerge: true });
    const result = transition(own, { type: 'AutoMergeLabelRemoved' }, DEFAULT_POLICY);
    expect(result.accepted && result.job.state).not.toBe('Cancelled');
  });
});
