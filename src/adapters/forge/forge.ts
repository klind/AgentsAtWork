import type { PushLease } from '../../runtime/git.js';

/**
 * What the runtime needs from a code host (DESIGN.md section 6): where the code, the pull requests,
 * and the checks live. Every write here goes through the runtime's dry-run gate and safety
 * invariants before the adapter is called; an adapter does what it is told.
 *
 * M1 needed opening and watching a pull request; M2 adds check logs, approval, closing, handing the
 * merge over, and reading and answering a person's reviews.
 */
export interface ForgeAdapter {
  readonly id: string;
  /**
   * The address to fetch a repository from and push it to. It may carry a credential, so it is
   * handed to git per command and never stored.
   */
  remoteUrl(repo: string): string;
  /**
   * Push the worktree's HEAD to the job's branch. Never a force push (safety invariant 4), but for
   * the first push of a branch rebased right before it, which replaces the branch on the code host
   * only while it is still where `lease` says.
   */
  push(worktree: string, repo: string, branch: string, lease?: PushLease): Promise<void>;
  /** Where a person sees a branch on the code host, for a message. */
  branchUrl(repo: string, branch: string): string;
  /** Open the job's pull request, or return the open one its branch already has. */
  openPullRequest(pr: NewPullRequest): Promise<PullRequestRef>;
  status(pr: PullRequestRef): Promise<PullRequestStatus>;
  /**
   * What is left of the account's rate limits, by name, for the count in the log. Optional: a code
   * host without one leaves it out, and the log says the figures were not read.
   */
  rateLimits?(): Promise<Record<string, { remaining: number; limit: number; reset: string }>>;
  /** Close a pull request without merging it, with a comment that says why. Its branch is kept. */
  closePullRequest(pr: PullRequestRef, comment: string): Promise<void>;
  /**
   * Approve a pull request at `commit`, the commit that was reviewed, with `body` as the review's
   * text. Called on the reviewer's adapter: the code host does not let a pull request's author
   * approve it.
   */
  approvePullRequest(pr: PullRequestRef, commit: string, body: string): Promise<void>;
  /** The names of the checks the base branch's rules require. Empty when the rules name none. */
  requiredChecks(repo: string, baseBranch: string): Promise<string[]>;

  /**
   * How the base branch takes a merge, read right before one is handed over (decided 2026-11-01):
   * through its merge queue when its rules ask for one, otherwise by the code host's auto-merge with
   * the first method the repository allows of squash, merge commit, and rebase. Fails when the
   * repository does not say which methods it allows.
   */
  mergeWay(repo: string, baseBranch: string): Promise<MergeWay>;
  /** The paths of the files the pull request changes. */
  changedFiles(pr: PullRequestRef): Promise<string[]>;
  /** Write a comment on the pull request. */
  comment(pr: PullRequestRef, body: string): Promise<void>;
  /** Ask the code host to merge the pull request once everything its rules require is met. */
  enableAutoMerge(pr: PullRequestRef, method: MergeMethod): Promise<void>;
  /** Put the pull request in its base branch's merge queue. One that is in it already is left there. */
  enqueue(pr: PullRequestRef): Promise<void>;
  /** Whether the pull request is in its base branch's merge queue. Fails when the code host does not say. */
  inMergeQueue(pr: PullRequestRef): Promise<boolean>;

  /**
   * Every review of the pull request, oldest first, each with its comments on lines of the code
   * (decided 2026-11-01). A comment on no line, such as one on a file that has changed since, is
   * left out, as the earlier pipeline leaves it out.
   */
  reviews(pr: PullRequestRef): Promise<Review[]>;
  /** Answer in the thread whose first comment is `commentId`. */
  replyToReviewComment(pr: PullRequestRef, commentId: number, body: string): Promise<void>;
  /**
   * Everything written on the pull request after `since`, oldest first: its comments, the text of
   * its reviews, and their comments on lines (decided 2026-11-21). Bots and every other account are
   * included; the caller leaves out whom it does not count as a person.
   */
  writtenSince(pr: PullRequestRef, since: Date): Promise<Written[]>;
  /** The pull request's title and description as they are now. */
  pullRequestText(pr: PullRequestRef): Promise<{ title: string; body: string }>;
  /** Change the pull request's title, its description, or both (decided 2026-11-22). What is left out stays. */
  editPullRequest(pr: PullRequestRef, edit: { title?: string; body?: string }): Promise<void>;

  /**
   * What a failed check printed, the failed steps only, for the CI fix. Null when the check has no
   * log this adapter can read, such as a status another service reports.
   */
  failedCheckLog(repo: string, check: Check): Promise<string | null>;

  /**
   * The runs of the repository's CI, for the checks after a merge (decided 2026-11-21, DESIGN.md
   * section 14 item 6). Optional: a code host without it has no checks after a merge.
   */
  ci?: CiReads;

  /**
   * What taking over a pull request someone else opened needs (DESIGN.md section 15, assumption
   * 123). Optional: a code host without it takes no pull request over.
   */
  takeOver?: TakeOverCalls;

  // What `doctor` asks (DESIGN.md section 13). All of it reads; none of it changes anything.

  /**
   * The account the coder's token belongs to: its login, and its number, which setup builds the
   * account's private commit address from. Fails when the token is not valid.
   */
  identity(): Promise<{ login: string; id: number }>;
  /** What the code host says about a repository, as the coder's token sees it. */
  repository(repo: string): Promise<RepositoryFacts>;
  /**
   * Read something of the repository that is not public, and fail when the code host refuses. A
   * fine-grained token that waits for its organization's approval still reads what anyone may read,
   * and `repository` shows the account's role, not the token's, so only a read like this finds it.
   */
  admitted(repo: string): Promise<void>;
  /** A file's text on a branch, or null when the branch has no such file. */
  fileOnBranch(repo: string, branch: string, path: string): Promise<string | null>;
  hasLabel(repo: string, label: string): Promise<boolean>;
}

/** What the checks after a merge read of a repository's CI. All of it reads. */
export interface CiReads {
  /** The commit a merged pull request became on the base branch, or null while the code host has none. */
  mergeCommit(pr: PullRequestRef): Promise<string | null>;
  /** When each of the pull request's commits was made, oldest first. */
  commitTimes(pr: PullRequestRef): Promise<string[]>;
  /** The CI runs that match, newest first, at most `limit`. */
  runs(repo: string, filter: CiRunFilter): Promise<CiRun[]>;
  /** The jobs of one attempt of a run, with their steps. */
  jobs(repo: string, runId: number, attempt: number): Promise<CiJob[]>;
  /** A job's whole log. */
  jobLog(repo: string, jobId: number): Promise<string>;
  /** Whether `commit` is `ancestor` or comes after it. */
  contains(repo: string, ancestor: string, commit: string): Promise<boolean>;
}

/** The calls the takeover of a labeled pull request makes. All of it reads, but for the labels. */
export interface TakeOverCalls {
  /** The repository's open pull requests that carry `label`, oldest first. */
  labeledPullRequests(repo: string, label: string): Promise<LabeledPullRequest[]>;
  /**
   * Who added `label` to the pull request the last time it was added, and the code host's id of
   * that event. Null when the code host shows no such event.
   */
  labelAddedBy(pr: PullRequestRef, label: string): Promise<{ login: string; event: string } | null>;
  /** The issues the pull request closes when it merges, with their text, as the code host links them. */
  closingIssues(pr: PullRequestRef): Promise<{ repo: string; number: number; title: string; body: string }[]>;
  /** Add and take off labels of the pull request. */
  editLabels(pr: PullRequestRef, add: readonly string[], remove: readonly string[]): Promise<void>;
  /** Make a label in the repository, or bring its color and description up to date. */
  createLabel(repo: string, label: { name: string; color: string; description: string }): Promise<void>;
}

export interface LabeledPullRequest {
  number: number;
  url: string;
  title: string;
  /** Its description. */
  body: string;
  /** The login of whoever opened it. */
  author: string;
  headBranch: string;
  baseBranch: string;
  headSha: string;
  /** Whether its branch is in another repository, a fork. */
  fromFork: boolean;
  draft: boolean;
}

export interface CiRunFilter {
  branch?: string;
  event?: 'push' | 'pull_request' | 'merge_group';
  headSha?: string;
  /** Only runs made at or after this time. */
  since?: string;
  limit: number;
}

export interface CiRun {
  id: number;
  workflow: string;
  event: string;
  headBranch: string;
  headSha: string;
  /** 1 for the first try, more for each re-run. */
  attempt: number;
  /** `completed` once it has ended. */
  status: string;
  /** `success`, `failure`, `cancelled`, `timed_out`, and the rest; null until it has ended. */
  conclusion: string | null;
  createdAt: string;
  url: string;
}

export interface CiJob {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  url: string;
  steps: CiStep[];
}

export interface CiStep {
  name: string;
  conclusion: string | null;
  startedAt: string | null;
  completedAt: string | null;
}

export interface RepositoryFacts {
  defaultBranch: string;
  /** Whether the coder's token may push. */
  canPush: boolean;
  /** Whether pull requests may be set to merge by themselves. Absent when the code host does not say. */
  autoMergeAllowed?: boolean;
}

export type MergeMethod = 'squash' | 'merge' | 'rebase';

export type MergeWay = { kind: 'queue' } | { kind: 'auto'; method: MergeMethod };

export interface NewPullRequest {
  repo: string;
  baseBranch: string;
  branch: string;
  title: string;
  body: string;
  labels: string[];
}

export interface PullRequestRef {
  repo: string;
  number: number;
  url: string;
}

export interface PullRequestStatus {
  state: 'OPEN' | 'CLOSED' | 'MERGED';
  /** The commit the checks below ran on. */
  headSha: string;
  labels: string[];
  checks: Check[];
  /** Whether the branch merges cleanly into its base, once the code host has worked it out. */
  mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN';
  autoMergeEnabled: boolean;
}

export interface Review {
  /** The code host's number for the review. A later review has a larger one. */
  id: number;
  /** The code host's own word: `CHANGES_REQUESTED`, `COMMENTED`, `APPROVED`, `DISMISSED`, and the like. */
  state: string;
  author: string;
  body: string;
  comments: ReviewComment[];
}

export interface ReviewComment {
  id: number;
  /** The first comment of the thread this one is in: its own id, unless it answers another. */
  thread: number;
  path: string;
  line: number;
  body: string;
}

/** One thing someone wrote on a pull request or an issue. */
export interface Written {
  author: string;
  /** Whether the code host says the account is a bot. */
  bot: boolean;
  /** When it was written, as the code host says, in ISO 8601. */
  at: string;
  /** Where, for a person reading it: "a comment", "a review", or "a comment on src/a.ts line 3". */
  where: string;
  body: string;
}

export interface Check {
  name: string;
  /** The code host's own word: `SUCCESS`, `FAILURE`, `PENDING`, and the like. */
  status: string;
  link?: string;
}

/** The code host refused, or its tool failed. A token is never in the message. */
export class ForgeError extends Error {}

/**
 * The code host takes no calls of this account until `until`: a rate limit (DESIGN.md section 6,
 * decided 2026-11-21). Nothing is wrong with the call itself. An effect that meets one is made again
 * at `until` without spending an attempt.
 */
export class RateLimited extends ForgeError {
  constructor(
    message: string,
    readonly until: Date,
  ) {
    super(message);
  }
}
