import type { Executor } from './executor/executor.js';

/**
 * The name and email git puts on the commits the agents make: the runtime account's own git config,
 * read with the environment a session gets (session_env), since sessions run git themselves. With
 * `user.useConfigOnly` git makes up no name from the machine, so a missing one is found here and not
 * at the push, after every session has run.
 */
export async function gitIdentity(executor: Executor, env: Record<string, string>): Promise<string | null> {
  const found = await executor.run({
    command: { argv: ['git', '-c', 'user.useConfigOnly=true', 'var', 'GIT_COMMITTER_IDENT'] },
    cwd: '/',
    env: { ...env, GIT_TERMINAL_PROMPT: '0' },
    timeoutMs: 30_000,
  });
  if (found.exitCode !== 0) return null;
  // "name <email> 1764340000 +0000": the time is of this call, not part of the identity.
  return found.stdout.trim().replace(/ \d+ [+-]\d{4}$/, '');
}

/** GitHub's private address of an account, which links a commit to it without a real address. */
export function noreplyAddress(login: string, id: number): string {
  return `${id}+${login}@users.noreply.github.com`;
}

/** The lines that set the identity, for a remedy. */
export function identityLines(name: string, email: string): string {
  return `git config --global user.name "${name}" && git config --global user.email "${email}"`;
}
