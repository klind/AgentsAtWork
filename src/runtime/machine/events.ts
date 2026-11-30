/**
 * Everything that can happen to a job. Events are facts reported by the runtime's workers, the
 * poller, or a human through the dashboard. The state machine is the only thing that decides what
 * a fact means for the job.
 */
export type JobEvent =
  // Pre-job check and worktree
  | { type: 'PreflightPassed' }
  | { type: 'PreflightFailed'; reason: string }
  // `approval` is what the repository's own .agentsatwork.yml says, first read at this step.
  | { type: 'WorktreeReady'; approval: 'required' | 'not_required' }
  // Writing sessions before the first push
  | { type: 'GenerationPassCompleted'; pass: string }
  | { type: 'GenerationCompleted' }
  | { type: 'ImplementationCompleted' }
  // Build gate
  | { type: 'BuildPassed' }
  | { type: 'BuildFailed' }
  | { type: 'BuildRepairCompleted' }
  // Migration
  | { type: 'MigrationNotApplicable' }
  | { type: 'MigrationCompleted' }
  // Local review loop
  | { type: 'ReviewRoundCompleted'; fixable: number }
  | { type: 'FixCompleted' }
  // Coverage gate. A measurement that fails parks the job as a fault (decided 2026-11-06).
  | { type: 'CoverageMet' }
  | { type: 'CoverageBelowTarget' }
  | { type: 'CoverageTopUpCompleted' }
  // The proof that the round's tests prove its change (decided 2026-11-23). Settled: proven, or the
  // check cannot tell, or there is nothing to check; none of these blocks. Not proven: the tests the
  // round changed pass with its code undone.
  | { type: 'ProofSettled'; result: ProofResult }
  | { type: 'NotProven' }
  | { type: 'ProofFixCompleted' }
  // Approval, publish
  | { type: 'Approved'; by: string }
  | { type: 'Declined'; by: string }
  // Right before the first push (decided 2026-11-22): the base had moved, and the branch was rebased
  // on it with no conflict. `head` is the rebased branch; `remote` is where the job's branch stood
  // on the code host when the rebase was made, or null when it was not there, which the push's
  // lease holds it to.
  | { type: 'BaseRebased'; head: string; remote: string | null }
  // Right before the first push: a person had pushed commits to the branch published at a park, and
  // they were merged in. They are built and reviewed before the push.
  | { type: 'BranchTakenIn' }
  | { type: 'PullRequestOpened' }
  // Reported by the poller once the pull request exists
  // Every required check that is red, together: one fix session takes them all (decided 2026-10-04).
  | { type: 'ChecksFailed'; checks: string[] }
  // What the base branch's CI says about the tests the red checks failed (decided 2026-11-22), on
  // the base commit the job's branch contains. Red: the base failed every one of them, in the base's
  // CI jobs named in `blocking`, so the job waits. Not red: anything else, with the tests that do
  // fail on the base too, which the CI fix is told to leave alone.
  | { type: 'BaseRed'; checks: string[]; branch: string; commit: string; tests: string[]; blocking: RedBaseCheck[] }
  | { type: 'BaseNotRed'; checks: string[]; why: string; alsoOnBase: string[] }
  // Each base CI job that held the job back passed in a newer run of the base branch.
  | { type: 'BaseFixed' }
  | { type: 'NoRequiredChecks' }
  // Every person's review of one kind not acted on yet, by the code host's numbers for them, oldest
  // first, and the author of the newest (decided 2026-11-01).
  | { type: 'ChangesRequested'; reviewer: string; reviewIds: number[] }
  | { type: 'QuestionAsked'; reviewer: string; reviewIds: number[] }
  // After the fix, no person's change request stands: each approved since, or was dismissed.
  | { type: 'ReviewersApproved' }
  // The code host says the pull request no longer merges, or, before the first push and at the start
  // of a CI fix, the runtime's own update of the branch from the base stopped on a conflict.
  | { type: 'ConflictDetected' }
  // Every required check is green. Only reported while the job waits on CI.
  | { type: 'ChecksPassed' }
  // Commits were made since the last review round saw the branch: they are reviewed before approval.
  | { type: 'ReviewNeeded' }
  // The reviewer account approved the pull request, whose checks are green.
  | { type: 'ApprovedAndGreen' }
  | { type: 'CiFixCompleted' }
  | { type: 'ReviewAddressed' }
  | { type: 'QuestionAnswered' }
  | { type: 'ConflictResolved' }
  // Merge
  | { type: 'MergePreconditionsMet' }
  | { type: 'HumanMergeRequired'; reason: string }
  // The pull request came back unmerged from the code host, with nothing wrong with it: out of the
  // merge queue, or with its request to merge gone, while its checks are green and the label is on.
  | { type: 'MergeEvicted'; reason: string }
  | { type: 'AutoMergeLabelAdded' }
  | { type: 'AutoMergeLabelRemoved' }
  | { type: 'PullRequestMerged' }
  | { type: 'PullRequestClosed' }
  // Sessions
  // `restart`: the runtime itself stopped on purpose while the session ran; that uses no recovery.
  | { type: 'SessionInterrupted'; restart?: true }
  | { type: 'RateLimited'; resetAt: string }
  // Bound to every non-terminal state
  | { type: 'Fault'; reason: string }
  // The two parks only a person's answer can lift (decided 2026-11-21): the engineer declined a
  // finding a second time after the reviewer kept it open, or says a person's change request needs a
  // person. Told apart from a fault so a resume with nothing new since can be refused.
  | { type: 'PersonNeeded'; about: PersonNeededAbout; reason: string }
  // `spent` is what the job used since it was created or last resumed, and `budget` the levels it has.
  | { type: 'BudgetExceeded'; cap: BudgetCap; spent: BudgetSpent; budget: Record<BudgetCap, number> }
  | { type: 'CancelRequested'; by: string }
  | { type: 'ResumeRequested'; by: string };

export type EventType = JobEvent['type'];

export type EventOf<T extends EventType> = Extract<JobEvent, { type: T }>;

/** How a proof that blocks nothing ended: the tests failed on a check, or the check could not tell, or the round changed no test or no code. */
export type ProofResult = 'proven' | 'cannot-tell' | 'nothing-to-check';

/** A CI job of the base branch that failed the tests a job's checks failed: its workflow, its name, and its link. */
export interface RedBaseCheck {
  workflow: string;
  job: string;
  url: string;
}

/** Why a person must answer before a job goes on: `disagreement` between the engineer and a reviewer, or a `change-request` the engineer says needs a person. */
export type PersonNeededAbout = 'disagreement' | 'change-request';

/** The job-wide budget levels of DESIGN.md section 9, invariant 8. Measured outside the machine. */
export type BudgetCap = 'job_hours' | 'job_cost_usd' | 'job_tokens' | 'job_turns';

/** What a job has used of each level of its budget. */
export interface BudgetSpent {
  costUsd: number;
  tokens: number;
  turns: number;
  hours: number;
}
