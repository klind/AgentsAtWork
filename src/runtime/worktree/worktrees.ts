import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { GitError, git } from '../git.js';
import { REPO_CONFIG_FILE, RepoConfigNotFoundError, parseRepoConfig, type RepoConfig } from '../repo/repo-config.js';
import { titleSlug } from '../spec/spec.js';

/** What `PreparingWorktree` leaves behind for the rest of the job. */
export interface PreparedWorktree {
  /** `<runtime_root>/worktrees/<job name>`. */
  path: string;
  /** The job's own branch, created from the base branch. */
  branch: string;
  /** The branch `.agentsatwork.yml` was read from. */
  defaultBranch: string;
  /** What the repository says about itself, the base branch included. */
  repoConfig: RepoConfig;
  /** The file as it was read, so the job can keep the exact text it runs under. */
  repoConfigText: string;
}

export interface WorktreeOptions {
  runtimeRoot: string;
  /**
   * The address to fetch a repository from. It is handed to git on the command line for each fetch
   * and never written to git config, so it may carry a credential (DESIGN.md section 8).
   */
  remoteUrl: (repo: string) => string;
}

export class WorktreeError extends Error {}

/** A repository's local clone: `repos/<owner>/<name>` under the runtime root, spelled as the allow list spells it. */
export function clonePath(runtimeRoot: string, repo: string): string {
  const parts = repo.split('/');
  if (parts.length !== 2 || parts.some((part) => part.replace(/\./g, '') === '')) {
    throw new WorktreeError(`${repo} is not an owner/name that maps to a folder under repos/`);
  }
  return join(runtimeRoot, 'repos', parts[0]!, parts[1]!);
}

/**
 * A new job's branch: its name, then its title in a few words (decided 2026-10-17), so no two jobs
 * share a branch on the code host and a person can still tell what one is about.
 */
export function branchName(jobName: string, title: string): string {
  const slug = titleSlug(title);
  return slug === '' ? `agentsatwork/${jobName}` : `agentsatwork/${jobName}-${slug}`;
}

/**
 * The local clones and the per-job worktrees carved from them (DESIGN.md section 8). One clone per
 * repository under `repos/<owner>/<name>`, one worktree per job under `worktrees/<job name>`.
 */
export class Worktrees {
  /** Clone-level git operations on one repository queue behind each other; worktrees do not. */
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(private readonly options: WorktreeOptions) {}

  /**
   * Fetch the repository, read its `.agentsatwork.yml` from the default branch, and give the job a
   * worktree on its own branch off the base branch. Safe to run again: a worktree the job already
   * has is kept as it is, with whatever work is in it.
   */
  async prepare(job: { name: string; repo: string }, branch: string, options: { existing?: boolean } = {}): Promise<PreparedWorktree> {
    const clone = this.clonePath(job.repo);
    const path = join(this.options.runtimeRoot, 'worktrees', job.name);
    const url = this.options.remoteUrl(job.repo);

    return this.locked(clone, async () => {
      if (!existsSync(clone)) {
        mkdirSync(clone, { recursive: true });
        await git(clone, ['init', '--bare', '--quiet']);
        // Runtime state never lands in the target repository (safety invariant 6).
        writeFileSync(join(clone, 'info', 'exclude'), '.agent/\n');
      }
      await git(clone, ['fetch', '--prune', '--quiet', url, '+refs/heads/*:refs/remotes/origin/*'], url);

      const defaultBranch = await remoteDefaultBranch(clone, url, job.repo);
      const { repoConfig, repoConfigText } = await readRepoConfig(clone, job.repo, defaultBranch);
      const base = `refs/remotes/origin/${repoConfig.baseBranch}`;
      if (!(await refExists(clone, base))) {
        throw new WorktreeError(
          `${job.repo} has no branch named ${repoConfig.baseBranch}, the base_branch its ${REPO_CONFIG_FILE} states on ${defaultBranch}`,
        );
      }

      await git(clone, ['worktree', 'prune']);
      if (existsSync(path)) {
        const current = (await git(path, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
        if (current !== branch) {
          throw new WorktreeError(`${path} exists and is on ${current}, not on the job's branch ${branch}. Remove the folder, then resume the job.`);
        }
      } else if (await refExists(clone, `refs/heads/${branch}`)) {
        // A pull request taken over again after a cancel finds the earlier job's branch left in the
        // clone: when the code host's branch has moved on from it, the branch is brought up to that.
        const remote = `refs/remotes/origin/${branch}`;
        if (options.existing && (await refExists(clone, remote)) && (await isAncestor(clone, `refs/heads/${branch}`, remote))) {
          await git(clone, ['branch', '--quiet', '--force', branch, remote]);
        }
        // The folder is gone and the branch is not: the job's commits are kept.
        await git(clone, ['worktree', 'add', '--quiet', path, branch]);
      } else if (options.existing) {
        // A pull request taken over (assumption 123): the job works on the branch as the code host has it.
        const remote = `refs/remotes/origin/${branch}`;
        if (!(await refExists(clone, remote))) throw new WorktreeError(`${job.repo} has no branch named ${branch}, the branch of the pull request the job took over`);
        await git(clone, ['worktree', 'add', '--quiet', '--no-track', '-b', branch, path, remote]);
      } else {
        await git(clone, ['worktree', 'add', '--quiet', '--no-track', '-b', branch, path, base]);
      }
      mkdirSync(join(path, '.agent'), { recursive: true });

      return { path, branch, defaultBranch, repoConfig, repoConfigText };
    });
  }

  /**
   * A checkout of the repository's base branch at `path`, on no branch, for an interview about a
   * change to existing code (DESIGN.md section 14, item 122, decision (p)): the interviewer reads it,
   * and nothing in it is ever committed or pushed. The spec review at intake reads one the same way
   * (DESIGN.md section 14, item 12). Safe to run again: a checkout already there is kept. Answers the
   * name of the base branch.
   */
  async checkout(repo: string, path: string): Promise<string> {
    const clone = this.clonePath(repo);
    const url = this.options.remoteUrl(repo);
    return this.locked(clone, async () => {
      if (!existsSync(clone)) {
        mkdirSync(clone, { recursive: true });
        await git(clone, ['init', '--bare', '--quiet']);
        writeFileSync(join(clone, 'info', 'exclude'), '.agent/\n');
      }
      await git(clone, ['fetch', '--prune', '--quiet', url, '+refs/heads/*:refs/remotes/origin/*'], url);
      await git(clone, ['worktree', 'prune']);
      const defaultBranch = await remoteDefaultBranch(clone, url, repo);
      const { repoConfig } = await readRepoConfig(clone, repo, defaultBranch);
      if (!existsSync(path)) {
        const base = `refs/remotes/origin/${repoConfig.baseBranch}`;
        if (!(await refExists(clone, base))) {
          throw new WorktreeError(`${repo} has no branch named ${repoConfig.baseBranch}, the base_branch its ${REPO_CONFIG_FILE} states on ${defaultBranch}`);
        }
        await git(clone, ['worktree', 'add', '--quiet', '--detach', path, base]);
      }
      mkdirSync(join(path, '.agent'), { recursive: true });
      return repoConfig.baseBranch;
    });
  }

  /**
   * The repository's `.agentsatwork.yml` as its default branch has it now, read from the runtime's
   * clone after a fetch, as worktree preparation reads it: the one place it is read before a job
   * exists, by the scan for labeled pull requests (assumption 123 (p)).
   */
  async repoConfig(repo: string): Promise<RepoConfig> {
    const clone = this.clonePath(repo);
    const url = this.options.remoteUrl(repo);
    return this.locked(clone, async () => {
      if (!existsSync(clone)) {
        mkdirSync(clone, { recursive: true });
        await git(clone, ['init', '--bare', '--quiet']);
        writeFileSync(join(clone, 'info', 'exclude'), '.agent/\n');
      }
      await git(clone, ['fetch', '--prune', '--quiet', url, '+refs/heads/*:refs/remotes/origin/*'], url);
      const defaultBranch = await remoteDefaultBranch(clone, url, repo);
      return (await readRepoConfig(clone, repo, defaultBranch)).repoConfig;
    });
  }

  /** Remove an interview's checkout, whatever is in it. Safe to run again. */
  async removeCheckout(repo: string, path: string): Promise<void> {
    const clone = this.clonePath(repo);
    if (!existsSync(clone)) {
      rmSync(path, { recursive: true, force: true });
      return;
    }
    await this.locked(clone, async () => {
      if (existsSync(path)) await git(clone, ['worktree', 'remove', '--force', '--force', path]);
      await git(clone, ['worktree', 'prune']);
    });
  }

  /**
   * Bring the clone's picture of the repository's branches up to date, for a job that already has
   * its worktree. The worktree sees the same branches, so its base branch is then as the code host
   * has it now.
   */
  async fetch(repo: string): Promise<void> {
    const clone = this.clonePath(repo);
    const url = this.options.remoteUrl(repo);
    await this.locked(clone, () => git(clone, ['fetch', '--prune', '--quiet', url, '+refs/heads/*:refs/remotes/origin/*'], url));
  }

  /**
   * Remove an ended job's worktree, whatever is in it, and delete its local branch when asked
   * (DESIGN.md section 8). Safe to run again: a worktree or a branch that is gone already is fine.
   */
  async remove(job: { name: string; repo: string; branch: string | null }, options: { deleteBranch: boolean }): Promise<{ removedWorktree: boolean; deletedBranch?: string }> {
    const clone = this.clonePath(job.repo);
    const path = join(this.options.runtimeRoot, 'worktrees', job.name);
    if (!existsSync(clone)) {
      // No clone, so no branch either. A folder without its clone is not a worktree git knows.
      const removedWorktree = existsSync(path);
      rmSync(path, { recursive: true, force: true });
      return { removedWorktree };
    }
    return this.locked(clone, async () => {
      const removedWorktree = existsSync(path);
      // Twice forced: also a worktree with changes, a merge under way, or a lock.
      if (removedWorktree) await git(clone, ['worktree', 'remove', '--force', '--force', path]);
      await git(clone, ['worktree', 'prune']);
      const branch = job.branch;
      if (!options.deleteBranch || branch === null || !(await refExists(clone, `refs/heads/${branch}`))) return { removedWorktree };
      await git(clone, ['branch', '--quiet', '-D', branch]);
      return { removedWorktree, deletedBranch: branch };
    });
  }

  private clonePath(repo: string): string {
    return clonePath(this.options.runtimeRoot, repo);
  }

  private locked<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(key) ?? Promise.resolve();
    const next = previous.then(work, work);
    this.locks.set(
      key,
      next.catch(() => {}),
    );
    return next;
  }
}

async function refExists(clone: string, ref: string): Promise<boolean> {
  try {
    await git(clone, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
    return true;
  } catch (error) {
    if (error instanceof GitError) return false;
    throw error;
  }
}

async function isAncestor(clone: string, ancestor: string, commit: string): Promise<boolean> {
  try {
    await git(clone, ['merge-base', '--is-ancestor', ancestor, commit]);
    return true;
  } catch (error) {
    if (error instanceof GitError) return false;
    throw error;
  }
}

/** The branch the remote's HEAD points at, asked of the remote each time, since it can change. */
async function remoteDefaultBranch(clone: string, url: string, repo: string): Promise<string> {
  const output = await git(clone, ['ls-remote', '--symref', url, 'HEAD'], url);
  const match = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(output);
  if (!match) throw new WorktreeError(`${repo} does not say which branch is its default branch. An empty repository has none.`);
  return match[1]!;
}

async function readRepoConfig(clone: string, repo: string, defaultBranch: string): Promise<{ repoConfig: RepoConfig; repoConfigText: string }> {
  const ref = `refs/remotes/origin/${defaultBranch}`;
  const listed = await git(clone, ['ls-tree', '--name-only', ref, REPO_CONFIG_FILE]);
  if (listed.trim() === '') throw new RepoConfigNotFoundError(repo, defaultBranch);
  const repoConfigText = await git(clone, ['show', `${ref}:${REPO_CONFIG_FILE}`]);
  return { repoConfig: parseRepoConfig(repoConfigText, `${repo}@${defaultBranch}:${REPO_CONFIG_FILE}`), repoConfigText };
}
