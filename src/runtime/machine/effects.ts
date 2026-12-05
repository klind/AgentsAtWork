import type { RedBaseCheck } from './events.js';

/**
 * Outward actions the state machine asks for. The machine only names them; a worker executes them
 * after the transition has committed, and reports the outcome back as an event.
 */

/**
 * Phase names are the keys of the teampack's phase map (DESIGN.md section 7), which must map every one.
 * `tests` is the greenfield tests pass, which the `generate` session runs among its passes; nothing
 * queues it on its own. `triage` is the park triage, which runs as its own effect, never as a
 * `session`, and only as a read-only role.
 */
export const PHASES = [
  'generate',
  'implement',
  'build_repair',
  'migrate',
  'tests',
  'coverage_topup',
  // The new tests still pass with the change undone (decided 2026-11-23).
  'fix_proof',
  'fix_findings',
  'fix_ci',
  'address_review',
  'answer_question',
  'resolve_conflict',
  'triage',
] as const;

export type Phase = (typeof PHASES)[number];

/** The phases a `session` effect runs. */
export type SessionEffectPhase = Exclude<Phase, 'triage'>;

export type EffectSpec =
  | { kind: 'preflight' }
  | { kind: 'prepare-worktree' }
  | { kind: 'session'; phase: SessionEffectPhase; detail?: Record<string, string> }
  | { kind: 'recover-session'; mode: 'resume-or-restart' | 'reground' }
  | { kind: 'kill-session' }
  | { kind: 'build' }
  | { kind: 'migrate' }
  | { kind: 'review' }
  | { kind: 'coverage' }
  // Just before each push (decided 2026-11-23): in a throwaway copy the round's changes to code are
  // undone, its changes to tests kept, and the tests it changed must fail.
  | { kind: 'prove' }
  | { kind: 'open-pull-request' }
  // `unchanged: 'allowed'` after the whole change of a pull request taken over was proved (assumption
  // 123 (i)): the review may have left nothing to change, and then there is nothing to push.
  | { kind: 'push'; unchanged?: 'allowed' }
  // After each push and each review round once the pull request is open: the runtime's part of the
  // description, between its markers, brought up to date, never over a person's edit (decided 2026-11-22).
  | { kind: 'describe-pull-request' }
  | { kind: 'approve' }
  | { kind: 'comment'; about: 'question-limit-reached' }
  // People reviewed after the merge was handed over: they are told it is not acted on.
  | { kind: 'comment'; about: 'review-after-hand-over'; reviewIds: number[] }
  | { kind: 'check-merge-preconditions' }
  | { kind: 'enable-auto-merge' }
  | { kind: 'schedule-resume'; at: string }
  // At every park of a job without a pull request: its work, committed or not, is pushed to its
  // branch, so a person can fix it on the code host (decided 2026-11-21).
  | { kind: 'publish-work' }
  // At a park only a person's answer can lift: what the pull request, the issue, and the branch look
  // like now, so a resume can tell whether anything changed since.
  | { kind: 'remember-park' }
  // First on every resume: a person's commits on the job's branch are taken in, and what people wrote
  // since the park is kept for the next session.
  | { kind: 'take-in' }
  // At every park but the one the runtime lifts itself: a read-only session explains the park in
  // plain words with steps, before the person is told (decided 2026-11-21).
  | { kind: 'triage' }
  // After a merge, reading only the code host's CI runs (decided 2026-11-21): the base branch's run
  // that contains the merge, followed and told when red; flaky tests and slower test steps filed as
  // issues the pipeline takes.
  | { kind: 'follow-base-ci' }
  // A red required check (decided 2026-11-22): the base branch's CI on the base commit the branch
  // contains is read, once it has ended, and compared with the tests the red checks failed.
  | { kind: 'check-base'; checks: string[] }
  // While the base is red: looked at each minute until each base CI job that held the job back
  // passes in a newer run of the base branch.
  | { kind: 'watch-base'; branch: string; commit: string; blocking: RedBaseCheck[] }
  // The base was fixed: it is merged into the branch and pushed, so the checks run again.
  | { kind: 'take-in-base' }
  | { kind: 'flaky-tests' }
  | { kind: 'slow-tests' }
  | { kind: 'cleanup-worktree' }
  | { kind: 'notify'; about: 'parked' | 'approval-needed' | 'human-driven' | 'merged' | 'cancelled' };

export type EffectKind = EffectSpec['kind'];
