/**
 * The runtime's JSON API as the dashboard reads it (src/runtime/dashboard/server.ts). The shapes
 * are written out here rather than imported, so the dashboard builds on its own; they follow the
 * runtime's types of the same names.
 */

export interface Spend {
  costUsd: number;
  tokens: number;
  turns: number;
}

export interface Job {
  id: string;
  name: string;
  repo: string;
  state: string;
  flow: string;
  autoMerge: boolean;
  approvalRequired: boolean;
  reason: string | null;
  branch: string | null;
  issueNumber: number | null;
  person: string | null;
  /** The issue's title. Null for a job from before titles were kept. */
  title: string | null;
  createdAt: string;
  updatedAt: string;
  endedAt: string | null;
  spend: Spend;
  /** At the end of a dry run: waiting on CI for a pull request that was never opened. */
  dryRunEnded: boolean;
  /** The issue the job was taken from, on GitHub. Null for a job from the inbox. */
  issueUrl: string | null;
}

export interface ListedJob extends Job {
  undecidedFindings: number;
  /** The job's pull request, once one was opened for real. */
  pullRequest: { number: number; url: string; state: 'open' | 'merged' | 'closed' } | null;
}

export type BudgetCap = 'job_cost_usd' | 'job_hours' | 'job_tokens' | 'job_turns';

export interface RateLimitWait {
  account: string;
  limit: string;
  until: string;
}

export interface JobList {
  dryRun: boolean;
  waiting: RateLimitWait[];
  jobs: ListedJob[];
}

export interface LedgerEntry {
  seq: number;
  at: string;
  kind: 'JobReceived' | 'Transition' | 'EffectExecuted' | 'EffectFailed' | 'EffectDeferred';
  eventType: string | null;
  from: string | null;
  to: string | null;
  detail: Record<string, unknown>;
}

export interface Session {
  label: string;
  role: string;
  harness: string;
  sessionId: string;
  transcriptPath: string;
  startedAt: string;
  endedAt: string | null;
  isError: boolean | null;
  errorKind: string | null;
  costUsd: number | null;
  tokens: number | null;
  turns: number;
  model: string | null;
}

export type FollowUp = { decision: 'filing'; at: string } | { decision: 'filed'; at: string; issue: number; url: string } | { decision: 'dismissed'; at: string };

export interface Finding {
  id: string;
  role: string;
  round: number;
  file: string;
  line: number | null;
  severity: string;
  title: string;
  detail: string;
  requirement?: string;
  status: 'open' | 'resolved';
  answer: 'fixed' | 'declined' | null;
  answerReason: string | null;
  declines: number;
  reply: string | null;
  followUp: FollowUp | null;
}

export interface RoundFinding {
  id: string;
  file: string;
  line: number | null;
  severity: string;
  title: string;
  detail: string;
  requirement?: string;
}

export interface Requirement {
  id: string;
  text?: string;
  status: string;
  note?: string;
}

export type Earlier = { id: string; status: 'resolved' } | { id: string; status: 'still_open'; detail: string };

export interface ReviewRound {
  round: number;
  at: string;
  head: string;
  findings: Record<string, RoundFinding[]>;
  earlier: Record<string, Earlier[]>;
  plan: { id: string; text: string }[] | null;
  requirements: Record<string, Requirement[]> | null;
}

export interface PullRequest {
  number: number;
  url: string;
  state: 'open' | 'merged' | 'closed';
  /** The checks it must pass, fixed when it was opened. */
  requiredChecks: string[];
}

export interface JobDetail {
  job: Job;
  ledger: LedgerEntry[];
  sessions: Session[];
  rounds: ReviewRound[];
  findings: Finding[];
  pullRequest: PullRequest | null;
  /** The loops that can park the job. */
  loops: Loop[];
}

/** A loop of a job: how often it ran since the job's creation or latest resume, and how often it may. */
export interface Loop {
  name: string;
  used: number;
  /** Null when the runtime does not have the job's teampack loaded, as for one that has ended. */
  limit: number | null;
}

export interface DiffView {
  kept: boolean;
  why?: string;
  diff: string;
  truncated: boolean;
  untracked: string[];
}

export interface TranscriptStep {
  kind: 'message' | 'tool' | 'error';
  title: string;
  detail: string;
  failed: boolean;
}

export interface Transcript {
  ended: boolean;
  steps: TranscriptStep[];
  context: { calls: number[]; limit: number | null } | null;
}

export interface SpendWindow extends Spend {
  since: string;
  jobs: number;
  /** The interviews with a run in the window, which count in the spend too. */
  interviews: number;
  /**
   * The spec reviews with a run in the window of issues that did not become a job (refused, or not
   * decided yet), which count in the spend too. An accepted review is in its job's spend.
   */
  issueReviews: number;
  sessions: number;
}

/** An interview on the dashboard (DESIGN.md section 14, item 122), as the list and its page show it. */
export interface Interview {
  id: string;
  person: string;
  /** The person's GitHub login, or null when they are no longer on the people list. */
  github: string | null;
  repo: string;
  flow: 'greenfield' | 'brownfield';
  prdName: string;
  /** Which session the next or the last turn belongs to; `review` once the check has passed. */
  step: 'interview' | 'check' | 'review';
  status: 'working' | 'waiting' | 'failed' | 'filing' | 'filed';
  error: string | null;
  interviewSession: string | null;
  checkSession: string | null;
  autoMerge: boolean | null;
  approval: 'required' | 'not_required' | null;
  issueNumber: number | null;
  issueUrl: string | null;
  /** The runtime holding it has been gone too long: it cannot continue. */
  stranded: boolean;
  createdAt: string;
  updatedAt: string;
  filedAt: string | null;
  spend: Spend;
}

export interface InterviewList {
  dryRun: boolean;
  /** Why interviews are off, when the teampack has no interviewer role; null while they are on. */
  off: string | null;
  choices: { people: { email: string; github: string }[]; repos: string[] };
  interviews: Interview[];
}

export interface InterviewMessage {
  seq: number;
  at: string;
  author: 'person' | 'interviewer' | 'check' | 'runtime';
  text: string;
}

export interface InterviewDetail {
  /** Why interviews are off: the interview can be read, filed, or deleted, but not continued. */
  off: string | null;
  interview: Interview & { prd: string; trd: string | null };
  messages: InterviewMessage[];
}

/** The largest PRD the dashboard takes, in bytes, as the runtime checks it (decision (m)). */
export const MAX_PRD_BYTES = 256 * 1024;

export const interviewPath = (id: string): string => `/interviews/${encodeURIComponent(id)}`;

/**
 * A POST that answers with a body. Resolves to the body when the runtime took it, or to its words
 * when it refused, with each problem it named on a line of its own.
 */
export async function postJson<T>(path: string, body?: unknown): Promise<{ ok: true; body: T } | { ok: false; why: string }> {
  const response = await fetch(path, { method: 'POST', ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  let answer: Record<string, unknown> = {};
  try {
    answer = (await response.json()) as Record<string, unknown>;
  } catch {
    // An answer that is not JSON says only its status.
  }
  if (response.ok) return { ok: true, body: answer as T };
  const problems = Array.isArray(answer.problems) ? answer.problems.map(String) : [];
  const why = String(answer.why ?? answer.error ?? response.status);
  return { ok: false, why: problems.length > 0 ? `${why}:\n${problems.join('\n')}` : why };
}

export interface LoginFinding {
  email: string;
  tool: string;
  kind: string;
  found: string;
}

export interface PersonRow {
  email: string | null;
  github: string | null;
  listed: boolean;
  logins: LoginFinding[];
  today: SpendWindow;
  week: SpendWindow;
  month: SpendWindow;
}

export interface PeopleView {
  checkedAt: string | null;
  people: PersonRow[];
}

/** The runtime config file as it is on disk: where it is, and what it says. */
export interface SettingsView {
  file: string;
  settings: Record<string, unknown>;
}

/** A file of the teampack: its path in the folder, its size, and its text when not too large. */
export interface TeampackFile {
  path: string;
  bytes: number;
  text: string | null;
}

/** The teampack folder as it is on disk: where it is, its teampack.yaml, and every file in it. */
export interface TeampackView {
  dir: string;
  settings: Record<string, unknown>;
  files: TeampackFile[];
}

/** A GET of the runtime's API. A refusal throws with the runtime's own words. */
export async function getJson<T>(path: string): Promise<T> {
  const response = await fetch(path);
  const body = (await response.json()) as Record<string, unknown>;
  if (!response.ok) throw new Error(String(body.error ?? body.why ?? `answered ${response.status}`));
  return body as T;
}

/**
 * A POST of an action. Resolves to null when the runtime took it, or to its words when it refused
 * (a 409 says why), so the page can show them.
 */
export async function post(path: string, body?: unknown): Promise<string | null> {
  const response = await fetch(path, { method: 'POST', ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  if (response.ok) return null;
  try {
    const answer = (await response.json()) as Record<string, unknown>;
    return String(answer.why ?? answer.error ?? response.status);
  } catch {
    return String(response.status);
  }
}

export const jobPath = (id: string): string => `/jobs/${encodeURIComponent(id)}`;
