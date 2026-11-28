import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { git } from '../../src/runtime/git.js';
import { JobStore } from '../../src/runtime/store/job-store.js';
import { TeampackRepository, TeampackRepositoryError, cloneProblem, plainRemote, type TeampackRepositoryOptions } from '../../src/runtime/teampack/teampacks.js';
import { SPEC, Scenario } from '../support/scenario.js';

/**
 * A teampack in a repository of its own (DESIGN.md section 14, item 11, decisions (d), (g), (h), and
 * (i)), against a repository on this machine standing in for the code host.
 */
const EXAMPLE = fileURLToPath(new URL('../../teampacks/example', import.meta.url));
const REPO = 'acme/teampack';
const silent = { info: () => {}, error: () => {} };

let dir: string;
let remote: string;
let author: string;
let scenario: Scenario;
let store: JobStore;
let source: TeampackRepository | undefined;

/** Commit what the author's folder holds and push it, answering the commit. */
async function push(message: string): Promise<string> {
  await git(author, ['add', '--all']);
  await git(author, ['-c', 'user.name=Dana', '-c', 'user.email=dana@acme.example', 'commit', '--quiet', '-m', message]);
  await git(author, ['push', '--quiet', remote, 'HEAD:refs/heads/main']);
  return (await git(author, ['rev-parse', 'HEAD'])).trim();
}

/** Change one line of the author's teampack.yaml. */
function edit(from: string, to: string): void {
  const file = join(author, 'teampack.yaml');
  const text = readFileSync(file, 'utf8');
  if (!text.includes(from)) throw new Error(`teampack.yaml has no "${from}"`);
  writeFileSync(file, text.replace(from, to));
}

const options = (): TeampackRepositoryOptions => ({ repo: REPO, dir: join(dir, 'teampack'), runtimeRoot: join(dir, 'state'), remoteUrl: remote, store, logger: silent });

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'aaw-teampacks-'));
  remote = join(dir, 'remote.git');
  author = join(dir, 'author');
  await git(dir, ['init', '--quiet', '--bare', '-b', 'main', remote]);
  mkdirSync(author);
  await git(author, ['init', '--quiet', '-b', 'main']);
  cpSync(EXAMPLE, author, { recursive: true });
  scenario = await Scenario.start();
  // The caps of a job are those of the teampack commit it runs under.
  store = new JobStore(scenario.db, (commit) => source!.of(commit).policy, { logger: silent });
});

afterEach(async () => {
  source = undefined;
  await scenario.close();
  await rm(dir, { recursive: true, force: true });
});

describe('the runtime\'s clone of the teampack repository', () => {
  it('clones a missing folder, keeps no token on disk, and starts from the newest commit', async () => {
    const first = await push('the example teampack');
    source = await TeampackRepository.open(options());
    expect(source.goodCommit).toBe(first);
    expect(source.of(null).name).toBe('example');
    expect((await git(join(dir, 'teampack'), ['remote', 'get-url', 'origin'])).trim()).toBe(plainRemote(REPO));
    expect(existsSync(join(dir, 'state', 'teampacks', first, 'teampack.yaml'))).toBe(true);
    expect(await store.teampackState(REPO)).toMatchObject({ goodCommit: first, failedCommit: null });
    // The clone's own folder stands at the last good commit, so doctor and people add read it.
    expect((await git(join(dir, 'teampack'), ['rev-parse', 'HEAD'])).trim()).toBe(first);
  });

  it('refuses a folder that is not its clone, saying how to make room for one', async () => {
    await push('the example teampack');
    mkdirSync(join(dir, 'teampack'));
    writeFileSync(join(dir, 'teampack', 'teampack.yaml'), 'name: hand-made\n');
    await expect(TeampackRepository.open(options())).rejects.toThrow(TeampackRepositoryError);
    expect(await cloneProblem(join(dir, 'teampack'), REPO)).toContain(`Move the folder away (for example to ${join(dir, 'teampack')}.old)`);
    // A clone of another repository is refused too.
    await rm(join(dir, 'teampack'), { recursive: true });
    await git(dir, ['clone', '--quiet', remote, join(dir, 'teampack')]);
    await git(join(dir, 'teampack'), ['remote', 'set-url', 'origin', plainRemote('acme/other')]);
    expect(await cloneProblem(join(dir, 'teampack'), REPO)).toContain('is a clone of https://github.com/acme/other.git, not of acme/teampack');
    await git(join(dir, 'teampack'), ['remote', 'set-url', 'origin', 'https://github.com/Acme/Teampack']);
    expect(await cloneProblem(join(dir, 'teampack'), REPO)).toBeNull();
  });
});

describe('a teampack per job', () => {
  it('gives a new job the newest commit that loads, and lets a running job keep its own', async () => {
    const first = await push('the example teampack');
    source = await TeampackRepository.open(options());
    const early = await source.prepare(await store.create(SPEC));
    expect(early.teampackCommit).toBe(first);

    edit('fix_severity: Low', 'fix_severity: High');
    const second = await push('fix only the serious findings');
    const late = await source.prepare(await store.create(SPEC));
    expect(late.teampackCommit).toBe(second);
    // The early job keeps the teampack it started with.
    expect((await source.prepare(await store.get(early.id))).teampackCommit).toBe(first);
    expect(source.of(first).fixSeverity).toBe('Low');
    expect(source.of(second).fixSeverity).toBe('High');
  });

  it('never takes a commit that does not load: new jobs keep the last good one, and so does a restart', async () => {
    const first = await push('the example teampack');
    source = await TeampackRepository.open(options());
    edit('name: example', 'name:');
    const broken = await push('a broken teampack');
    const job = await source.prepare(await store.create(SPEC));
    expect(job.teampackCommit).toBe(first);
    const state = await store.teampackState(REPO);
    expect(state).toMatchObject({ goodCommit: first, failedCommit: broken });
    expect(state?.failedReason).toContain('name');

    // A restart while the newest commit is broken starts from the last good one.
    source = await TeampackRepository.open(options());
    expect(source.goodCommit).toBe(first);

    edit('name:', 'name: example');
    const mended = await push('mended');
    expect((await source.prepare(await store.create(SPEC))).teampackCommit).toBe(mended);
    expect(await store.teampackState(REPO)).toMatchObject({ goodCommit: mended, failedCommit: null });
  });

  it('needs the learner and its prompt in a teampack repository', async () => {
    await push('the example teampack');
    source = await TeampackRepository.open(options());
    await rm(join(author, 'prompts', 'phases', 'learn.md'));
    const without = await push('no learn prompt');
    await source.prepare(await store.create(SPEC));
    expect(await store.teampackState(REPO)).toMatchObject({ failedCommit: without });
    expect((await store.teampackState(REPO))?.failedReason).toContain('learn.md');
  });

  it('refuses to start when no commit has ever loaded', async () => {
    edit('name: example', 'name:');
    await push('broken from the start');
    await expect(TeampackRepository.open(options())).rejects.toThrow(/no commit of acme\/teampack has loaded as a teampack: .*name/s);
  });

  it('gives a job from the plain folder\'s days the last good commit at its next step, and keeps it', async () => {
    const before = await store.create(SPEC);
    expect(before.teampackCommit).toBeNull();
    const first = await push('the example teampack');
    source = await TeampackRepository.open(options());
    // Until its next step, its caps are those of the last good commit.
    expect(source.of(before.teampackCommit)).toBe(source.of(first));
    expect((await source.prepare(before)).teampackCommit).toBe(first);
    expect((await store.get(before.id)).teampackCommit).toBe(first);
  });

  it('loads every commit an unfinished job runs under at start, and removes checkouts no job needs', async () => {
    const first = await push('the example teampack');
    source = await TeampackRepository.open(options());
    const job = await source.prepare(await store.create(SPEC));
    edit('fix_severity: Low', 'fix_severity: High');
    const second = await push('newer');
    await source.refresh();
    // Another runtime, or this one after a restart, loads the job's commit before anything runs.
    await rm(join(dir, 'state', 'teampacks', first), { recursive: true });
    source = await TeampackRepository.open(options());
    expect(source.of(job.teampackCommit).fixSeverity).toBe('Low');
    expect(await source.cleanUp()).toEqual([]);
    // Once the job has ended, its checkout goes; the last good one stays.
    await scenario.db.updateTable('jobs').set({ state: 'Cancelled', ended_at: '2026-11-28T12:00:00Z' }).where('id', '=', job.id).execute();
    expect(await source.cleanUp()).toEqual([first]);
    expect(existsSync(join(dir, 'state', 'teampacks', first))).toBe(false);
    expect(existsSync(join(dir, 'state', 'teampacks', second))).toBe(true);
  });
});
