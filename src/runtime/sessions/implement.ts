import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { renderPrompt } from '../teampack/prompts.js';
import { checkRequirements, PLAN_FILE } from './requirements.js';
import { runSession, type SessionRun, type SessionSetup } from './session.js';

export interface ImplementRequest extends SessionSetup {
  /** The job's name. */
  job: string;
  /** The spec's text, as the person wrote it. */
  spec: string;
  branch: string;
  /** How the engineer runs the tests, in the teampack's words, as the repository chose (decided 2026-11-22). */
  testRuns: string;
}

export interface ImplementOutcome {
  /** The passes that ran, in order, labelled `plan` and `implement`. The last one is where a failure happened, if one did. */
  passes: SessionRun[];
  /** Whether the work is done: every pass that had to run ended without an error. */
  completed: boolean;
  /** Why the job parks although no session failed: the plan's Requirements could not be read, twice. */
  fault?: string;
}

/**
 * Implementing a spec, in two passes of one session (decided 2026-10-03), as the earlier pipeline does:
 * the agent first writes `.agent/plan.md` and no code, then the same session is resumed to
 * implement the plan. The plan is on disk before any code is written, and the second pass keeps
 * what the first one read.
 *
 * Restartable from what is on disk (DESIGN.md section 5): when the plan file is already there, the
 * job was here before, and only the implement pass runs, in a fresh session.
 */
export async function runImplement(request: ImplementRequest, signal?: AbortSignal): Promise<ImplementOutcome> {
  const roleName = request.teampack.phases.implement;
  const values = { job: request.job, branch: request.branch, spec: request.spec, test_runs: request.testRuns };
  const passes: SessionRun[] = [];

  const run = async (pass: 'plan' | 'implement', resumeSessionId?: string): Promise<SessionRun> => {
    const ran = await runSession(
      request,
      { label: pass, roleName, prompt: renderPrompt(pass, request.teampack.prompts[pass], values), ...(resumeSessionId === undefined ? {} : { resumeSessionId }) },
      signal,
    );
    passes.push(ran);
    return ran;
  };

  let planned: SessionRun | undefined;
  if (!existsSync(join(request.worktree, PLAN_FILE))) {
    planned = await run('plan');
    if (planned.result.isError) return { passes, completed: false };
    // The reviewer ticks off the plan's numbered Requirements, so they are checked before any code
    // is written (decided 2026-11-21).
    const checked = await checkRequirements(request.worktree, async (prompt) => {
      const retry = await runSession(request, { label: 'plan-requirements', roleName, prompt, resumeSessionId: planned!.result.sessionId }, signal);
      passes.push(retry);
      if (!retry.result.isError) planned = retry;
      return retry;
    });
    if (!checked.ok) return { passes, completed: false, ...(checked.fault === undefined ? {} : { fault: checked.fault }) };
  }
  // The harness reports the id the session really has; that is the one to resume.
  const implemented = await run('implement', planned?.result.sessionId || undefined);
  return { passes, completed: !implemented.result.isError };
}
