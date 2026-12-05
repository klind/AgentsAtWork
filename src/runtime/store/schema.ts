import type { Generated } from 'kysely';
import type { Counters } from '../machine/policy.js';

/**
 * Column types are the ones SQLite and Postgres share: text, integer, and double precision for
 * money. Booleans are 0 or 1, timestamps are ISO 8601 text in UTC, structured detail is JSON text.
 */

export interface JobsTable extends Counters {
  id: string;
  /**
   * The job's name, made by the runtime from its id (decided 2026-10-17); a job from before then
   * keeps the spec id it was named by. Unique among all jobs. It names the job's folders.
   */
  name: string;
  /** A hash of the spec's text, unique among rows where `ended_at` is null. Null for a job with no spec file. */
  spec_hash: string | null;
  repo: string;
  flow: string;
  auto_merge: number;
  approval_required: number;
  state: string;
  resume_state: string | null;
  state_before_question: string | null;
  /** 1 once a person's change request was worked on, until no change request stands. */
  awaiting_reviewers: Generated<number>;
  reason: string | null;
  published: number;
  coverage_done: number;
  rebased: Generated<number>;
  branch: string | null;
  worktree_path: string | null;
  /** The commit the last review round saw. Null before any round completed. */
  reviewed_head: string | null;
  /** The commit the last pushed round ended at, carried over a clean merge of the base. Null before the first push. */
  proved_head: string | null;
  /** The number of the issue the job was taken from, in the job's repository. Null for a job from the inbox. */
  issue_number: number | null;
  /** The job's state the issue was last told about. Null until the first look after the job was made. */
  issue_synced: string | null;
  /** The email of the person whose agent logins run the job, in lower case. Null for a job from before people were kept. */
  person: string | null;
  /** The spec's title, shown on the dashboard. Null for a job from before titles were kept (migration 0025). */
  title: string | null;
  /** The teampack commit the job runs under, kept to its end. Null while the teampack is a plain folder. */
  teampack_commit: string | null;
  /** 1 for a job that took over a pull request someone else opened (assumption 123). */
  taken_over: Generated<number>;
  /** The number of the pull request a job took over, in the job's repository; unique among jobs that have not ended. */
  taken_over_pr: number | null;
  /** The code host's id of the event that added the label the job was taken over by. */
  label_event: string | null;
  /** 1 once a taken-over pull request's whole change was reviewed with nothing left to fix. */
  whole_reviewed: Generated<number>;
  /** 1 once a taken-over pull request's whole change was proved. */
  whole_proved: Generated<number>;
  /** The job's state its taken-over pull request was last told about. Null until the first look. */
  pr_synced: string | null;
  runner_id: string | null;
  lease_until: string | null;
  /** Optimistic concurrency: every transition bumps it and checks the value it read. */
  version: number;
  created_at: string;
  updated_at: string;
  /** Set when the job reaches a terminal state. */
  ended_at: string | null;
}

export interface JobEventsTable {
  seq: Generated<number>;
  job_id: string;
  at: string;
  /** `JobReceived`, `Transition`, `EffectExecuted`, `EffectFailed`, `EffectDeferred`. */
  kind: string;
  /** The machine event that caused this row, when there was one. */
  event_type: string | null;
  from_state: string | null;
  to_state: string | null;
  detail: string;
}

export interface EffectsTable {
  /** Idempotency key: job id, the job version that produced it, and its position in that transition. */
  id: string;
  job_id: string;
  kind: string;
  payload: string;
  /** `pending`, `done`, or `failed`. */
  status: string;
  attempts: number;
  last_error: string | null;
  next_attempt_at: string;
  created_at: string;
  executed_at: string | null;
}

/** One row per run of an agent session. A session that is resumed has one row per run, under the same session id. */
export interface SessionsTable {
  seq: Generated<number>;
  /** Where the run's transcript is written. No two runs share a file. */
  transcript_path: string;
  job_id: string;
  /** What the run was for: `plan`, `implement`, `review-<role>`, and so on. */
  label: string;
  role: string;
  harness: string;
  session_id: string;
  started_at: string;
  /** Null while the run is going, and for a run the runtime did not see end. */
  ended_at: string | null;
  is_error: number | null;
  error_kind: string | null;
  /** Of the session so far, as the tool reports it: earlier runs of the session id included. Null when not reported. */
  cost_usd: number | null;
  tokens: number | null;
  /** Of this run alone. */
  turns: number;
  model: string | null;
  /** The tool's process and when it started, which together name it. Null until it runs. */
  pid: number | null;
  process_started_at: string | null;
}

/** The job's pull request on the code host. A dry-run pull request, which exists nowhere, has no row. */
export interface PullRequestsTable {
  job_id: string;
  repo: string;
  number: number;
  url: string;
  base_branch: string;
  head_branch: string;
  /** `open`, `merged`, or `closed`, as last seen on the code host. */
  state: string;
  /** The names of the checks the pull request must pass, as a JSON list, fixed when it was opened. */
  required_checks: Generated<string>;
  /** The commit the pipeline's last push replaced on the code host. Null until a push replaces one. */
  replaced_head: string | null;
  /** The code host's number for the newest change request the job has acted on. Null until one. */
  handled_change_request: number | null;
  /** The same for questions. */
  handled_question: number | null;
  /**
   * The title, and the runtime's part of the description between its markers, as the runtime last
   * wrote them (decided 2026-11-22). Null for a pull request opened before the runtime kept them.
   */
  title_written: string | null;
  part_written: string | null;
  /** When the runtime stopped updating the description, and said so; null while it updates it. */
  description_stopped: string | null;
  opened_at: string;
  updated_at: string;
}

/** One row per finding of a review. A finding keeps its row, and its id, for as long as it stays open and after. */
export interface FindingsTable {
  seq: Generated<number>;
  job_id: string;
  /** Unique within the job: the role, the review round, and a number, as in `reviewer-2-1`. */
  id: string;
  role: string;
  /** The review round that raised it. */
  round: number;
  file: string;
  line: number | null;
  severity: string;
  title: string;
  detail: string;
  /** `open`, or `resolved` once its reviewer said so. */
  status: string;
  /** The engineer's latest answer, `fixed` or `declined`. Null for a finding it has not answered. */
  answer: string | null;
  /** Why the engineer declined it, the last time it did. */
  answer_reason: string | null;
  /** How many times the engineer has declined it. */
  declines: Generated<number>;
  /** What the reviewer said the last time it kept the finding open after the engineer's answer. */
  reply: string | null;
  /**
   * 1 for a requirement of a taken-over pull request's description or closed issue that it does not
   * meet (assumption 123 (g)): noted on the pull request, never sent to the engineer, never blocking.
   */
  advisory: Generated<number>;
  raised_at: string;
  updated_at: string;
  /**
   * What a person decided about a finding nobody fixed, once its job merged (decided 2026-11-21):
   * `filing` while its issue is being filed, `filed`, or `dismissed`. Null while nobody has decided.
   */
  follow_up: string | null;
  /** When it was decided, or when filing started. */
  follow_up_at: string | null;
  follow_up_issue: number | null;
  follow_up_url: string | null;
}

/** One row per issue a check after a merge filed (decided 2026-11-21). */
export interface FiledIssuesTable {
  seq: Generated<number>;
  repo: string;
  /** `flaky-tests` or `slow-tests`. */
  check_name: string;
  /** What the issue is about within the check: the test's name, or the CI job's. */
  scope: string;
  issue_number: number;
  /** The merged job whose check filed it. */
  job_id: string;
  filed_at: string;
}

/**
 * One row per sub-issue that was refused at intake (decided 2026-11-22): a sub-issue of an issue
 * assigned to the coder is taken whoever is assigned, so this is how intake knows not to take it
 * again until the coder is assigned to it. Gone once the sub-issue becomes a job.
 */
export interface RefusedIssuesTable {
  seq: Generated<number>;
  repo: string;
  issue_number: number;
  refused_at: string;
}

/**
 * What the runtime said on a labeled pull request it did not take over (assumption 123 (v)): one
 * row per pull request, label event, and kind of answer, written before the comment, so it is said
 * once, by one runtime.
 */
export interface TakeoverAnswersTable {
  seq: Generated<number>;
  repo: string;
  pr_number: number;
  label_event: string;
  /** `fork`, `person`, `logins`, `protected`, `draft`, or `base`. */
  about: string;
  answered_at: string;
}

/**
 * One row per CI job of a base branch that held jobs back, from the first job that waited on it until
 * it passed again (decided 2026-11-22), so a person is told once for the base.
 */
export interface RedBasesTable {
  seq: Generated<number>;
  repo: string;
  branch: string;
  workflow: string;
  job_name: string;
  /** The failed CI job's link, from the first job that waited. */
  url: string;
  /** The base commit whose run failed it, for the first job that waited. */
  commit_sha: string;
  /** JSON: the failed tests the jobs waited on. */
  tests: string;
  /** JSON: the names of the jobs that waited on it. */
  waiting: string;
  /** 1 while it is red, null once it passed, so one row per CI job is open at a time. */
  open: number | null;
  opened_at: string;
  passed_url: string | null;
  passed_at: string | null;
}

/**
 * The teampack's repository as the runtimes last found it (DESIGN.md section 14, item 11, decision
 * (h)). One row, id 1. `repo` is the repository the commits are of: a row of another one is
 * started over.
 */
export interface TeampackStateTable {
  id: number;
  repo: string;
  /** The last commit that loaded, which new jobs get, and when it was found. */
  good_commit: string | null;
  good_at: string | null;
  /** The newest commit that did not load, why, and when; null once a newer one loads. */
  failed_commit: string | null;
  failed_reason: string | null;
  failed_at: string | null;
}

/** One interview on the dashboard (DESIGN.md section 14, item 122). */
export interface InterviewsTable {
  id: string;
  /** The email of the person it is for, in lower case, picked from the people list (decision (b)). */
  person: string;
  repo: string;
  /** `greenfield` (something new, `interview.md`) or `brownfield` (a change, `plan.md`). */
  flow: string;
  /** The uploaded file's name, and its text as uploaded. */
  prd_name: string;
  prd: string;
  /** The session the next or the last turn belongs to: `interview`, `check`, or `review` once the check has passed. */
  step: string;
  /** `working` (a turn is due or running), `waiting` (for the person), `failed` (the last turn failed), `filing`, or `filed`. */
  status: string;
  /** What the next turn sends: the person's message; null for the opening message of a new session. */
  pending: string | null;
  /** Why the last turn failed, while `status` is `failed`. */
  error: string | null;
  /** The TRD as the interviewer last wrote it. Null until it has. */
  trd: string | null;
  interview_session: string | null;
  check_session: string | null;
  /** The choices made at the "File the issue" button. Null until filed. */
  auto_merge: number | null;
  approval: string | null;
  issue_number: number | null;
  issue_url: string | null;
  runner_id: string | null;
  lease_until: string | null;
  created_at: string;
  updated_at: string;
  filed_at: string | null;
}

/** One message of an interview's chat, oldest first. */
export interface InterviewMessagesTable {
  seq: Generated<number>;
  interview_id: string;
  at: string;
  /** `person`, `interviewer`, `check`, or `runtime`. */
  author: string;
  text: string;
}

/** One row per run of an interview's sessions, kept when the interview is deleted (decision (n)). */
export interface InterviewRunsTable {
  seq: Generated<number>;
  interview_id: string;
  /** The email of the person whose logins it ran on, in lower case. */
  person: string;
  /** `interview` or `check`. */
  label: string;
  harness: string;
  session_id: string;
  transcript_path: string;
  started_at: string;
  ended_at: string | null;
  is_error: number | null;
  error_kind: string | null;
  /** Of the session so far, as the tool reports it, like the `sessions` table. */
  cost_usd: number | null;
  tokens: number | null;
  turns: Generated<number>;
  model: string | null;
}

/**
 * The spec review of an issue before it becomes a job (DESIGN.md section 14, item 12): one row per
 * text of the issue reviewed, found again by its fingerprint, so the same text is never paid for twice.
 */
export interface SpecReviewsTable {
  id: string;
  repo: string;
  issue_number: number;
  /**
   * Of what the issue says: its title and text, and its parent's for a sub-issue. The text links to
   * each attachment, so a new upload is a new text. The list of sibling sub-issues is left out: a
   * sibling's job starting does not change what this issue asks for.
   */
  fingerprint: string;
  /** The email of the person whose logins it runs on, in lower case. */
  person: string;
  /** `running`, then `ok`, `refused` (the spec reviewer refused it), or `failed` (no answer). */
  status: string;
  /** The refusal's lines, as JSON, for `refused` and `failed`. */
  problems: string | null;
  /** When the refusal was written on the issue and the coder taken off it; null in dry run. */
  refusal_sent_at: string | null;
  /** The job the issue became, once accepted: its review runs were moved into the job's sessions then. */
  job_id: string | null;
  runner_id: string | null;
  lease_until: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * One row per run of a spec review's session: the review, and its one more ask when the answer could
 * not be read. A run of a review that became a job is moved into `sessions`; what is left here is
 * spent on issues that never became a job, counted on the People page.
 */
export interface SpecReviewRunsTable {
  seq: Generated<number>;
  review_id: string;
  person: string;
  /** `spec-review` or `spec-review-retry`. */
  label: string;
  harness: string;
  session_id: string;
  transcript_path: string;
  started_at: string;
  ended_at: string | null;
  is_error: number | null;
  error_kind: string | null;
  cost_usd: number | null;
  tokens: number | null;
  turns: Generated<number>;
  model: string | null;
}

export interface Database {
  spec_reviews: SpecReviewsTable;
  spec_review_runs: SpecReviewRunsTable;
  interviews: InterviewsTable;
  interview_messages: InterviewMessagesTable;
  interview_runs: InterviewRunsTable;
  teampack_state: TeampackStateTable;
  red_bases: RedBasesTable;
  filed_issues: FiledIssuesTable;
  refused_issues: RefusedIssuesTable;
  takeover_answers: TakeoverAnswersTable;
  findings: FindingsTable;
  pull_requests: PullRequestsTable;
  jobs: JobsTable;
  job_events: JobEventsTable;
  effects: EffectsTable;
  sessions: SessionsTable;
}
