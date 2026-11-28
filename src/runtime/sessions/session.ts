import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { HarnessAdapter, SessionResult } from '../../adapters/harness/harness.js';
import type { Executor, ProcessHandle } from '../executor/executor.js';
import type { Teampack } from '../teampack/teampack.js';
import { leaveAttachments, leaveSkills, leaveStandards } from './context.js';

/** What every session of one job shares: where it runs, as whom, and what it may see. */
export interface SessionSetup {
  worktree: string;
  teampack: Teampack;
  /** The harness adapter of a role, by the role's name in the teampack. */
  harnessFor: (roleName: string) => HarnessAdapter;
  executor: Executor;
  /**
   * The whole environment of a session on this tool: `session_env`, with the login of the job's
   * person to the tool (DESIGN.md section 13, setup decision 4). Throws when there is none.
   */
  envFor: (harness: HarnessAdapter) => Record<string, string>;
  secretPaths: string[];
  /** `<runtime_root>/jobs/<spec id>/logs`. */
  logsDir: string;
  /** The folder of the files attached to the job's issue, when it has any: `<runtime_root>/jobs/<spec id>/attachments`. */
  attachmentsDir?: string;
  /**
   * Called before a session starts, with the id the runtime chose, so the id is saved before the
   * tool runs and the session can be found again after a crash.
   */
  onSession?: (session: { label: string; roleName: string; sessionId: string; transcriptPath: string }) => Promise<void>;
  /** Called when a session has ended, however it ended, with what it came to. */
  onEnded?: (run: SessionRun) => Promise<void>;
  onProgress?: (line: string) => void;
  /** Called once a run's process is going, with the run's transcript path and what names the process. */
  onProcess?: (transcriptPath: string, process: ProcessHandle) => void;
  /** Called when a tool that assigns its own session id names it, with the run's transcript path. */
  onSessionId?: (transcriptPath: string, sessionId: string) => void;
  now?: () => Date;
  /**
   * Put before the prompt of every fresh session, not of one that continues another: what people
   * wrote and pushed since the job last parked, for the work right after a resume (decided 2026-11-21).
   */
  preamble?: string;
}

export interface SessionRun {
  label: string;
  transcriptPath: string;
  result: SessionResult;
}

/**
 * Run one session as a role of the teampack. `label` names it in the transcript file and the ledger.
 * With `resumeSessionId` the session continues an earlier one instead of starting fresh.
 */
export async function runSession(
  setup: SessionSetup,
  session: { label: string; roleName: string; prompt: string; resumeSessionId?: string; web?: boolean },
  signal?: AbortSignal,
): Promise<SessionRun> {
  const role = setup.teampack.roles[session.roleName]!;
  const sessionId = session.resumeSessionId ?? randomUUID();
  const stamp = (setup.now ?? (() => new Date()))().toISOString().replace(/[:.]/g, '-');
  const transcriptPath = join(setup.logsDir, `${session.label}-${stamp}.jsonl`);
  await setup.onSession?.({ label: session.label, roleName: session.roleName, sessionId, transcriptPath });

  let result: SessionResult;
  try {
    // The teampack's standards and this role's skills are left in the worktree before every run, so a
    // session always reads the teampack the runtime started with and never another role's skills.
    leaveStandards(setup.worktree, setup.teampack);
    leaveAttachments(setup.worktree, setup.attachmentsDir);
    const skills = leaveSkills(setup.worktree, setup.teampack, session.roleName);
    const harness = setup.harnessFor(session.roleName);
    const env = setup.envFor(harness);
    result = await harness.run(
      {
        role,
        cwd: setup.worktree,
        prompt: setup.preamble === undefined || session.resumeSessionId !== undefined ? session.prompt : `${setup.preamble}\n\n---\n\n${session.prompt}`,
        systemPrompt: skills === '' ? role.prompt : `${role.prompt}\n\n${skills}`,
        ...(session.resumeSessionId === undefined ? { sessionId } : { resumeSessionId: session.resumeSessionId }),
        transcriptPath,
        ...(session.web === true ? { web: true } : {}),
        executor: setup.executor,
        env,
        secretPaths: setup.secretPaths,
        timeoutMs: role.timeoutMin * 60_000,
        ...(setup.onProgress ? { onProgress: setup.onProgress } : {}),
        ...(setup.onProcess ? { onProcess: (process: ProcessHandle) => setup.onProcess!(transcriptPath, process) } : {}),
        ...(setup.onSessionId ? { onSessionId: (id: string) => setup.onSessionId!(transcriptPath, id) } : {}),
      },
      signal,
    );
  } catch (error) {
    // The tool could not be started. The run is closed on the record all the same, so only a run
    // the runtime died under is ever left open, which is how an interrupted session is known.
    const said = error instanceof Error ? error.message : String(error);
    await setup.onEnded?.({ label: session.label, transcriptPath, result: { sessionId, isError: true, errorKind: 'other', turns: 0, resultText: said } });
    throw error;
  }
  const run = { label: session.label, transcriptPath, result };
  await setup.onEnded?.(run);
  return run;
}
