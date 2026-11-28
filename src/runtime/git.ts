import { hostExecutor } from './executor/host.js';

/** A git command the runtime ran for itself failed. A secret handed to `git` is never in the message. */
export class GitError extends Error {
  constructor(args: readonly string[], cwd: string, stderr: string) {
    super(`git ${args.join(' ')} failed in ${cwd}: ${stderr.trim() || 'no output'}`);
  }
}

const GIT_TIMEOUT_MS = 10 * 60_000;
const HIDDEN = '<remote>';

/**
 * Run git for the runtime itself, on the host. The user's and the system's git config are left out,
 * so the same command does the same thing on every machine. `secret` is an address that carries a
 * credential: it is replaced in whatever the error reports.
 */
export async function git(cwd: string, args: readonly string[], secret?: string): Promise<string> {
  const result = await hostExecutor.run({
    command: { argv: ['git', ...args] },
    cwd,
    env: { PATH: process.env.PATH ?? '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' },
    timeoutMs: GIT_TIMEOUT_MS,
  });
  if (result.exitCode !== 0) {
    const hide = (text: string) => (secret ? text.replaceAll(secret, HIDDEN) : text);
    const stderr = result.ended === 'timeout' ? `timed out after ${GIT_TIMEOUT_MS / 60_000} minutes` : result.stderr;
    throw new GitError(args.map(hide), cwd, hide(stderr));
  }
  return result.stdout;
}

/**
 * Where a rebased branch may replace what is on the code host (decided 2026-11-22): only while the
 * branch there is still at `expected`, or, when `expected` is null, while it does not exist.
 */
export interface PushLease {
  expected: string | null;
}

/**
 * Push the worktree's HEAD to `branch` at `url`. Never a force push: a branch that moved on the
 * other side is refused by git, and that refusal is the error (safety invariant 4). With a lease,
 * the push may replace the branch, but only one still where the lease says, so nothing anyone else
 * pushed is overwritten.
 */
export async function pushHead(worktree: string, url: string, branch: string, lease?: PushLease): Promise<void> {
  const force = lease === undefined ? [] : [`--force-with-lease=refs/heads/${branch}:${lease.expected ?? ''}`];
  await git(worktree, ['push', '--quiet', ...force, url, `HEAD:refs/heads/${branch}`], url);
}
