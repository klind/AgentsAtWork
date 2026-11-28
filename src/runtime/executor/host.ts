import { execFile, spawn } from 'node:child_process';
import { ExecStartError, type ExecRequest, type ExecResult, type Executor, type ProcessHandle } from './executor.js';

/** The shell a repository's commands run through. One fixed path, present on macOS and Linux. */
const SHELL = '/bin/sh';

/** The program that tells when a process started. The same path on macOS and Linux. */
const PS = '/bin/ps';

/**
 * Runs the process directly on the machine, as the runtime's user. It protects nothing by itself:
 * in host mode the harness's own permission settings are the protection (DESIGN.md section 9).
 */
export const hostExecutor: Executor = {
  id: 'host',

  run(request: ExecRequest, signal?: AbortSignal): Promise<ExecResult> {
    const [program, ...args] = 'shell' in request.command ? [SHELL, '-c', request.command.shell] : request.command.argv;
    const started = Date.now();

    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        resolve({ exitCode: null, ended: 'aborted', stdout: '', stderr: '', durationMs: 0 });
        return;
      }

      // Its own process group, so a timeout or an abort ends everything it started, not just it.
      const child = spawn(program, args, {
        cwd: request.cwd,
        env: request.env,
        detached: true,
        stdio: [request.stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      });
      if (child.stdin) {
        // A process that exits without reading its input closes the pipe; that is its result to report, not ours.
        child.stdin.on('error', () => {});
        child.stdin.end(request.stdin);
      }

      if (request.onStarted && child.pid !== undefined) {
        const pid = child.pid;
        void startTime(pid).then((startedAt) => {
          if (startedAt !== null) request.onStarted!({ pid, startedAt });
        });
      }

      let ended: ExecResult['ended'] = 'exited';
      const output = { stdout: '', stderr: '' };
      const kill = (why: 'timeout' | 'aborted') => {
        if (ended !== 'exited' || child.pid === undefined) return;
        ended = why;
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          // The group is already gone.
        }
      };
      const timer = setTimeout(() => kill('timeout'), request.timeoutMs);
      const onAbort = () => kill('aborted');
      signal?.addEventListener('abort', onAbort, { once: true });

      for (const stream of ['stdout', 'stderr'] as const) {
        child[stream]!.setEncoding('utf8');
        child[stream]!.on('data', (chunk: string) => {
          output[stream] += chunk;
          request.onOutput?.(chunk, stream);
        });
      }

      const finish = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      };
      child.on('error', (error) => {
        finish();
        reject(new ExecStartError(program, request.cwd, error));
      });
      child.on('close', (exitCode) => {
        finish();
        resolve({ exitCode, ended, ...output, durationMs: Date.now() - started });
      });
    });
  },

  async endLeftover({ pid, startedAt }: ProcessHandle): Promise<boolean> {
    // The same number with another start time is another process, which is none of ours.
    if ((await startTime(pid)) !== startedAt) return false;
    try {
      // Every process is started as the leader of its own group, so this ends what it started too.
      process.kill(-pid, 'SIGKILL');
      return true;
    } catch {
      return false;
    }
  },
};

/** When a process started, as `ps` words it, or null when there is no such process. */
function startTime(pid: number): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(PS, ['-o', 'lstart=', '-p', String(pid)], { env: { LC_ALL: 'C' } }, (error, stdout) => {
      const said = stdout.trim();
      resolve(error || said === '' ? null : said);
    });
  });
}
