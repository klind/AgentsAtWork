import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { ForgeError, type ForgeAdapter } from '../src/adapters/forge/forge.js';
import type { HarnessAdapter } from '../src/adapters/harness/harness.js';
import { main, type Io } from '../src/runtime/cli.js';

describe('the agentsatwork command', () => {
  let dir: string;
  let out: string;
  let err: string;
  let logged: { message: string; fields: Record<string, unknown> }[];
  let stop: AbortController;

  const io = (): Io => ({
    out: (text) => (out += text),
    err: (text) => (err += text),
    logger: {
      info: (message, fields = {}) => logged.push({ message, fields }),
      error: (message, fields = {}) => logged.push({ message, fields }),
    },
    cwd: dir,
    signal: stop.signal,
    user: 'agentsatwork',
  });

  const config = (changes: Record<string, string> = {}): string =>
    Object.entries({
      secrets_file: 'env',
      runtime_user: 'agentsatwork',
      people: '[{ email: dana@acme.example, github: dana-acme }]',
      runtime_root: 'state',
      database: 'sqlite',
      dry_run: 'true',
      max_concurrent_jobs: '2',
      teampack: fileURLToPath(new URL('../teampacks/example', import.meta.url)),
      teampack_repo: 'none',
      teampack_learning: '{ enabled: false }',
      repos: '[acme/api]',
      command_env: '[PATH]',
      session_env: '[PATH]',
      forge: '{ kind: github, coder: coder-bot, reviewer: reviewer-bot }',
      tracker: '{ kind: github }',
      attachments: '{ max_files: 10, max_total_mb: 50, kinds: { png: 10 } }',
      notify: '{ enabled: false }',
      dashboard: '{ bind: "127.0.0.1:5199" }',
      telemetry: '{ enabled: false }',
      ...changes,
    })
      .map(([key, value]) => `${key}: ${value}\n`)
      .join('');

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'agentsatwork-cli-'));
    // The secrets file the config names. The runtime does not start without both tokens.
    await writeFile(join(dir, 'env'), 'CODER_PAT=test-token\nREVIEWER_PAT=reviewer-token\n', { mode: 0o600 });
    out = '';
    err = '';
    logged = [];
    stop = new AbortController();
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('shows the usage and the version', async () => {
    expect(await main(['--help'], io())).toBe(0);
    expect(out).toContain('Usage: agentsatwork <command>');
    out = '';
    expect(await main(['--version'], io())).toBe(0);
    expect(out).toMatch(/^\d+\.\d+\.\d+\n$/);
  });

  it('refuses to start or check as another account than runtime_user, and prints the lines to switch to it', async () => {
    await writeFile(join(dir, 'agentsatwork.yaml'), config());
    for (const command of ['start', 'doctor']) {
      err = '';
      expect(await main([command], { ...io(), user: 'kristian' })).toBe(1);
      expect(err).toContain('says the runtime runs as agentsatwork (runtime_user), and this is kristian');
      expect(err).toContain('sudo -iu agentsatwork');
      expect(err).toContain('sudo useradd --create-home --shell /bin/bash agentsatwork');
    }
  });

  it('wants people add and one email, and refuses another account than runtime_user for it too', async () => {
    expect(await main(['people'], io())).toBe(2);
    expect(await main(['people', 'remove', 'dana@acme.example'], io())).toBe(2);
    expect(err).toContain('agentsatwork people add <email>');
    await writeFile(join(dir, 'agentsatwork.yaml'), config());
    expect(await main(['people', 'add', 'eli@acme.example'], { ...io(), user: 'kristian' })).toBe(1);
    expect(err).toContain('sudo -iu agentsatwork');
  });

  it('setup needs no config yet, and ends with 1 and what to do when a step cannot go on', async () => {
    expect(await main(['setup'], { ...io(), user: 'kristian', ask: async () => '' })).toBe(1);
    expect(err).toContain('sudo useradd --create-home --shell /bin/bash agentsatwork');
    expect(existsSync(join(dir, 'agentsatwork.yaml'))).toBe(false);
  });

  it('refuses to start with nobody on the people list', async () => {
    await writeFile(join(dir, 'agentsatwork.yaml'), config({ people: '[]' }));
    expect(await main(['start'], io())).toBe(1);
    expect(err).toContain('lists no people');
    expect(err).toContain('agentsatwork people add <email>');
  });

  it('exits 2 on no command, an unknown command, or an unknown option', async () => {
    expect(await main([], io())).toBe(2);
    expect(await main(['launch'], io())).toBe(2);
    expect(err).toContain('unknown command: launch');
    expect(await main(['start', '--fast'], io())).toBe(2);
  });

  it('exits 1 with the place it looked when there is no config', async () => {
    expect(await main(['start'], io())).toBe(1);
    expect(err).toContain(`no config file at ${join(dir, 'agentsatwork.yaml')}`);
  });

  it('exits 1 with every problem when the config is wrong', async () => {
    await writeFile(join(dir, 'agentsatwork.yaml'), config({ dry_run: 'maybe', max_concurrent_jobs: '0' }));
    expect(await main(['start'], io())).toBe(1);
    expect(err).toContain('dry_run: expected true or false');
    expect(err).toContain('max_concurrent_jobs: must be at least 1');
  });

  it('exits 1 when the runtime cannot start as configured', async () => {
    await writeFile(join(dir, 'agentsatwork.yaml'), config({ database: 'postgres://db.internal/agentsatwork' }));
    expect(await main(['start'], io())).toBe(1);
    expect(err).toContain('a connection string belongs in the env file as DATABASE_URL');
  });

  it('exits 1 naming the secrets file when it holds no coder token', async () => {
    await writeFile(join(dir, 'env'), 'DASHBOARD_TOKEN=x\n', { mode: 0o600 });
    await writeFile(join(dir, 'agentsatwork.yaml'), config());
    expect(await main(['start'], io())).toBe(1);
    expect(err).toContain(`${join(dir, 'env')} has no CODER_PAT`);
  });

  it('doctor prints a line per check and exits 1 when one fails, 0 when none does', async () => {
    await writeFile(join(dir, 'agentsatwork.yaml'), config({ session_env: '[PATH, HOME]' }));
    const lines = [
      { area: 'Harness', passed: true, found: 'claude-code: claude 2.1.325' },
      { area: 'Harness', passed: false, found: 'claude-code: not ready', remedy: 'Make it ready.' },
    ];
    // Dana's login is there as far as the folder goes; the tool itself says whether it is ready.
    const login = { kind: 'token', present: () => true, env: () => ({}) };
    // A session of one turn works on the login.
    const run = async () => ({ sessionId: 's', isError: false, turns: 1, resultText: 'ready' });
    const harness = (ready: boolean) => ({
      'claude-code': { id: 'claude-code', login, run, check: async () => (ready ? lines.slice(0, 1) : lines) } as unknown as HarnessAdapter,
    });
    // The code host is not asked: its stand-in refuses the token, which ends the checks there.
    const forge = () => ({ identity: async () => Promise.reject(new ForgeError('refused')) }) as unknown as ForgeAdapter;
    // A home folder whose git config names the commits.
    await mkdir(join(dir, 'home'));
    await writeFile(join(dir, 'home', '.gitconfig'), '[user]\n\tname = coder-bot\n\temail = 42+coder-bot@users.noreply.github.com\n');
    const environment = { PATH: process.env.PATH, HOME: join(dir, 'home') };

    expect(await main(['doctor'], { ...io(), doctor: { harnesses: harness(false), forge, environment } })).toBe(1);
    expect(out).toContain('ok    Harness     claude-code: claude 2.1.325\n');
    expect(out).toContain('FAIL  People      dana@acme.example: claude-code: not ready\n                  fix: Make it ready.\n');
    expect(out).toContain('FAIL  Identities  coder: the token was refused: refused\n');
    expect(out).toContain('Not checked by this version:');
    expect(out).toMatch(/2 of \d+ checks failed\.\n$/);
    // It changes nothing: the runtime root is not created.
    expect(existsSync(join(dir, 'state'))).toBe(false);

    out = '';
    const repoConfig =
      'stack: node\nbase_branch: main\napproval: not_required\ncommands: { build: "true", test: "true", test_files: "true {files}", timeout_min: 1, whole_suite_in_session: true }\ntest_paths: ["test/**"]\nmigrations: { enabled: false }\ncoverage: { enabled: false }\n' +
      'protected_paths: []\nhuman_merge_paths: []\nrequired_checks: { source: list, names: [build] }\nauto_merge_label: llm-auto-merge\nisolation: host\n';
    const sound = (token: string) =>
      ({
        identity: async () => ({ login: token === 'reviewer-token' ? 'reviewer-bot' : 'coder-bot', id: 42 }),
        repository: async () => ({ defaultBranch: 'main', canPush: true, autoMergeAllowed: true }),
        fileOnBranch: async () => repoConfig,
        hasLabel: async () => true,
        admitted: async () => {},
        mergeWay: async () => ({ kind: 'auto', method: 'squash' }),
      }) as unknown as ForgeAdapter;
    const code = await main(['doctor'], { ...io(), doctor: { harnesses: harness(true), forge: sound, environment } });
    expect(out).toMatch(/All \d+ checks passed\.\n$/);
    expect(code).toBe(0);
  });

  it('submit files the spec as an issue with the person\'s gh, reading neither the env file nor anything past the allow list and the coder', async () => {
    await rm(join(dir, 'env'));
    await writeFile(join(dir, 'agentsatwork.yaml'), config());
    await writeFile(join(dir, 'spec.md'), '---\ntitle: Health\nrepo: acme/api\nflow: brownfield\nauto_merge: true\napproval: not_required\n---\n\nAdd a health endpoint.\n');
    const filed: string[][] = [];
    const code = await main(['submit', 'spec.md'], { ...io(), gh: async (args) => (filed.push(args), 'https://github.com/acme/api/issues/7\n') });
    expect(err).toBe('');
    expect(code).toBe(0);
    expect(out).toBe('Filed: https://github.com/acme/api/issues/7\n');
    expect(filed[0]).toEqual(['issue', 'create', '--repo', 'acme/api', '--title', 'Health', '--assignee', 'coder-bot', '--body-file', '-']);
  });

  it('starts, reports every setting in use, and stops cleanly when interrupted', async () => {
    const port = await freePort();
    await writeFile(join(dir, 'agentsatwork.yaml'), config({ dashboard: `{ bind: "127.0.0.1:${port}" }` }));
    const exit = main(['start'], io());

    const health = await retry(() => fetch(`http://127.0.0.1:${port}/healthz`));
    expect(health.status).toBe(200);
    stop.abort();
    expect(await exit).toBe(0);

    // The issues and the labeled pull requests are read from the start, and the stand-in token cannot
    // read them; that is logged and changes nothing.
    // The first daily look at the logins finds Dana's missing, with no session run.
    const quiet = new Set(['issues could not be read', 'labeled pull requests could not be read', 'agent logins checked']);
    expect(logged.map((entry) => entry.message).filter((message) => !quiet.has(message))).toEqual(['runtime started', 'runtime stopping']);
    expect(logged.find((entry) => entry.message === 'agent logins checked')?.fields).toMatchObject({ people: 1, works: 0, problems: [expect.stringContaining('dana@acme.example: no claude-code login in')] });
    expect(logged.find((entry) => entry.message === 'runtime started')!.fields).toMatchObject({
      config: join(dir, 'agentsatwork.yaml'),
      secretsFile: join(dir, 'env'),
      runtimeRoot: join(dir, 'state'),
      database: join(dir, 'state', 'db.sqlite'),
      dryRun: true,
      repos: ['acme/api'],
      teampackName: 'example',
      caps: { ci_fixes: 4, job_turns: 1500 },
      dashboard: `http://127.0.0.1:${port}/dashboard`,
    });
  });
});

/** A port nothing is listening on right now. */
function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

async function retry<T>(attempt: () => Promise<T>): Promise<T> {
  for (let tries = 0; ; tries++) {
    try {
      return await attempt();
    } catch (error) {
      if (tries === 200) throw error;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
}
