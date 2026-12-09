import type { CheckLine } from '../../runtime/doctor/check.js';
import type { Executor, ProcessHandle } from '../../runtime/executor/executor.js';
import type { InteractiveRequest } from './interactive.js';
import type { TranscriptView } from './view.js';

export type { TranscriptStep, TranscriptView } from './view.js';

/**
 * What the runtime needs from a coding-agent CLI (DESIGN.md section 6). An adapter starts one
 * headless session, streams its transcript to disk, and turns what the tool printed into a result
 * the runtime can act on. No model output changes a job's state without passing through here.
 */
export interface HarnessAdapter {
  readonly id: string;
  /** What this tool can report and do. Turns and wall clock are mandatory for every harness. */
  capabilities(): HarnessCapabilities;
  /**
   * Whether a session could start right now: the program is there, and it is logged in, as seen
   * from the environment a session gets. Costs no session. `doctor` prints the lines, and the
   * pre-job check parks a job on the first that fails. The first line is about the program alone;
   * `doctor` shows it once, and the lines after it once per person.
   */
  check(context: { executor: Executor; env: Record<string, string>; cwd: string }): Promise<CheckLine[]>;
  /**
   * How one person's own login reaches a session (DESIGN.md section 13, setup decisions 4 and 7):
   * each person has a folder per tool, and a job's sessions run on the login in its person's folder.
   */
  login: HarnessLogin;
  /** Run one session to its end. Rejects only when the tool could not be started. */
  run(request: SessionRequest, signal?: AbortSignal): Promise<SessionResult>;
  /**
   * The result a finished transcript on disk would have produced live, for a session the runtime
   * did not see end. Null when the file is missing or holds no result.
   */
  reconstruct(transcriptPath: string): SessionResult | null;
  /**
   * A transcript as the dashboard shows it (decided 2026-11-21): its steps, and the context each
   * model call read when the tool reports it. `cwd` is the worktree the session ran in, so paths
   * inside it are shown short; null when it is not known.
   */
  view(transcript: string, cwd: string | null): TranscriptView;
  /**
   * Open the tool in the person's terminal for a conversation (DESIGN.md section 11), with the
   * script as its system prompt and the opener as the first message. Resolves with the exit code.
   */
  interactive(request: InteractiveRequest): Promise<number>;
}

export type { InteractiveRequest };

/**
 * One person's login to one agent tool, kept in a folder of its own. It gets there in one of two
 * ways: `token`, a subscription token the person makes on their own machine and the operator pastes
 * (Claude Code's `claude setup-token`), or `tool`, the tool's own login run on the server with the
 * folder as its home, whose link and code the person approves from their own machine.
 */
export type HarnessLogin = TokenLogin | ToolLogin;

interface LoginFolder {
  /** Whether the folder holds a login at all. Reads only the folder, costs nothing, and does not say whether the login still works. */
  present(folder: string): boolean;
  /** The variables that hand the login in the folder to a session, on top of `session_env`. */
  env(folder: string): Record<string, string>;
}

export interface TokenLogin extends LoginFolder {
  kind: 'token';
  /** What the person does to make the token, said to the operator who asks them for it. */
  how: string;
  /**
   * Days after its install when the daily login check says to renew the token (setup decision 13).
   * A token runs out on its own; Claude Code's a year after it was made.
   */
  renewAfterDays: number;
  /** Keep the token in the folder, readable by the runtime's account alone. */
  save(folder: string, token: string): void;
}

export interface ToolLogin extends LoginFolder {
  kind: 'tool';
  /** The tool's own login, run in the operator's terminal with `env(folder)` on top of `session_env`. */
  command: readonly [string, ...string[]];
}

export interface HarnessCapabilities {
  resume: boolean;
  /** Whether the caller chooses the session id, so it can be saved before the tool starts. */
  sessionId: boolean;
  systemPrompt: boolean;
  reportsCostUsd: boolean;
  reportsTokens: boolean;
}

export interface SessionRequest {
  /**
   * What the teampack and the agent file say about the role that runs this session. `effort` is
   * there only when the role sets one, and goes to the tool exactly as written (decided 2026-12-09).
   */
  role: { model: string; effort?: string; maxTurns: number; readOnly: boolean };
  /** The job's worktree. */
  cwd: string;
  prompt: string;
  /** The role prompt with whatever the runtime adds to it. */
  systemPrompt: string;
  /** For a new session, where the tool lets the caller choose. Ignored when resuming. */
  sessionId?: string;
  resumeSessionId?: string;
  /** Every line the tool prints is appended here as it arrives, so a killed session leaves a complete prefix. */
  transcriptPath: string;
  /**
   * Let the session search and fetch the web. Only the park triage is given it (decided 2026-11-21,
   * DESIGN.md section 14 item 4); every other session is denied the web.
   */
  web?: boolean;
  executor: Executor;
  /** The whole environment of the tool: what it needs to reach its model provider, and nothing of the code host. */
  env: Record<string, string>;
  /** Files no agent may read, such as the runtime's secrets file. Absolute paths. */
  secretPaths: string[];
  timeoutMs: number;
  /** A one-line note on what the agent is doing. Never transcript content. */
  onProgress?: (line: string) => void;
  /** Called once the tool's process runs, with what names it, so a later start can end what a crash left running. */
  onProcess?: (process: ProcessHandle) => void;
  /**
   * Called once, for a tool that assigns its own session id, as soon as its first event names it,
   * so the id is on record before the session does any work.
   */
  onSessionId?: (sessionId: string) => void;
}

export interface SessionResult {
  /** Empty when the tool ended before it reported one and the caller chose none. */
  sessionId: string;
  isError: boolean;
  errorKind?: 'max-turns' | 'rate-limit' | 'timeout' | 'other';
  /** When a rate limit lifts, in ISO 8601, when the tool said. */
  rateLimitResetAt?: string;
  /**
   * What the session has cost so far, earlier runs of the same session id included: a run that
   * resumes a session reports the whole session, not only its own part. Absent when the tool did
   * not report it.
   */
  costUsd?: number;
  /** The turns of this run alone. */
  turns: number;
  model?: string;
  resultText: string;
  /** Tokens of the session so far, counted like `costUsd`: earlier runs of the session id included. */
  usage?: { input: number; output: number; cacheRead: number; cacheWrite: number };
}
