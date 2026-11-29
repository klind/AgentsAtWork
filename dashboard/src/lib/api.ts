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
}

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
}

export interface JobDetail {
  job: Job;
  ledger: LedgerEntry[];
  sessions: Session[];
  rounds: ReviewRound[];
  findings: Finding[];
  pullRequest: PullRequest | null;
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
  sessions: number;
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
