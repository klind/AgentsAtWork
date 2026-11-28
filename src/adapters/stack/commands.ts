import type { GateResult, RepoContext, StackAdapter } from './stack.js';

/**
 * Run one of the repository's command lines in the job's worktree. It passes when it exits 0 within
 * the repository's own time limit.
 */
export async function runCommand(ctx: RepoContext, line: string): Promise<GateResult> {
  let log = '';
  const result = await ctx.executor.run({
    command: { shell: line },
    cwd: ctx.worktree,
    env: ctx.env,
    timeoutMs: ctx.repoConfig.commands.timeoutMin * 60_000,
    onOutput: (chunk) => {
      log += chunk;
    },
  });
  return { passed: result.ended === 'exited' && result.exitCode === 0, log, ended: result.ended, durationMs: result.durationMs };
}

/**
 * The three gates every stack runs the same way, since the repository writes the commands. An
 * adapter adds what is its own: how to recognize the stack and how to read its logs.
 */
export const commandGates: Pick<StackAdapter, 'build' | 'test' | 'migrate'> = {
  build: (ctx) => runCommand(ctx, ctx.repoConfig.commands.build),
  test: (ctx) => runCommand(ctx, ctx.repoConfig.commands.test),

  async migrate(ctx) {
    const migrations = ctx.repoConfig.migrations;
    if (!migrations) return { applicable: false };
    // The check exits 0 when no migration is missing. Anything else means one has to be added.
    const check = await runCommand(ctx, migrations.check);
    if (check.passed) return { applicable: false };
    return { applicable: true, result: await runCommand(ctx, migrations.add) };
  },
};
