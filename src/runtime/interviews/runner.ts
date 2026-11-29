import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { HarnessAdapter, SessionResult } from '../../adapters/harness/harness.js';
import { script } from '../../conversations/conversations.js';
import type { Executor } from '../executor/executor.js';
import type { Logger } from '../log.js';
import { personsSessionEnv } from '../people/people.js';
import { figuresOf } from '../sessions/spend.js';
import type { Interview, InterviewStore } from '../store/interview-store.js';
import { INTERVIEWER_ROLE, type Teampack } from '../teampack/teampack.js';
import { INTERVIEWS_OFF, RUNTIME_ASKS, checkDone, dashboardNote, issueOf, opening, scriptOf, type InterviewPaths } from './text.js';

/**
 * Runs the turns of the dashboard's interviews (DESIGN.md section 14, item 122). A turn is one run of
 * an agent session on the teampack's `interviewer` role, on the logins of the person the interview
 * is for (decision (b)): the interview's opening, or an answer to the person's message. The page
 * never waits on a turn; it stores the message, and the runtime holding the interview runs the turn
 * on its next pass (decision (e)).
 */
export interface InterviewRunnerDeps {
  store: InterviewStore;
  runtimeRoot: string;
  /** The teampack new work runs under. */
  teampack: () => Teampack;
  harnesses: Readonly<Record<string, HarnessAdapter>>;
  executor: Executor;
  sessionEnv: Record<string, string>;
  peopleDir: string;
  secretPaths: string[];
  /** A checkout of the repository's base branch, for an interview about a change (decision (p)). */
  checkout: (repo: string, path: string) => Promise<void>;
  removeCheckout: (repo: string, path: string) => Promise<void>;
  logger: Logger;
}

export interface InterviewRunner {
  /** Start the turns that are due and not running yet, and come back without waiting for them. */
  dispatch(): Promise<void>;
  /** Remove the folders of interviews that were deleted or filed. */
  cleanUp(): Promise<void>;
  /** End every running turn: the runtime stops. */
  abortAll(): void;
  idle(): Promise<void>;
}

/** An interview's own folder, under the runtime root. */
export function interviewDir(runtimeRoot: string, id: string): string {
  return join(runtimeRoot, 'interviews', id);
}

/** Where a session of the interview works, and its PRD and TRD within. */
export function pathsOf(runtimeRoot: string, interview: Pick<Interview, 'id' | 'flow'>): InterviewPaths {
  const dir = interviewDir(runtimeRoot, interview.id);
  const workdir = join(dir, interview.flow === 'brownfield' ? 'checkout' : 'work');
  return { workdir, prd: join(workdir, '.agent', 'prd.md'), trd: join(workdir, '.agent', 'trd.md') };
}

export function createInterviewRunner(deps: InterviewRunnerDeps): InterviewRunner {
  const { store, logger } = deps;
  const running = new Map<string, { controller: AbortController; done: Promise<void> }>();

  const turn = async (interview: Interview, signal: AbortSignal): Promise<void> => {
    const paths = pathsOf(deps.runtimeRoot, interview);
    // A change is read from a checkout of the base branch; something new needs only a folder.
    if (interview.flow === 'brownfield') await deps.checkout(interview.repo, paths.workdir);
    mkdirSync(join(paths.workdir, '.agent'), { recursive: true });
    if (!existsSync(paths.prd)) writeFileSync(paths.prd, interview.prd);

    const step: 'interview' | 'check' = interview.step === 'check' ? 'check' : 'interview';
    const sessionField = step === 'check' ? 'checkSession' : 'interviewSession';
    const existing = interview[sessionField];
    const teampack = deps.teampack();
    const role = teampack.roles[INTERVIEWER_ROLE];
    if (!role) throw new Error(INTERVIEWS_OFF);
    const harness = deps.harnesses[role.harness];
    if (!harness) throw new Error(`the ${INTERVIEWER_ROLE} role names the agent tool ${role.harness}, which this runtime does not have`);
    if (existing !== null && !harness.capabilities().resume) throw new Error(`${harness.id} cannot continue a session, so an interview cannot run on it`);

    // A fresh session opens with the script's first message; a session cut off before it saw the
    // person's message, or before it answered, is continued with what it was to send.
    const prompt = interview.pending ?? (existing === null ? opening(interview, step, paths) : 'Your last turn was cut off. Carry on from where you were.');
    const sessionId = existing ?? (harness.capabilities().sessionId ? randomUUID() : undefined);
    const logs = join(interviewDir(deps.runtimeRoot, interview.id), 'logs');
    mkdirSync(logs, { recursive: true });
    const transcriptPath = join(logs, `${step}-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`);
    await store.startRun({ interviewId: interview.id, person: interview.person, label: step, harness: harness.id, sessionId: sessionId ?? '', transcriptPath });
    // On record before the tool runs, so a turn cut off by a stop continues the same session.
    if (existing === null && sessionId !== undefined) await store.update(interview.id, 'working', { [sessionField]: sessionId });

    let result: SessionResult;
    try {
      result = await harness.run(
        {
          role,
          cwd: paths.workdir,
          prompt,
          systemPrompt: `${role.prompt}\n\n${script(scriptOf(interview, step))}\n\n${dashboardNote(step)}`,
          ...(existing === null ? (sessionId === undefined ? {} : { sessionId }) : { resumeSessionId: existing }),
          transcriptPath,
          executor: deps.executor,
          env: personsSessionEnv(deps.sessionEnv, deps.peopleDir, interview.person, harness),
          secretPaths: deps.secretPaths,
          timeoutMs: role.timeoutMin * 60_000,
          onSessionId: (id) => {
            if (existing === null) void store.update(interview.id, 'working', { [sessionField]: id });
          },
        },
        signal,
      );
    } catch (error) {
      const said = error instanceof Error ? error.message : String(error);
      await store.endRun(transcriptPath, { sessionId: sessionId ?? '', isError: true, errorKind: 'other', turns: 0 });
      throw new Error(said);
    }
    const figures = figuresOf(result);
    await store.endRun(transcriptPath, {
      sessionId: result.sessionId,
      isError: result.isError,
      ...(result.errorKind ? { errorKind: result.errorKind } : {}),
      ...(figures.costUsd !== undefined ? { costUsd: figures.costUsd } : {}),
      ...(figures.tokens !== undefined ? { tokens: figures.tokens } : {}),
      turns: figures.turns,
      ...(result.model ? { model: result.model } : {}),
    });
    // A stop cut the run off: the turn is due again at the next start, and continues the session.
    if (signal.aborted) return;
    if (existing === null && result.sessionId !== '') await store.update(interview.id, 'working', { [sessionField]: result.sessionId });
    if (result.isError) {
      await store.update(interview.id, 'working', { status: 'failed', error: failure(result) });
      return;
    }

    const after = readIfThere(paths.trd);
    if (step === 'interview') {
      await store.say(interview.id, 'interviewer', result.resultText.trim() || '(no message)');
      // A TRD written or changed goes to a fresh check (decision (q)). It is weighed against the TRD
      // on record, not the file at the turn's start, so one written by a turn that failed or was cut
      // off is checked too. Otherwise the person answers, and a checked TRD stays ready to file.
      if (after !== null && after.trim() !== '' && after !== interview.trd) {
        await store.update(interview.id, 'working', { trd: after, step: 'check', checkSession: null, pending: null });
      } else {
        await store.update(interview.id, 'working', { status: 'waiting', step: interview.step === 'review' ? 'review' : 'interview', pending: null });
      }
      return;
    }

    const { done, text } = checkDone(result.resultText);
    await store.say(interview.id, 'check', text.trim() || '(no message)');
    const trd = after ?? interview.trd;
    if (!done) {
      await store.update(interview.id, 'working', { status: 'waiting', pending: null, ...(after !== null ? { trd: after } : {}) });
      return;
    }
    // The check has passed. A TRD the runtime could not file goes back to the check once, with why.
    const filable = trd === null ? { problems: ['the TRD file is missing'] } : issueOf(trd, interview, { autoMerge: false, approval: 'not_required' }, 'nobody');
    if ('problems' in filable) {
      const why = `${RUNTIME_ASKS} the TRD cannot be filed as it is: ${filable.problems.join('; ')}. Fix the file, then finish the check again.`;
      if (interview.pending?.startsWith(RUNTIME_ASKS)) {
        await store.update(interview.id, 'working', { status: 'failed', error: `The TRD still cannot be filed: ${filable.problems.join('; ')}`, ...(trd !== null ? { trd } : {}) });
        return;
      }
      await store.say(interview.id, 'runtime', why);
      await store.update(interview.id, 'working', { pending: why, ...(trd !== null ? { trd } : {}) });
      return;
    }
    await store.update(interview.id, 'working', { status: 'waiting', step: 'review', pending: null, ...(trd !== null ? { trd } : {}) });
  };

  const start = (interview: Interview): void => {
    const controller = new AbortController();
    const done = turn(interview, controller.signal)
      .catch(async (error: unknown) => {
        const said = error instanceof Error ? error.message : String(error);
        logger.error('an interview turn failed', { interviewId: interview.id, error: said });
        await store.update(interview.id, 'working', { status: 'failed', error: said }).catch(() => undefined);
      })
      .finally(() => running.delete(interview.id));
    running.set(interview.id, { controller, done });
  };

  return {
    async dispatch() {
      await store.claim();
      // With interviews off (decision (aa)), no turn starts; the interviews wait, held, until the role is back.
      const due = deps.teampack().roles[INTERVIEWER_ROLE] === undefined ? [] : await store.due();
      // A turn whose interview was deleted meanwhile, on this dashboard or another runtime's, is
      // stopped, so it spends no more.
      const ids = new Set(due.map((interview) => interview.id));
      for (const [id, { controller }] of running) if (!ids.has(id)) controller.abort();
      for (const interview of due) if (!running.has(interview.id)) start(interview);
    },
    async cleanUp() {
      const root = join(deps.runtimeRoot, 'interviews');
      if (!existsSync(root)) return;
      const known = new Map((await store.list()).map((interview) => [interview.id, interview]));
      for (const id of readdirSync(root)) {
        const interview = known.get(id);
        if (interview !== undefined && interview.status !== 'filed') continue;
        if (running.has(id)) continue;
        const dir = interviewDir(deps.runtimeRoot, id);
        const checkout = join(dir, 'checkout');
        try {
          if (existsSync(checkout) && interview !== undefined) await deps.removeCheckout(interview.repo, checkout);
        } catch (error) {
          logger.error("an interview's checkout could not be removed through git", { interviewId: id, error: String(error) });
        }
        // A deleted interview's repository is not known any more; its checkout goes with the folder,
        // and git forgets it at the next prune of the clone.
        rmSync(dir, { recursive: true, force: true });
      }
    },
    abortAll() {
      for (const { controller } of running.values()) controller.abort();
    },
    async idle() {
      await Promise.all([...running.values()].map((one) => one.done));
    },
  };
}

function readIfThere(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** Why a turn failed, in words for the page. */
function failure(result: SessionResult): string {
  switch (result.errorKind) {
    case 'max-turns':
      return 'The interviewer used up the turns one message may take (max_turns of the interviewer role).';
    case 'timeout':
      return 'The interviewer took longer than one message may take (timeout_min of the interviewer role).';
    case 'rate-limit':
      return `The agent tool's rate limit was reached${result.rateLimitResetAt ? `; it lifts at ${result.rateLimitResetAt}` : ''}.`;
    default:
      return result.resultText.trim() || 'The agent tool stopped with an error.';
  }
}
