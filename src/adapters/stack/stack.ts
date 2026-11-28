import type { ExecResult, Executor } from '../../runtime/executor/executor.js';
import type { RepoConfig } from '../../runtime/repo/repo-config.js';
import type { FailedTest } from './failed-tests.js';

/**
 * What the runtime needs from a technology stack (DESIGN.md section 6). The commands themselves are
 * written by the repository in `.agentsatwork.yml`; an adapter runs them and knows how to read what
 * they print.
 */
export interface StackAdapter {
  readonly id: string;
  /** Whether the folder looks like a project of this stack. `doctor` uses it to check the repo config's `stack`. */
  detect(repoRoot: string): Promise<boolean>;
  build(ctx: RepoContext): Promise<GateResult>;
  test(ctx: RepoContext): Promise<GateResult>;
  /**
   * Called after every passing build before the pull request exists, so it must be cheap. Answers
   * `applicable: false` when the repository has no migration step or its check finds nothing to add.
   */
  migrate(ctx: RepoContext): Promise<{ applicable: boolean; result?: GateResult }>;
  /** A build, test, or CI log cut down to what fits in a prompt. */
  trimLog(raw: string): string;
  /**
   * The tests a CI job's log says failed, read from the console output of the stack's common test
   * runners (decided 2026-11-21). Empty when no runner it knows named a failed test.
   */
  failedTests(log: string): FailedTest[];
}

/** One job's worktree and everything needed to run a command in it. */
export interface RepoContext {
  worktree: string;
  repoConfig: RepoConfig;
  executor: Executor;
  /** The whole environment of the command, built from `command_env` in the runtime config. */
  env: Record<string, string>;
}

export interface GateResult {
  passed: boolean;
  /** Everything the command printed, both streams, in the order it arrived. */
  log: string;
  ended: ExecResult['ended'];
  durationMs: number;
}
