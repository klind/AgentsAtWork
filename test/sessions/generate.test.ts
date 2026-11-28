import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it } from 'vitest';
import type { HarnessAdapter, SessionRequest, SessionResult } from '../../src/adapters/harness/harness.js';
import { hostExecutor } from '../../src/runtime/executor/host.js';
import { git } from '../../src/runtime/git.js';
import { loadTeampack } from '../../src/runtime/teampack/teampack.js';
import { ManifestError, outsideFolders, parseManifest, runGenerate, type GenerateRequest } from '../../src/runtime/sessions/generate.js';

const TEAMPACK = loadTeampack(fileURLToPath(new URL('../../teampacks/example', import.meta.url)));
const OK: SessionResult = { sessionId: 'sess-1', isError: false, turns: 3, resultText: 'done' };
const FAILED: SessionResult = { sessionId: 'sess-1', isError: true, errorKind: 'other', turns: 1, resultText: 'it broke' };

const MANIFEST = {
  slices: [
    { name: 'create-note', folders: ['src/notes/create', 'test/notes/create'], dependsOn: [] },
    { name: 'list-notes', folders: ['src/notes/list', 'test/notes/list'], dependsOn: ['create-note'] },
  ],
};
/** The plan the foundation writes, with the numbered Requirements the review ticks off. */
const PLAN = '# Plan\n\n## Requirements\n\n1. Create a note.\n2. List the notes.\n';

let worktree: string;
let logsDir: string;
beforeEach(async () => {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'agentsatwork-generate-')));
  worktree = join(temp, 'worktree');
  logsDir = join(temp, 'logs');
  mkdirSync(join(worktree, '.agent'), { recursive: true });
  await git(worktree, ['init', '-q']);
  writeFileSync(join(worktree, '.git', 'info', 'exclude'), '.agent/\n');
  writeFileSync(join(worktree, 'README.md'), '# app\n');
  await git(worktree, ['add', '.']);
  await git(worktree, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'start']);
});

const write = (file: string, text = 'x\n') => {
  mkdirSync(dirname(join(worktree, file)), { recursive: true });
  writeFileSync(join(worktree, file), text);
};

/** The label each prompt starts like, so the stand-in agent knows which pass it is in. */
function passOf(session: SessionRequest): string {
  if (session.prompt.startsWith('Build the foundation')) return 'foundation';
  const slice = /^Write the `([a-z-]+)` slice/.exec(session.prompt)?.[1];
  if (slice) return `slice:${slice}`;
  if (/Look at\s+the tests as a whole/.test(session.prompt)) return 'tests';
  if (session.prompt.startsWith('Finish the new service')) return 'finalize';
  return 'follow-up';
}

/** A stand-in agent: each session gets the next scripted result, and acts as the agent would. */
function harness(results: SessionResult[], act: (request: SessionRequest, pass: string) => void = () => {}): HarnessAdapter & { requests: SessionRequest[] } {
  const requests: SessionRequest[] = [];
  return {
    id: 'claude-code',
    check: async () => [],
    login: { kind: 'token', how: '', renewAfterDays: 335, present: () => true, env: () => ({}), save: () => {} },
    requests,
    capabilities: () => ({ resume: true, sessionId: true, systemPrompt: true, reportsCostUsd: true, reportsTokens: true }),
    async run(request) {
      requests.push(request);
      act(request, passOf(request));
      return results[requests.length - 1] ?? OK;
    },
    reconstruct: () => null,
    view: () => ({ steps: [], context: null }),
    interactive: async () => 0,
  };
}

/** Writes the manifest in the foundation, and each slice's file inside its own folders. */
const wellBehaved = (_request: SessionRequest, pass: string) => {
  if (pass === 'foundation') {
    write('src/notes/store.ts');
    write('.agent/manifest.json', JSON.stringify(MANIFEST));
    write('.agent/plan.md', PLAN);
  }
  if (pass === 'slice:create-note') write('src/notes/create/create.ts');
  if (pass === 'slice:list-notes') write('src/notes/list/list.ts');
};

function request(agent: HarnessAdapter, changes: Partial<GenerateRequest> = {}): GenerateRequest {
  return {
    job: '1a2b3c4d',
    spec: 'Add a notes module.',
    worktree,
    branch: 'agentsatwork/1a2b3c4d-add-a-notes-module',
    teampack: TEAMPACK,
    harnessFor: () => agent,
    executor: hostExecutor,
    envFor: () => ({ PATH: '/usr/bin:/bin' }),
    secretPaths: [],
    logsDir,
    now: () => new Date('2026-11-09T12:00:00.000Z'),
    ...changes,
  };
}

describe('the slice manifest', () => {
  it('reads the slices in order, with their folders tidied', () => {
    const slices = parseManifest(JSON.stringify({ slices: [{ name: 'create-note', folders: ['./src/notes/create/'], dependsOn: [] }] }));
    expect(slices).toEqual([{ name: 'create-note', folders: ['src/notes/create'], dependsOn: [] }]);
  });

  it('refuses what the passes cannot run from, saying why', () => {
    const refused = (value: unknown) => {
      try {
        parseManifest(typeof value === 'string' ? value : JSON.stringify(value));
      } catch (error) {
        expect(error).toBeInstanceOf(ManifestError);
        return (error as Error).message;
      }
      throw new Error('accepted');
    };
    const slice = (changes: object) => ({ slices: [{ name: 'create-note', folders: ['src/a'], dependsOn: [], ...changes }] });
    expect(refused('{')).toMatch(/^it is not JSON/);
    expect(refused({ slices: [] })).toBe('it needs `slices`, a list of at least one slice');
    expect(refused(slice({ name: 'Create Note' }))).toMatch(/`name` must be lowercase/);
    expect(refused(slice({ folders: [] }))).toBe('create-note: `folders` must list at least one folder');
    expect(refused(slice({ folders: ['../elsewhere'] }))).toBe('create-note: the folder ../elsewhere is not inside the repository');
    expect(refused(slice({ folders: ['/etc'] }))).toBe('create-note: the folder /etc is not inside the repository');
    expect(refused(slice({ folders: ['.agent/x'] }))).toBe('create-note: the folder .agent/x is under .agent/, which is never committed');
    expect(refused(slice({ dependsOn: ['list-notes'] }))).toBe('create-note: it depends on list-notes, which is not a slice listed before it');
    expect(refused({ slices: [{ name: 'a', folders: ['x'], dependsOn: [] }, { name: 'a', folders: ['y'], dependsOn: [] }] })).toBe('slice 2: the name a is used twice');
  });

  it('tells the files outside a slice\'s folders, by whole folder names', () => {
    expect(outsideFolders(['src/notes/create/a.ts', 'src/notes/created.ts', 'src/server.ts', 'test/notes/create'], ['src/notes/create', 'test/notes/create'])).toEqual([
      'src/notes/created.ts',
      'src/server.ts',
    ]);
  });
});

describe('generating in passes', () => {
  it('runs the foundation, each slice in the manifest\'s order, the tests, and finalize, and reports each pass', async () => {
    const agent = harness([], wellBehaved);
    const reported: string[] = [];
    const outcome = await runGenerate(request(agent, { onPass: async (pass) => void reported.push(pass) }));

    expect(outcome).toMatchObject({ completed: true });
    expect(outcome.passes.map((pass) => pass.label)).toEqual(['foundation', 'slice-create-note', 'slice-list-notes', 'tests', 'finalize']);
    expect(reported).toEqual(['foundation', 'slice:create-note', 'slice:list-notes', 'tests', 'finalize']);
    const prompts = agent.requests.map((one) => one.prompt);
    expect(prompts[0]).toContain('.agent/sample');
    expect(prompts[2]).toContain('`src/notes/list`, `test/notes/list`');
    expect(prompts[2]).toContain('This slice builds on:\ncreate-note.');
  });

  it('runs the tests pass as the role the teampack maps to tests, and the others as the one it maps to generate', async () => {
    const agent = harness([], wellBehaved);
    await runGenerate(request(agent));
    const models = agent.requests.map((one) => one.role.model);
    expect(models).toEqual([TEAMPACK.roles.engineer!.model, TEAMPACK.roles.engineer!.model, TEAMPACK.roles.engineer!.model, TEAMPACK.roles['test-engineer']!.model, TEAMPACK.roles.engineer!.model]);
    expect(agent.requests[3]!.systemPrompt).toBe(TEAMPACK.roles['test-engineer']!.prompt);
  });

  it('asks the foundation once more for a manifest it cannot use, in the same session', async () => {
    const agent = harness([], (request, pass) => {
      if (pass === 'foundation') write('.agent/manifest.json', '{"slices": []}');
      if (pass === 'follow-up' && !existsSync(join(worktree, 'src/notes/create'))) wellBehaved(request, 'foundation');
      if (pass.startsWith('slice:')) wellBehaved(request, pass);
    });
    const outcome = await runGenerate(request(agent));
    expect(outcome.completed).toBe(true);
    expect(outcome.passes[1]!.label).toBe('foundation-manifest');
    expect(agent.requests[1]!.resumeSessionId).toBe('sess-1');
    expect(agent.requests[1]!.prompt).toContain('it needs `slices`, a list of at least one slice');
  });

  it('parks the job when the manifest cannot be used a second time', async () => {
    const agent = harness([], () => write('.agent/manifest.json', 'not json'));
    const outcome = await runGenerate(request(agent));
    expect(outcome.completed).toBe(false);
    expect(outcome.fault).toMatch(/^the slice manifest could not be used, twice: it is not JSON/);
    expect(outcome.passes.map((pass) => pass.label)).toEqual(['foundation', 'foundation-manifest']);
  });

  it("asks the foundation once more for the plan's Requirements it left out, in the same session, and parks when they are still not there", async () => {
    const fixes = harness([], (request, pass) => {
      wellBehaved(request, pass);
      if (pass === 'foundation') write('.agent/plan.md', '# Plan\n\n## Requirements\n\n- Create a note.\n');
      if (pass === 'follow-up') write('.agent/plan.md', PLAN);
    });
    const fixed = await runGenerate(request(fixes));
    expect(fixed.completed).toBe(true);
    expect(fixed.passes[1]!.label).toBe('foundation-requirements');
    expect(fixes.requests[1]!.resumeSessionId).toBe('sess-1');
    expect(fixes.requests[1]!.prompt).toContain('its Requirements section has no numbered list');

    rmSync(join(worktree, '.agent'), { recursive: true, force: true });
    const never = harness([], (request, pass) => {
      wellBehaved(request, pass);
      rmSync(join(worktree, '.agent', 'plan.md'), { force: true });
    });
    const parked = await runGenerate(request(never));
    expect(parked.completed).toBe(false);
    expect(parked.fault).toBe("the plan's Requirements could not be read, twice: there is no file at .agent/plan.md");
    expect(parked.passes.map((pass) => pass.label)).toEqual(['foundation', 'foundation-requirements']);
  });

  it('sends a slice that changed a file outside its folders back once, in the same session', async () => {
    const agent = harness([], (request, pass) => {
      wellBehaved(request, pass);
      if (pass === 'slice:create-note') write('src/server.ts', 'wired\n');
      if (pass === 'follow-up') rmSync(join(worktree, 'src/server.ts'));
    });
    const outcome = await runGenerate(request(agent));
    expect(outcome.completed).toBe(true);
    expect(outcome.passes.map((pass) => pass.label)).toEqual(['foundation', 'slice-create-note', 'slice-create-note-scope', 'slice-list-notes', 'tests', 'finalize']);
    const followUp = agent.requests[2]!;
    expect(followUp.resumeSessionId).toBe('sess-1');
    expect(followUp.prompt).toContain('it changed `src/server.ts`');
  });

  it('parks the job when a slice changes a file outside its folders a second time', async () => {
    const agent = harness([], (request, pass) => {
      wellBehaved(request, pass);
      if (pass === 'slice:create-note') write('src/server.ts', 'wired\n');
    });
    const outcome = await runGenerate(request(agent));
    expect(outcome.completed).toBe(false);
    expect(outcome.fault).toBe('the create-note slice changed files outside its folders twice: src/server.ts');
  });

  it('judges a slice by what changed since the commit it started from, committed or not', async () => {
    const agent = harness([], (request, pass) => {
      wellBehaved(request, pass);
      // The foundation's files, committed before the slice starts, are not the slice's.
      if (pass === 'foundation') commitAll();
      // A file outside its folders that the slice commits still counts.
      if (pass === 'slice:create-note') {
        write('src/server.ts', 'wired\n');
        commitAll();
      }
    });
    const outcome = await runGenerate(request(agent));
    expect(outcome.fault).toBe('the create-note slice changed files outside its folders twice: src/server.ts');
  });

  it('stops at a failed session, and on the next run carries on from the pass it stopped in', async () => {
    const first = harness([OK, FAILED], wellBehaved);
    const stopped = await runGenerate(request(first));
    expect(stopped).toMatchObject({ completed: false });
    expect(stopped.fault).toBeUndefined();
    expect(stopped.passes.map((pass) => pass.label)).toEqual(['foundation', 'slice-create-note']);

    const second = harness([], wellBehaved);
    const resumed = await runGenerate(request(second));
    expect(resumed.completed).toBe(true);
    expect(resumed.passes.map((pass) => pass.label)).toEqual(['slice-create-note', 'slice-list-notes', 'tests', 'finalize']);
    const progress = JSON.parse(readFileSync(join(worktree, '.agent', 'generation.json'), 'utf8')) as { done: string[] };
    expect(progress.done).toEqual(['foundation', 'slice:create-note', 'slice:list-notes', 'tests', 'finalize']);
  });
});

/** Commit everything, as the agent would. Synchronous, since the stand-in agent's act is not awaited. */
function commitAll(): void {
  execFileSync('git', ['add', '.'], { cwd: worktree });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'foundation'], { cwd: worktree });
}
