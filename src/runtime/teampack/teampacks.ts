import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { ConfigError } from '../config/reader.js';
import { git, GitError } from '../git.js';
import type { Logger } from '../log.js';
import type { Job, JobStore } from '../store/job-store.js';
import { TeampackNotFoundError, loadTeampack, type Teampack } from './teampack.js';

/**
 * Where a job's teampack comes from (DESIGN.md section 14, item 11, decisions (d), (h), and (i)).
 * One source serves every reader, so the plain folder and the repository take the same path.
 */
export interface TeampackSource {
  /**
   * The teampack of a job that runs under `commit`, or, for null, the one a job without a commit
   * runs under: the plain folder, or the last good commit. Synchronous, since the state machine reads
   * a job's caps inside a database transaction; every commit a job may name is loaded beforehand by
   * `prepare` and by `TeampackRepository.open`.
   */
  of(commit: string | null): Teampack;
  /**
   * The same teampack when it is loaded here, and null when it is not: an ended job's, or that of a
   * job another runtime holds. For showing a job on the dashboard, which loads nothing.
   */
  loadedOf(commit: string | null): Teampack | null;
  /**
   * Before a job's step runs: a job with no commit, under a teampack repository, takes the last good
   * commit, after the repository is brought up to date, and keeps it from then on. Answers the job
   * as it now is. A plain folder changes nothing.
   */
  prepare(job: Job): Promise<Job>;
}

/** The teampack of a plain folder, read once at start: every job runs under it. */
export function fixedTeampack(teampack: Teampack): TeampackSource {
  return { of: () => teampack, loadedOf: () => teampack, prepare: async (job) => job };
}

/** The teampack's repository cannot be used as configured. The message says what to change. */
export class TeampackRepositoryError extends Error {}

export interface TeampackRepositoryOptions {
  /** `teampack_repo`, as `owner/name`. */
  repo: string;
  /** The `teampack` folder: the runtime's own clone of the repository. */
  dir: string;
  /** The runtime root; each commit a job runs under is checked out under `teampacks/` in it. */
  runtimeRoot: string;
  /** The address git fetches from, with the coder's token in it. Never written to disk. */
  remoteUrl: string;
  store: JobStore;
  logger: Logger;
}

/** The address of a GitHub repository with no credential, as the clone's `origin` keeps it. */
export const plainRemote = (repo: string): string => `https://github.com/${repo}.git`;

/**
 * A teampack in a repository of its own (DESIGN.md section 14, item 11). The runtime owns a clone of
 * it in the `teampack` folder (decision (g)), brings it up to date before each new job, and checks
 * each commit a job runs under out under `<runtime_root>/teampacks/<commit>/` (decision (d)). The
 * last commit that loaded, and the newest that did not with its reason, are kept in the database
 * (decision (h)), so a restart starts from the last good commit and every runtime agrees on it. A
 * commit that does not load is never taken: the last good one stays.
 */
export class TeampackRepository implements TeampackSource {
  private readonly loaded = new Map<string, Teampack>();
  private good: string;
  /** One bringing up to date at a time; jobs that start together share it. */
  private refreshing: Promise<void> | undefined;

  private constructor(
    private readonly options: TeampackRepositoryOptions,
    good: string,
  ) {
    this.good = good;
  }

  /**
   * Make or check the clone, bring it up to date, and load the last good commit and every commit an
   * unfinished job runs under. Throws `TeampackRepositoryError` when the folder is not a clone of the
   * repository, or when no commit of it has ever loaded.
   */
  static async open(options: TeampackRepositoryOptions): Promise<TeampackRepository> {
    await ensureClone(options.dir, options.repo, options.remoteUrl);
    const known = await options.store.teampackState(options.repo);
    const source = new TeampackRepository(options, known?.goodCommit ?? '');
    try {
      await source.refresh();
    } catch (error) {
      // The code host not answering at start is no reason to stop, while a good commit is known.
      if (!(error instanceof GitError) || source.good === '') throw error;
      options.logger.error('the teampack repository could not be brought up to date; the last good commit is used', { repo: options.repo, error: error.message });
    }
    if (source.good === '') {
      const state = await options.store.teampackState(options.repo);
      throw new TeampackRepositoryError(
        `no commit of ${options.repo} has loaded as a teampack${state?.failedReason ? `: ${state.failedReason}` : ''}. Correct the teampack in its repository, then start again.`,
      );
    }
    await source.ensure(source.good);
    for (const commit of await options.store.unfinishedTeampackCommits()) await source.ensure(commit);
    return source;
  }

  of(commit: string | null): Teampack {
    const wanted = commit ?? this.good;
    const teampack = this.loaded.get(wanted);
    if (teampack === undefined) throw new Error(`teampack commit ${wanted} of ${this.options.repo} is not loaded; it is loaded before any job runs under it`);
    return teampack;
  }

  loadedOf(commit: string | null): Teampack | null {
    return this.loaded.get(commit ?? this.good) ?? null;
  }

  async prepare(job: Job): Promise<Job> {
    if (job.teampackCommit !== null) {
      await this.ensure(job.teampackCommit);
      return job;
    }
    try {
      await this.refresh();
    } catch (error) {
      if (!(error instanceof GitError)) throw error;
      this.options.logger.error('the teampack repository could not be brought up to date; the job takes the last good commit', { repo: this.options.repo, job: job.name, error: error.message });
    }
    // Another runtime on the database may have found a newer good commit.
    const state = await this.options.store.teampackState(this.options.repo);
    const commit = state?.goodCommit ?? this.good;
    await this.ensure(commit);
    const kept = await this.options.store.keepTeampackCommit(job.id, commit);
    if (kept !== commit) await this.ensure(kept);
    return { ...job, teampackCommit: kept };
  }

  /** The last good commit, as this runtime last found it. */
  get goodCommit(): string {
    return this.good;
  }

  /**
   * Fetch the default branch's newest commit and try it: a commit that loads becomes the last good
   * one, in the database and in the clone's own working tree; one that does not is kept as the
   * newest failure, with its reason, and the last good one stays.
   */
  refresh(): Promise<void> {
    this.refreshing ??= this.bringUpToDate().finally(() => {
      this.refreshing = undefined;
    });
    return this.refreshing;
  }

  private async bringUpToDate(): Promise<void> {
    const { dir, repo, remoteUrl, store, logger } = this.options;
    const newest = await newestCommit(dir, remoteUrl);
    const state = await store.teampackState(repo);
    if (state?.goodCommit === newest.commit) {
      this.good = newest.commit;
      return;
    }
    if (state?.failedCommit === newest.commit) return;
    if (!(await hasCommit(dir, newest.commit))) {
      await git(dir, ['fetch', '--quiet', remoteUrl, `+refs/heads/${newest.branch}:refs/remotes/origin/${newest.branch}`], remoteUrl);
    }
    try {
      this.loaded.set(newest.commit, await this.checkOut(newest.commit));
    } catch (error) {
      if (!(error instanceof ConfigError) && !(error instanceof TeampackNotFoundError)) throw error;
      await store.teampackFailed(repo, newest.commit, error.message);
      logger.error('the newest teampack commit does not load; new jobs keep the last good one', { repo, commit: newest.commit, good: this.good || null, error: error.message });
      return;
    }
    await store.teampackLoaded(repo, newest.commit);
    await git(dir, ['checkout', '--quiet', '--detach', newest.commit]);
    if (this.good !== newest.commit) logger.info('teampack commit taken for new jobs', { repo, commit: newest.commit, before: this.good || null });
    this.good = newest.commit;
  }

  /** Load the commit, checking it out first when this runtime has no checkout of it yet. */
  async ensure(commit: string): Promise<void> {
    if (this.loaded.has(commit)) return;
    const { dir, remoteUrl } = this.options;
    // A job taken over from another runtime may run under a commit this clone has not fetched.
    if (!(await hasCommit(dir, commit))) await git(dir, ['fetch', '--quiet', remoteUrl, '+refs/heads/*:refs/remotes/origin/*'], remoteUrl);
    if (!(await hasCommit(dir, commit))) throw new TeampackRepositoryError(`teampack commit ${commit} is not in ${this.options.repo}; a job runs under it, so it cannot go on`);
    this.loaded.set(commit, await this.checkOut(commit));
  }

  private checkoutDir(commit: string): string {
    return join(this.options.runtimeRoot, 'teampacks', commit);
  }

  private async checkOut(commit: string): Promise<Teampack> {
    const at = this.checkoutDir(commit);
    if (!existsSync(join(at, '.git'))) {
      await rm(at, { recursive: true, force: true });
      await mkdir(join(this.options.runtimeRoot, 'teampacks'), { recursive: true });
      await git(this.options.dir, ['worktree', 'prune']);
      await git(this.options.dir, ['worktree', 'add', '--quiet', '--detach', at, commit]);
    }
    return loadTeampack(at, { learning: true });
  }

  /**
   * Remove every checkout no unfinished job runs under and that is not the last good commit
   * (decision (d)). Checkouts are this machine's own: each runtime removes its own.
   */
  async cleanUp(): Promise<string[]> {
    const root = join(this.options.runtimeRoot, 'teampacks');
    if (!existsSync(root)) return [];
    const keep = new Set([this.good, ...(await this.options.store.unfinishedTeampackCommits())]);
    const removed: string[] = [];
    for (const commit of readdirSync(root)) {
      if (keep.has(commit)) continue;
      await git(this.options.dir, ['worktree', 'remove', '--force', this.checkoutDir(commit)]).catch(() => undefined);
      await rm(this.checkoutDir(commit), { recursive: true, force: true });
      this.loaded.delete(commit);
      removed.push(commit);
    }
    if (removed.length > 0) await git(this.options.dir, ['worktree', 'prune']);
    return removed;
  }
}

/**
 * The runtime owns the clone in the `teampack` folder (decision (g)): a missing folder is cloned,
 * with the token in the address only for that call; a folder that is something else stops the start
 * with the fix, since a hand-made folder there would be lost or would block every update.
 */
export async function ensureClone(dir: string, repo: string, remoteUrl: string): Promise<void> {
  if (!existsSync(dir)) {
    await git('/', ['clone', '--quiet', remoteUrl, dir], remoteUrl);
    // The token is never left on disk: origin keeps the address without it.
    await git(dir, ['remote', 'set-url', 'origin', plainRemote(repo)]);
    return;
  }
  const problem = await cloneProblem(dir, repo);
  if (problem !== null) throw new TeampackRepositoryError(problem);
}

/** Why `dir` is not the runtime's clone of `repo`, or null when it is. Reads only; doctor asks it too. */
export async function cloneProblem(dir: string, repo: string): Promise<string | null> {
  const fix = `teampack_repo names ${repo}, so the runtime keeps its own clone of it in ${dir}. Move the folder away (for example to ${dir}.old), and start again: the runtime clones the repository there. Push anything of it you want to keep to ${repo} first.`;
  let top: string;
  try {
    top = (await git(dir, ['rev-parse', '--show-toplevel'])).trim();
  } catch (error) {
    if (!(error instanceof GitError)) throw error;
    return `${dir} is not a clone of ${repo}. ${fix}`;
  }
  if (realpathSync(top) !== realpathSync(dir)) return `${dir} is inside another git repository, not a clone of ${repo}. ${fix}`;
  let origin: string;
  try {
    origin = (await git(dir, ['remote', 'get-url', 'origin'])).trim();
  } catch (error) {
    if (!(error instanceof GitError)) throw error;
    return `${dir} is a git repository with no origin, not a clone of ${repo}. ${fix}`;
  }
  if (!sameRepository(origin, repo)) return `${dir} is a clone of ${origin}, not of ${repo}. ${fix}`;
  return null;
}

/** Whether a remote address is GitHub's `repo`, with or without `.git`, ignoring case and any credential. */
function sameRepository(address: string, repo: string): boolean {
  const match = /github\.com[/:]([^/]+\/[^/]+?)(\.git)?\/?$/i.exec(address);
  return match !== null && match[1]!.toLowerCase() === repo.toLowerCase();
}

/** The default branch of the repository at `remoteUrl` and its newest commit, asked of the code host. */
async function newestCommit(dir: string, remoteUrl: string): Promise<{ branch: string; commit: string }> {
  const output = await git(dir, ['ls-remote', '--symref', remoteUrl, 'HEAD'], remoteUrl);
  const branch = /^ref: refs\/heads\/(\S+)\s+HEAD$/m.exec(output)?.[1];
  const commit = /^([0-9a-f]{40,64})\s+HEAD$/m.exec(output)?.[1];
  if (branch === undefined || commit === undefined) throw new GitError(['ls-remote', '--symref', '<remote>', 'HEAD'], dir, 'the repository has no default branch yet');
  return { branch, commit };
}

async function hasCommit(dir: string, commit: string): Promise<boolean> {
  try {
    await git(dir, ['cat-file', '-e', `${commit}^{commit}`]);
    return true;
  } catch (error) {
    if (error instanceof GitError) return false;
    throw error;
  }
}
