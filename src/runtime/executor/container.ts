import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hostExecutor } from './host.js';
import type { ExecRequest, ExecResult, Executor, ProcessHandle } from './executor.js';

/** The label every container the runtime starts carries, with the runtime root as its value. */
export const CONTAINER_LABEL = 'agentsatwork.root';

export interface ContainerOptions {
  /** The image from the repository's `container_image`. */
  image: string;
  /**
   * The folders the container sees, each at the same path as on the machine, so every path a
   * prompt, a setting, or a log names means the same inside: the job's worktree and its home.
   */
  mounts: readonly string[];
  /** The job's own home folder, one of `mounts`: `HOME` inside, where the agent tool keeps its sessions. */
  home: string;
  /** The runtime root, put on every container as a label so leftovers can be found after a crash. */
  runtimeRoot: string;
  /** What the container CLI itself runs with: the runtime's own PATH, HOME, and any DOCKER_ variables. */
  cliEnv: Record<string, string>;
  /** The container CLI. `docker`, or a program that takes the same arguments, such as `podman`. */
  program?: string;
}

/** Variables that describe the machine and mean nothing inside the image, which brings its own. */
const MACHINE_ONLY = new Set(['PATH', 'TMPDIR', 'SHELL']);

/**
 * Runs each process in a fresh container of the repository's image (DESIGN.md section 9,
 * Isolation): it sees only the job's worktree and the job's home, gets the environment the request
 * names through a file that is deleted afterwards, and runs as the runtime's user, so what it writes
 * belongs to that user. The container is removed when the process ends, and killed when the run
 * times out or is aborted, since killing the CLI alone leaves it running.
 */
export function containerExecutor(options: ContainerOptions): Executor {
  const program = options.program ?? 'docker';
  const cli = (args: string[], timeoutMs = 60_000) =>
    hostExecutor.run({ command: { argv: [program, ...args] }, cwd: options.home, env: options.cliEnv, timeoutMs });

  return {
    id: 'container',

    async run(request: ExecRequest, signal?: AbortSignal): Promise<ExecResult> {
      const name = `agentsatwork-${randomUUID().slice(0, 12)}`;
      // Values never go on the command line, where any user of the machine could read them.
      const folder = mkdtempSync(join(tmpdir(), 'agentsatwork-env-'));
      const envFile = join(folder, 'env');
      const env = Object.entries({ ...request.env, HOME: options.home }).filter(([key]) => !MACHINE_ONLY.has(key));
      writeFileSync(envFile, env.map(([key, value]) => `${key}=${value.replace(/\n/g, ' ')}`).join('\n') + '\n', { mode: 0o600 });
      try {
        const inner = 'shell' in request.command ? ['/bin/sh', '-c', request.command.shell] : [...request.command.argv];
        const args = runArgs({ ...options, name, envFile, cwd: request.cwd, interactive: request.stdin !== undefined, inner });
        const result = await hostExecutor.run({ ...request, command: { argv: [program, ...args] }, cwd: options.home, env: options.cliEnv }, signal);
        if (result.ended !== 'exited') await cli(['kill', name]).catch(() => undefined);
        return result;
      } finally {
        rmSync(folder, { recursive: true, force: true });
      }
    },

    endLeftover: (process: ProcessHandle) => hostExecutor.endLeftover(process),
  };
}

/** The arguments of `docker run` for one process. Exported for tests. */
export function runArgs(how: {
  image: string;
  mounts: readonly string[];
  runtimeRoot: string;
  name: string;
  envFile: string;
  cwd: string;
  interactive: boolean;
  inner: string[];
}): string[] {
  const user = typeof process.getuid === 'function' && typeof process.getgid === 'function' ? ['--user', `${process.getuid()}:${process.getgid()}`] : [];
  return [
    'run',
    '--rm',
    // A small init as process 1, so a signal reaches the process and its children are reaped.
    '--init',
    '--name',
    how.name,
    '--label',
    `${CONTAINER_LABEL}=${how.runtimeRoot}`,
    ...user,
    '--env-file',
    how.envFile,
    ...how.mounts.flatMap((folder) => ['--volume', `${folder}:${folder}`]),
    '--workdir',
    how.cwd,
    ...(how.interactive ? ['--interactive'] : []),
    how.image,
    ...how.inner,
  ];
}

/**
 * Kill every container this runtime root started that is still running: after a crash, a container
 * outlives the CLI the runtime killed. Called at start, when nothing of this runtime runs yet.
 * Answers how many it killed, or null when the CLI could not be asked.
 */
export async function endLeftoverContainers(runtimeRoot: string, cliEnv: Record<string, string>, program = 'docker'): Promise<number | null> {
  const run = (args: string[]) => hostExecutor.run({ command: { argv: [program, ...args] }, cwd: '/', env: cliEnv, timeoutMs: 60_000 });
  let listed: ExecResult;
  try {
    listed = await run(['ps', '--quiet', '--filter', `label=${CONTAINER_LABEL}=${runtimeRoot}`]);
  } catch {
    return null;
  }
  if (listed.exitCode !== 0) return null;
  const ids = listed.stdout.split('\n').map((id) => id.trim()).filter((id) => id !== '');
  if (ids.length > 0) await run(['kill', ...ids]).catch(() => undefined);
  return ids.length;
}
