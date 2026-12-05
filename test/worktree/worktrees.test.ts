import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { ConfigError } from '../../src/runtime/config/reader.js';
import { RepoConfigNotFoundError } from '../../src/runtime/repo/repo-config.js';
import { WorktreeError, Worktrees, branchName } from '../../src/runtime/worktree/worktrees.js';

const REPO_CONFIG = `stack: node
base_branch: develop
approval: required
commands: { build: npm run build, test: npm test, test_files: "npx vitest run {files}", timeout_min: 30, whole_suite_in_session: true }
test_paths: ["**/*.test.ts"]
migrations: { enabled: false }
coverage: { enabled: false }
protected_paths: []
human_merge_paths: []
required_checks: { source: ruleset }
auto_merge_label: llm-auto-merge
isolation: host
`;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd, encoding: 'utf8' }).trim();
}

function commit(cwd: string, file: string, content: string): void {
  writeFileSync(join(cwd, file), content);
  git(cwd, 'add', '--all');
  git(cwd, 'commit', '--quiet', '-m', `write ${file}`);
}

let root: string;
let remote: string;
let worktrees: Worktrees;

/** A stand-in for the code host: a local repository whose default branch is main, with a develop branch. */
beforeEach(() => {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'agentsatwork-worktrees-')));
  root = join(temp, 'runtime');
  remote = join(temp, 'remote');
  mkdirSync(remote);
  git(remote, 'init', '--quiet', '-b', 'main');
  commit(remote, '.agentsatwork.yml', REPO_CONFIG);
  git(remote, 'checkout', '--quiet', '-b', 'develop');
  commit(remote, 'app.ts', 'export const answer = 42;\n');
  git(remote, 'checkout', '--quiet', 'main');
  worktrees = new Worktrees({ runtimeRoot: root, remoteUrl: () => remote });
});

const JOB = { name: 'S-1', repo: 'acme/api' };

/** Prepare a job's worktree on the branch its name gives. */
const prepare = (job: { name: string; repo: string }) => worktrees.prepare(job, `agentsatwork/${job.name}`);

describe('preparing a worktree', () => {
  it('gives the job a worktree on its own branch off the base branch', async () => {
    const prepared = await prepare(JOB);

    expect(prepared.path).toBe(join(root, 'worktrees', 'S-1'));
    expect(prepared.branch).toBe('agentsatwork/S-1');
    expect(git(prepared.path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('agentsatwork/S-1');
    expect(git(prepared.path, 'rev-parse', 'HEAD')).toBe(git(remote, 'rev-parse', 'develop'));
    expect(readFileSync(join(prepared.path, 'app.ts'), 'utf8')).toContain('answer');
  });

  it('reads the repo config from the default branch, which names the base branch', async () => {
    const prepared = await prepare(JOB);
    expect(prepared.defaultBranch).toBe('main');
    expect(prepared.repoConfig.baseBranch).toBe('develop');
    expect(prepared.repoConfig.approval).toBe('required');
    expect(prepared.repoConfig.file).toBe('acme/api@main:.agentsatwork.yml');
  });

  it('keeps the clone under repos/<owner>/<name> and never writes the remote address into it', async () => {
    await prepare(JOB);
    const clone = join(root, 'repos', 'acme', 'api');
    expect(readFileSync(join(clone, 'config'), 'utf8')).not.toContain(remote);
    expect(git(clone, 'remote')).toBe('');
  });

  it('keeps runtime state under .agent/ out of the repository', async () => {
    const prepared = await prepare(JOB);
    writeFileSync(join(prepared.path, '.agent', 'plan.md'), 'the plan\n');
    expect(git(prepared.path, 'status', '--porcelain')).toBe('');
  });

  it('keeps a worktree the job already has, with the work in it', async () => {
    const first = await prepare(JOB);
    commit(first.path, 'feature.ts', 'export {};\n');
    writeFileSync(join(first.path, 'unsaved.ts'), 'half done\n');

    const again = await prepare(JOB);
    expect(again.path).toBe(first.path);
    expect(existsSync(join(again.path, 'feature.ts'))).toBe(true);
    expect(readFileSync(join(again.path, 'unsaved.ts'), 'utf8')).toBe('half done\n');
  });

  it('brings back the branch with its commits when only the folder is gone', async () => {
    const first = await prepare(JOB);
    commit(first.path, 'feature.ts', 'export {};\n');
    rmSync(first.path, { recursive: true });

    const again = await prepare(JOB);
    expect(existsSync(join(again.path, 'feature.ts'))).toBe(true);
  });

  it("works on a pull request's own branch for a job that took it over, brought up to the code host's after a cancel", async () => {
    git(remote, 'checkout', '--quiet', '-b', 'dana/health', 'develop');
    commit(remote, 'health.ts', 'export const ok = true;\n');
    git(remote, 'checkout', '--quiet', 'main');

    const taken = await worktrees.prepare({ name: 'S-3', repo: 'acme/api' }, 'dana/health', { existing: true });
    expect(git(taken.path, 'rev-parse', 'HEAD')).toBe(git(remote, 'rev-parse', 'dana/health'));
    await worktrees.remove({ name: 'S-3', repo: 'acme/api', branch: 'dana/health' }, { deleteBranch: false });

    // The person pushed more; a new job on the same pull request starts from that.
    git(remote, 'checkout', '--quiet', 'dana/health');
    commit(remote, 'more.ts', 'export {};\n');
    git(remote, 'checkout', '--quiet', 'main');
    const again = await worktrees.prepare({ name: 'S-4', repo: 'acme/api' }, 'dana/health', { existing: true });
    expect(git(again.path, 'rev-parse', 'HEAD')).toBe(git(remote, 'rev-parse', 'dana/health'));

    await expect(worktrees.prepare({ name: 'S-5', repo: 'acme/api' }, 'gone/branch', { existing: true })).rejects.toThrow('has no branch named gone/branch');
  });

  it('fetches again for the next job, so it starts from the newest base', async () => {
    await prepare(JOB);
    git(remote, 'checkout', '--quiet', 'develop');
    commit(remote, 'later.ts', 'export {};\n');
    git(remote, 'checkout', '--quiet', 'main');

    const second = await prepare({ name: 'S-2', repo: 'acme/api' });
    expect(existsSync(join(second.path, 'later.ts'))).toBe(true);
    expect(existsSync(join(root, 'worktrees', 'S-1', 'later.ts'))).toBe(false);
  });

  it('prepares two jobs on one repository at the same time', async () => {
    const [a, b] = await Promise.all([prepare(JOB), prepare({ name: 'S-2', repo: 'acme/api' })]);
    expect(git(a.path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('agentsatwork/S-1');
    expect(git(b.path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('agentsatwork/S-2');
  });
});

describe('a worktree that cannot be prepared', () => {
  it('names the default branch when the repo config is not on it, even if another branch has one', async () => {
    git(remote, 'rm', '--quiet', '.agentsatwork.yml');
    git(remote, 'commit', '--quiet', '-m', 'remove the repo config');
    // develop was branched from main before the removal, so it still carries its own copy.
    expect(git(remote, 'ls-tree', '--name-only', 'develop', '.agentsatwork.yml')).toBe('.agentsatwork.yml');

    const failed = prepare(JOB);
    await expect(failed).rejects.toThrow(RepoConfigNotFoundError);
    await expect(failed).rejects.toThrow('no .agentsatwork.yml at the root of acme/api on its default branch, main');
  });

  it('reports every problem of a wrong repo config, naming the repository and branch', async () => {
    commit(remote, '.agentsatwork.yml', REPO_CONFIG.replace('isolation: host\n', ''));
    const failed = prepare(JOB);
    await expect(failed).rejects.toThrow(ConfigError);
    await expect(failed).rejects.toThrow('acme/api@main:.agentsatwork.yml  isolation: is required');
  });

  it('refuses a base branch the repository does not have', async () => {
    commit(remote, '.agentsatwork.yml', REPO_CONFIG.replace('develop', 'release'));
    const failed = prepare(JOB);
    await expect(failed).rejects.toThrow(WorktreeError);
    await expect(failed).rejects.toThrow('acme/api has no branch named release, the base_branch its .agentsatwork.yml states on main');
  });

  it('refuses a folder that is in the way on another branch, and leaves it alone', async () => {
    const first = await prepare(JOB);
    git(first.path, 'checkout', '--quiet', '-b', 'something-else');
    await expect(prepare(JOB)).rejects.toThrow(`${first.path} exists and is on something-else`);
  });

  it('keeps the remote address out of the message when a fetch fails', async () => {
    const secret = join(root, 'no-such-remote-with-token');
    const broken = new Worktrees({ runtimeRoot: root, remoteUrl: () => secret });
    const failed = broken.prepare(JOB, 'agentsatwork/S-1');
    await expect(failed).rejects.toThrow('<remote>');
    await expect(failed).rejects.not.toThrow(secret);
  });

  it('refuses a repo name that would leave the repos folder', async () => {
    await expect(prepare({ name: 'S-1', repo: '../..' })).rejects.toThrow('is not an owner/name');
  });
});

describe('the branch of a new job', () => {
  it('is named by the job and its title, and by the job alone when the title gives no word', () => {
    expect(branchName('1a2b3c4d', 'Clear done tasks')).toBe('agentsatwork/1a2b3c4d-clear-done-tasks');
    expect(branchName('1a2b3c4d', '!!!')).toBe('agentsatwork/1a2b3c4d');
  });
});

describe('removing the worktree of an ended job', () => {
  it('removes the folder, changes and all, and deletes the branch only when asked', async () => {
    const first = await prepare(JOB);
    commit(first.path, 'feature.ts', 'export {};\n');
    writeFileSync(join(first.path, 'unsaved.ts'), 'half done\n');
    const clone = join(root, 'repos', 'acme', 'api');

    expect(await worktrees.remove({ ...JOB, branch: 'agentsatwork/S-1' }, { deleteBranch: false })).toEqual({ removedWorktree: true });
    expect(existsSync(first.path)).toBe(false);
    expect(git(clone, 'branch', '--list', '--format=%(refname:short)')).toBe('agentsatwork/S-1');

    // Again, with the branch: nothing left to remove but the branch.
    expect(await worktrees.remove({ ...JOB, branch: 'agentsatwork/S-1' }, { deleteBranch: true })).toEqual({ removedWorktree: false, deletedBranch: 'agentsatwork/S-1' });
    expect(git(clone, 'branch', '--list', '--format=%(refname:short)')).toBe('');
  });

  it('has nothing to do for a job that never had a worktree or a clone', async () => {
    expect(await worktrees.remove({ ...JOB, branch: null }, { deleteBranch: true })).toEqual({ removedWorktree: false });
  });
});
