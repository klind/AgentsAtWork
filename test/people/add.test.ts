import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { HarnessAdapter, SessionRequest } from '../../src/adapters/harness/harness.js';
import { parseConfig, type Config } from '../../src/runtime/config/config.js';
import { hostExecutor } from '../../src/runtime/executor/host.js';
import type { Teampack } from '../../src/runtime/teampack/teampack.js';
import { PeopleError, addPerson, type AddIo } from '../../src/runtime/people/add.js';
import { installedAt } from '../../src/runtime/people/people.js';

const CONFIG = `# The runtime config.
secrets_file: env
runtime_user: agentsatwork
# Who opens issues.
people: []
runtime_root: state
database: sqlite
dry_run: true
max_concurrent_jobs: 1
teampack: teampack
teampack_repo: none
teampack_learning: { enabled: false }
repos: [acme/api]
command_env: [PATH]
session_env: [PATH]
forge: { kind: github, coder: coder-bot, reviewer: reviewer-bot }
tracker: { kind: github }
attachments: { max_files: 1, max_total_mb: 1, kinds: { png: 1 } }
notify: { enabled: false }
dashboard: { bind: "127.0.0.1:5199" }
telemetry: { enabled: false }
`;

let dir: string;
let printed: string;
let answers: string[];
let hidden: string[];
let terminal: { argv: readonly string[]; cwd: string; env: Record<string, string> }[];
/** The sessions the login checks ran, with the login each saw. */
let sessions: SessionRequest[];

/** Claude Code as a stand-in: a token in `token`, and a session works only with the token "good" or "better". */
const claude: HarnessAdapter = {
  id: 'claude-code',
  capabilities: () => ({ resume: true, sessionId: true, systemPrompt: true, reportsCostUsd: true, reportsTokens: true }),
  check: async () => [],
  login: {
    kind: 'token',
    how: 'They run "claude setup-token".',
    renewAfterDays: 335,
    present: (folder) => existsSync(join(folder, 'token')),
    env: (folder) => ({ TOKEN: readFileSync(join(folder, 'token'), 'utf8').trim() }),
    save: (folder, token) => writeFileSync(join(folder, 'token'), token, { mode: 0o600 }),
  },
  async run(request) {
    sessions.push(request);
    const works = ['good', 'better'].includes(request.env.TOKEN ?? '');
    return { sessionId: 's', isError: !works, turns: 1, resultText: works ? 'ready' : 'OAuth token has expired' };
  },
  reconstruct: () => null,
  view: () => ({ steps: [], context: null }),
  interactive: async () => 0,
};

/** Codex as a stand-in: its own login writes `auth.json` into the folder it is given as CODEX_HOME. */
const codex: HarnessAdapter = {
  ...claude,
  id: 'codex',
  login: { kind: 'tool', command: ['codex', 'login', '--device-auth'], present: (folder) => existsSync(join(folder, 'auth.json')), env: (folder) => ({ CODEX_HOME: folder }) },
  async run(request) {
    sessions.push(request);
    return { sessionId: 's', isError: false, turns: 1, resultText: 'ready' };
  },
};

const teampack = (harness: string) => ({ roles: { engineer: { harness, model: 'a-model' } } }) as unknown as Teampack;

const io = (): AddIo => ({
  out: (text) => (printed += text),
  ask: async (question) => {
    printed += question;
    return answers.shift() ?? '';
  },
  askHidden: async (question) => {
    printed += question;
    return hidden.shift() ?? '';
  },
  runInTerminal: async (argv, cwd, env) => {
    terminal.push({ argv, cwd, env });
    writeFileSync(join(cwd, 'auth.json'), '{}');
    return 0;
  },
});

const config = (): Config => parseConfig(readFileSync(join(dir, 'agentsatwork.yaml'), 'utf8'), join(dir, 'agentsatwork.yaml'), () => ({}));
const add = (email: string, harness: HarnessAdapter = claude) =>
  addPerson(email, config(), { teampack: teampack(harness.id), harnesses: { [harness.id]: harness }, executor: hostExecutor, environment: { PATH: '/usr/bin' }, io: io(), now: () => new Date('2026-11-26T10:00:00Z') });
const folder = (tool = 'claude-code') => join(dir, 'people', 'dana@acme.example', tool);

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'agentsatwork-people-')));
  writeFileSync(join(dir, 'agentsatwork.yaml'), CONFIG);
  printed = '';
  answers = [];
  hidden = [];
  terminal = [];
  sessions = [];
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('agentsatwork people add', () => {
  it("asks for the person's GitHub login and token, tries the token, and only then installs it and lists the person", async () => {
    answers = ['@Dana-Acme'];
    hidden = ['good'];
    await add('Dana@acme.example');

    expect(readFileSync(join(folder(), 'token'), 'utf8')).toBe('good');
    expect(statSync(join(folder(), 'token')).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, 'people', 'dana@acme.example')).mode & 0o777).toBe(0o700);
    expect(installedAt(join(dir, 'people'), 'dana@acme.example')).toEqual({ 'claude-code': '2026-11-26T10:00:00.000Z' });
    // The check ran one read-only turn, with the token, and saw no gh login.
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({ role: { model: 'a-model', maxTurns: 1, readOnly: true }, env: { PATH: '/usr/bin', TOKEN: 'good', GIT_CONFIG_NOSYSTEM: '1' } });
    expect(sessions[0]!.secretPaths).toEqual([join(dir, 'env'), join(dir, 'people')]);
    // The line is written into the list, keeping the file's comments, and the config still reads.
    const text = readFileSync(join(dir, 'agentsatwork.yaml'), 'utf8');
    expect(text).toContain('# Who opens issues.\npeople:\n  - { email: Dana@acme.example, github: Dana-Acme }\n');
    expect(config().people).toEqual([{ email: 'Dana@acme.example', github: 'Dana-Acme' }]);
    expect(printed).toContain('They run "claude setup-token".');
    expect(printed).toContain('Paste the token, then press Enter (it shows as stars): ');
  });

  it('installs nothing and lists nobody when the token does not work', async () => {
    answers = ['dana-acme'];
    hidden = ['stale'];
    await expect(add('dana@acme.example')).rejects.toThrow('The new claude-code login of dana@acme.example does not work: OAuth token has expired');
    expect(existsSync(folder())).toBe(false);
    expect(existsSync(`${folder()}.new`)).toBe(false);
    expect(readFileSync(join(dir, 'agentsatwork.yaml'), 'utf8')).toBe(CONFIG);
  });

  it('refuses an address that is not one, a pipeline account, a login already listed, and an empty token', async () => {
    await expect(add('dana')).rejects.toThrow('"dana" is not an email address.');
    answers = ['coder-bot'];
    await expect(add('dana@acme.example')).rejects.toThrow("coder-bot is one of the pipeline's own accounts");
    answers = ['dana-acme'];
    hidden = [''];
    await expect(add('dana@acme.example')).rejects.toBeInstanceOf(PeopleError);
    writeFileSync(join(dir, 'agentsatwork.yaml'), CONFIG.replace('people: []', 'people: [{ email: eli@acme.example, github: dana-acme }]'));
    answers = ['Dana-Acme'];
    await expect(add('dana@acme.example')).rejects.toThrow('Dana-Acme is already on the list, as eli@acme.example.');
  });

  describe('for a person on the list', () => {
    beforeEach(async () => {
      answers = ['dana-acme'];
      hidden = ['good'];
      await add('dana@acme.example');
      printed = '';
      sessions = [];
    });

    it('tries the installed login, and keeps it when the operator says so', async () => {
      answers = ['n'];
      await add('dana@acme.example');
      expect(printed).toContain('A login is installed since 2026-11-26. Trying it with a session of one turn...\n  It works.\n');
      expect(printed).toContain('Kept.');
      expect(readFileSync(join(folder(), 'token'), 'utf8')).toBe('good');
      expect(config().people).toHaveLength(1);
    });

    it('replaces a login with a new one that works, and keeps the old one when the new one does not', async () => {
      answers = ['y'];
      hidden = ['stale'];
      await expect(add('dana@acme.example')).rejects.toThrow('does not work');
      expect(readFileSync(join(folder(), 'token'), 'utf8')).toBe('good');

      answers = ['y'];
      hidden = ['better'];
      await add('dana@acme.example');
      expect(readFileSync(join(folder(), 'token'), 'utf8')).toBe('better');
    });
  });

  it("runs a tool's own login with the new folder as its home, then tries it and installs it", async () => {
    answers = ['dana-acme'];
    await add('dana@acme.example', codex);
    expect(terminal).toEqual([{ argv: ['codex', 'login', '--device-auth'], cwd: `${folder('codex')}.new`, env: expect.objectContaining({ CODEX_HOME: `${folder('codex')}.new` }) }]);
    expect(existsSync(join(folder('codex'), 'auth.json'))).toBe(true);
    // Tried where it was made, before it took the place of anything.
    expect(sessions[0]!.env.CODEX_HOME).toBe(`${folder('codex')}.new`);
    expect(printed).toContain('send both to dana@acme.example');
  });
});
