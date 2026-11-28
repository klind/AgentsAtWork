import { existsSync } from 'node:fs';
import type { ExecResult, Executor } from '../executor/executor.js';
import { GitError, git } from '../git.js';

/** The base branch could not be merged, and trying again would not help. The message is the reason. */
export class MergeError extends Error {}

/** How far the merge of the base branch into a job's branch has come, told from the worktree alone. */
export type MergeProgress =
  | { at: 'not-started' }
  /** The merge is under way, and these files still hold a conflict. */
  | { at: 'conflicted'; files: string[] }
  /** The merge is under way with nothing left to resolve. Only its commit is missing. */
  | { at: 'staged' }
  | { at: 'merged' };

/**
 * What git needs to make a commit as the operator: the environment a session gets, so the commit
 * carries the author an agent's commit would (decided 2026-10-13). The pipeline sets no author of
 * its own.
 */
export interface AsOperator {
  worktree: string;
  executor: Executor;
  /** From `session_env` in the runtime config. */
  env: Record<string, string>;
}

const GIT_TIMEOUT_MS = 10 * 60_000;

/** `base` is the full name of the base branch as fetched, such as `refs/remotes/origin/main`. */
export async function mergeProgress(worktree: string, base: string): Promise<MergeProgress> {
  if (await succeeds(worktree, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'])) {
    const files = await unmergedFiles(worktree);
    return files.length > 0 ? { at: 'conflicted', files } : { at: 'staged' };
  }
  return (await succeeds(worktree, ['merge-base', '--is-ancestor', base, 'HEAD'])) ? { at: 'merged' } : { at: 'not-started' };
}

/**
 * Merge the base branch into the branch the worktree is on, once its pull request is open. Never a
 * fast forward, so the branch only ever gains commits (safety invariant 4). A merge git can do alone is
 * committed here, as the operator. One it cannot do is left under way, for a session to resolve.
 */
export async function mergeBase(operator: AsOperator, base: string, message: string): Promise<Extract<MergeProgress, { at: 'merged' | 'conflicted' }>> {
  await requireIdentity(operator);
  const result = await asOperator(operator, ['merge', '--no-ff', '-m', message, base]);
  const progress = await mergeProgress(operator.worktree, base);
  if (progress.at === 'merged' || progress.at === 'conflicted') return progress;
  throw new MergeError(`git could not merge ${base} and left no conflict to resolve: ${said(result)}`);
}

/** Commit a merge that is under way and has nothing left to resolve, as the operator. */
export async function commitMerge(operator: AsOperator): Promise<void> {
  await requireIdentity(operator);
  const result = await asOperator(operator, ['commit', '--no-edit', '--quiet']);
  if (result.exitCode !== 0) throw new MergeError(`git could not commit the merge: ${said(result)}`);
}

/**
 * Commit every change in the worktree that the ignore rules allow, as the operator, in one commit.
 * `.agent/`, where the runtime leaves its files, is ignored in every clone it makes. Nothing is
 * forced in. Answers the commit, or null when there was nothing to commit.
 */
export async function commitAll(operator: AsOperator, message: string): Promise<string | null> {
  if ((await git(operator.worktree, ['status', '--porcelain', '--untracked-files=all'])).trim() === '') return null;
  await requireIdentity(operator);
  const added = await asOperator(operator, ['add', '--all']);
  if (added.exitCode !== 0) throw new MergeError(`git could not stage the unfinished work: ${said(added)}`);
  const result = await asOperator(operator, ['commit', '--quiet', '--no-verify', '-m', message]);
  if (result.exitCode !== 0) throw new MergeError(`git could not commit the unfinished work: ${said(result)}`);
  return (await git(operator.worktree, ['rev-parse', 'HEAD'])).trim();
}

/** How far a rebase of the job's branch on the base has come, told from the worktree alone. */
export type RebaseProgress =
  | { at: 'none' }
  /** The rebase stopped at one of the job's commits, and these files hold a conflict. */
  | { at: 'conflicted'; files: string[] }
  /** The rebase stopped, and nothing is left to resolve: it only needs to go on. */
  | { at: 'staged' };

/** Whether a rebase is under way in the worktree. */
export async function rebaseUnderway(worktree: string): Promise<boolean> {
  for (const dir of ['rebase-merge', 'rebase-apply']) {
    const path = (await git(worktree, ['rev-parse', '--path-format=absolute', '--git-path', dir])).trim();
    if (existsSync(path)) return true;
  }
  return false;
}

export async function rebaseProgress(worktree: string): Promise<RebaseProgress> {
  if (!(await rebaseUnderway(worktree))) return { at: 'none' };
  const files = await unmergedFiles(worktree);
  return files.length > 0 ? { at: 'conflicted', files } : { at: 'staged' };
}

/**
 * Replay the job's commits on the base (decided 2026-11-22: right before the first push, while no
 * pull request exists). The commits are made again as the operator; their authors stay. Merge
 * commits on the branch, such as one that took in a person's commits, are flattened. One that stops
 * on a conflict is left under way, for a session to settle, or for the caller to abort.
 */
export async function rebaseOnto(operator: AsOperator, base: string): Promise<{ at: 'rebased' } | Extract<RebaseProgress, { at: 'conflicted' }>> {
  await requireIdentity(operator);
  return rebaseStep(operator, ['rebase', '--quiet', base], `rebase on ${base}`);
}

/** Go on with a rebase that stopped and has nothing left to resolve, as the operator. */
export async function continueRebase(operator: AsOperator): Promise<{ at: 'rebased' } | Extract<RebaseProgress, { at: 'conflicted' }>> {
  await requireIdentity(operator);
  return rebaseStep(operator, ['rebase', '--continue'], 'go on with the rebase');
}

/** Undo a rebase that stopped, so the branch is as it was before it started. */
export async function abortRebase(worktree: string): Promise<void> {
  await git(worktree, ['rebase', '--abort']);
}

async function rebaseStep(operator: AsOperator, args: readonly string[], what: string): Promise<{ at: 'rebased' } | Extract<RebaseProgress, { at: 'conflicted' }>> {
  // No editor: a commit message is kept as it is.
  const result = await asOperator(operator, ['-c', 'core.editor=true', ...args], { GIT_EDITOR: 'true' });
  const progress = await rebaseProgress(operator.worktree);
  if (progress.at === 'none' && result.exitCode === 0) return { at: 'rebased' };
  if (progress.at === 'conflicted') return progress;
  throw new MergeError(`git could not ${what}${progress.at === 'staged' ? ', and stopped with no conflict to resolve' : ''}: ${said(result)}`);
}

async function unmergedFiles(worktree: string): Promise<string[]> {
  const unmerged = await git(worktree, ['-c', 'core.quotePath=false', 'diff', '--name-only', '--diff-filter=U']);
  return unmerged.split('\n').filter((line) => line !== '');
}

/** Undo a merge that stopped on a conflict, so the worktree is as it was before it started. */
export async function abortMerge(worktree: string): Promise<void> {
  await git(worktree, ['merge', '--abort']);
}

/**
 * Bring `ref`'s commits into the branch the worktree is on: a fast forward when the branch has no
 * commit of its own, a merge commit as the operator when both have moved. Never a rebase or a
 * reset. A conflict undoes the merge and fails with the files that conflict.
 */
export async function takeIn(operator: AsOperator, ref: string, message: string): Promise<'fast-forward' | 'merge'> {
  if (await succeeds(operator.worktree, ['merge-base', '--is-ancestor', 'HEAD', ref])) {
    await git(operator.worktree, ['merge', '--ff-only', '--quiet', ref]);
    return 'fast-forward';
  }
  await requireIdentity(operator);
  const result = await asOperator(operator, ['merge', '--no-ff', '-m', message, ref]);
  if (result.exitCode === 0) return 'merge';
  const progress = await mergeProgress(operator.worktree, ref);
  const files = progress.at === 'conflicted' ? progress.files : [];
  if (await succeeds(operator.worktree, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'])) await abortMerge(operator.worktree);
  throw new MergeError(
    files.length > 0
      ? `the commits on ${ref.replace('refs/remotes/origin/', '')} conflict with the job's own in ${files.slice(0, 5).join(', ')}${files.length > 5 ? ` and ${files.length - 5} more` : ''}; nothing was changed`
      : `git could not merge ${ref}: ${said(result)}`,
  );
}

/**
 * Git makes up a name and an address from the machine when it is given none. Such a commit would
 * carry an author nobody chose, so it is refused here, before any merge starts.
 */
async function requireIdentity(operator: AsOperator): Promise<void> {
  const result = await asOperator(operator, ['var', 'GIT_COMMITTER_IDENT']);
  if (result.exitCode === 0) return;
  throw new MergeError(
    'git has no user.name and user.email in the environment a session gets (session_env), so the pipeline cannot commit a merge as the operator. ' +
      'Set both with "git config --global", then resume the job.',
  );
}

function asOperator(operator: AsOperator, args: readonly string[], env: Record<string, string> = {}): Promise<ExecResult> {
  return operator.executor.run({
    command: { argv: ['git', '-c', 'user.useConfigOnly=true', ...args] },
    cwd: operator.worktree,
    env: { ...operator.env, ...env, GIT_TERMINAL_PROMPT: '0' },
    timeoutMs: GIT_TIMEOUT_MS,
  });
}

function said(result: ExecResult): string {
  if (result.ended === 'timeout') return `timed out after ${GIT_TIMEOUT_MS / 60_000} minutes`;
  return (result.stderr.trim() || result.stdout.trim() || 'no output').split('\n').at(-1)!;
}

async function succeeds(worktree: string, args: readonly string[]): Promise<boolean> {
  try {
    await git(worktree, args);
    return true;
  } catch (error) {
    if (error instanceof GitError) return false;
    throw error;
  }
}
