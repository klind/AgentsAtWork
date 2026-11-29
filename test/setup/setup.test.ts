import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ForgeError, type ForgeAdapter } from '../../src/adapters/forge/forge.js';
import type { HarnessAdapter } from '../../src/adapters/harness/harness.js';
import { STACKS } from '../../src/adapters/stack/stacks.js';
import { parseConfig } from '../../src/runtime/config/config.js';
import { fail, pass } from '../../src/runtime/doctor/check.js';
import { loadTeampack } from '../../src/runtime/teampack/teampack.js';
import type { ExecResult, Executor } from '../../src/runtime/executor/executor.js';
import { hostExecutor } from '../../src/runtime/executor/host.js';
import { SetupStop, runSetup, tokenLink, type SetupDeps } from '../../src/runtime/setup/setup.js';

const EXAMPLE_TEAMPACK = fileURLToPath(new URL('../../teampacks/example', import.meta.url));

const REPO_CONFIG =
  'stack: node\nbase_branch: main\napproval: required\ncommands: { build: "true", test: "true", test_files: "true {files}", timeout_min: 1, whole_suite_in_session: true }\ntest_paths: ["test/**"]\nmigrations: { enabled: false }\ncoverage: { enabled: false }\n' +
  'protected_paths: []\nhuman_merge_paths: []\nrequired_checks: { source: ruleset }\nauto_merge_label: auto-merge\nisolation: host\n';

let dir: string;
let printed: string;
let answers: string[];
let hidden: string[];
/** Whether systemd says the service runs. */
let active: boolean;
/** What the code host says, per token. */
let host: { accounts: Record<string, string>; admitted: boolean; repoConfig: string | null; remote: string; canPush?: boolean };

const file = () => join(dir, 'agentsatwork.yaml');

const result = (exitCode: number, stdout = ''): ExecResult => ({ exitCode, ended: 'exited', stdout, stderr: '', durationMs: 1 });

/** This machine, with systemd as a stand-in: it runs the service once a person has run the sudo lines. */
const executor: Executor = {
  ...hostExecutor,
  run: (request, signal) => {
    if ('shell' in request.command && request.command.shell === 'command -v systemctl') return Promise.resolve(result(0, '/usr/bin/systemctl\n'));
    if ('shell' in request.command && request.command.shell.startsWith('systemctl is-active')) return Promise.resolve(result(active ? 0 : 3));
    return hostExecutor.run(request, signal);
  },
};

/** Claude Code as a stand-in: installed, and a session works on the token "good". */
const claude: HarnessAdapter = {
  id: 'claude-code',
  capabilities: () => ({ resume: true, sessionId: true, systemPrompt: true, reportsCostUsd: true, reportsTokens: true }),
  check: async () => [pass('Harness', 'claude-code: claude 2.1.325'), pass('Harness', 'claude-code: logged in (oauth_token)')],
  login: {
    kind: 'token',
    how: 'They run "claude setup-token".',
    renewAfterDays: 335,
    present: (folder) => existsSync(join(folder, 'token')),
    env: (folder) => ({ TOKEN: readFileSync(join(folder, 'token'), 'utf8') }),
    save: (folder, token) => writeFileSync(join(folder, 'token'), token, { mode: 0o600 }),
  },
  run: async (request) => ({ sessionId: 's', isError: request.env.TOKEN !== 'good', turns: 1, resultText: request.env.TOKEN === 'good' ? 'ready' : 'Invalid bearer token' }),
  reconstruct: () => null,
  view: () => ({ steps: [], context: null }),
  interactive: async () => 0,
};

const forge = (token: string): ForgeAdapter =>
  ({
    identity: async () => {
      const login = host.accounts[token];
      if (login === undefined) throw new ForgeError('Bad credentials');
      return { login, id: 42 };
    },
    repository: async () => ({ defaultBranch: 'main', canPush: host.canPush ?? true, autoMergeAllowed: true }),
    admitted: async () => {
      if (!host.admitted) throw new ForgeError('HTTP 403: the token waits for approval');
    },
    fileOnBranch: async () => host.repoConfig,
    requiredChecks: async () => ['build'],
    mergeWay: async () => ({ kind: 'auto', method: 'squash' }),
    hasLabel: async () => true,
    remoteUrl: () => host.remote,
  }) as unknown as ForgeAdapter;

const deps = (changes: Partial<SetupDeps> = {}): SetupDeps => ({
  io: {
    out: (text) => (printed += text),
    ask: async (question) => {
      printed += question;
      if (question.trimStart().startsWith('Press Enter here once they have run')) active = true;
      return answers.shift() ?? '';
    },
    askHidden: async (question) => {
      printed += question;
      return hidden.shift() ?? '';
    },
    runInTerminal: async () => 1,
  },
  user: 'agentsatwork',
  home: join(dir, 'home'),
  nodeVersion: '24.21.0',
  environment: { PATH: process.env.PATH, HOME: join(dir, 'home') },
  executor,
  harnesses: { 'claude-code': claude },
  stacks: STACKS,
  forge,
  exampleTeampack: EXAMPLE_TEAMPACK,
  command: ['/usr/bin/node', '/opt/agentsatwork/dist/runtime/cli.js'],
  healthy: async () => true,
  now: () => new Date('2026-11-26T10:00:00Z'),
  ...changes,
});

const setup = (changes: Partial<SetupDeps> = {}) => runSetup(file(), deps(changes));

/** The account, then the teampack: the suggested tool and each role's suggested model, taken with Enter. */
const START: readonly string[] = ['', '', '', '', '', '', '', ''];

/** An agent tool as a stand-in, installed or not. */
const tool = (id: string, installed: boolean): HarnessAdapter => ({
  ...claude,
  id,
  check: async () => [installed ? pass('Harness', `${id}: ${id} 1.0.0`) : fail('Harness', `${id}: the ${id} program is not on the PATH that session_env passes on`, `Install ${id}.`)],
});

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'agentsatwork-setup-test-')));
  mkdirSync(join(dir, 'home'));
  printed = '';
  answers = [];
  hidden = [];
  active = false;
  host = { accounts: { 'coder-token': 'coder-bot', 'reviewer-token': 'reviewer-bot' }, admitted: true, repoConfig: REPO_CONFIG, remote: '' };
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('agentsatwork setup', () => {
  it('walks from nothing to a running service, writing each answer down, and a second run asks nothing', async () => {
    // The account and the teampack, the playground, the two accounts, the person, and the Enter after the sudo lines.
    // The playground pasted as its address. The name and email on the commits are taken with Enter.
    answers = [...START, 'https://github.com/acme/api.git', 'coder-bot', '', '', 'reviewer-bot', 'dana@acme.example', 'dana-acme', ''];
    hidden = ['coder-token', 'reviewer-token', 'good'];
    await setup();

    const config = parseConfig(readFileSync(file(), 'utf8'), file());
    expect(config).toMatchObject({
      runtimeUser: 'agentsatwork',
      dryRun: true,
      repos: ['acme/api'],
      people: [{ email: 'dana@acme.example', github: 'dana-acme' }],
      forge: { coder: 'coder-bot', reviewer: 'reviewer-bot', coderToken: 'coder-token', reviewerToken: 'reviewer-token' },
      teampack: join(dir, 'teampack'),
    });
    expect(statSync(join(dir, 'env')).mode & 0o777).toBe(0o600);
    expect(existsSync(join(dir, 'teampack', 'teampack.yaml'))).toBe(true);
    // Neither token is ever printed.
    expect(printed).not.toContain('coder-token');
    expect(printed).toContain(tokenLink('coder', 'acme/api'));
    expect(printed).toContain('  Contents: Read and write\n     Pull requests: Read and write\n     Issues: Read and write\n     Actions: Read-only\n     Checks: Read-only\n     Commit statuses: Read-only');
    expect(printed).toContain('  Contents: Read-only\n     Pull requests: Read and write\n');
    expect(printed).toContain('sudo systemctl enable --now agentsatwork');
    expect(printed).toMatch(/ {2}sudo usermod -aG systemd-journal \S+\n/);
    expect(printed).toContain('run agentsatwork logs');
    expect(printed).toContain('ssh -N -L 5199:127.0.0.1:5199 <user>@<server address>');
    expect(printed).toContain('assigned to @coder-bot');
    // The commits carry the coder account and its private address, in this account's own git config.
    expect(readFileSync(join(dir, 'home', '.gitconfig'), 'utf8')).toBe('[user]\n\tname = coder-bot\n\temail = 42+coder-bot@users.noreply.github.com\n');
    expect(printed).toContain('git commits as coder-bot <42+coder-bot@users.noreply.github.com>');
    expect(printed).toContain('   GitHub username of the coder account, as in github.com/<username>: ');
    expect(printed).toContain('\n   The GitHub username of dana@acme.example: the account they open issues with, as in github.com/<username>.\n   GitHub username of dana@acme.example: ');
    const unit = readFileSync(join(dir, 'home', 'agentsatwork.service'), 'utf8');
    expect(unit).toContain('User=agentsatwork\n');
    expect(unit).toContain(`ExecStart=/usr/bin/node /opt/agentsatwork/dist/runtime/cli.js start --config ${file()}\n`);

    printed = '';
    answers = [];
    hidden = [];
    await setup();
    expect(printed).not.toContain('?');
    expect(printed.match(/^ ✓ /gm)).toHaveLength(14);
  });

  it('asks for the account name first, and on another account prints the lines to make it and switch, writing nothing', async () => {
    answers = ['svc-agents'];
    await expect(setup()).rejects.toThrow('sudo useradd --create-home --shell /bin/bash svc-agents');
    expect(existsSync(file())).toBe(false);
  });

  it('fills the token link with the owner, a year, and the permissions of each account', () => {
    const link = new URL(tokenLink('reviewer', 'acme/api'));
    expect(link.origin + link.pathname).toBe('https://github.com/settings/personal-access-tokens/new');
    expect(Object.fromEntries(link.searchParams)).toEqual({ name: 'agentsatwork reviewer', description: 'The reviewer account of AgentsAtWork, for acme/api', target_name: 'acme', expires_in: '366', contents: 'read', pull_requests: 'write' });
  });

  it('asks for a new token when one is of another account, and stops without asking when a token waits for its organization', async () => {
    answers = [...START, 'acme/api', 'coder-bot'];
    hidden = ['reviewer-token', 'coder-token'];
    host.admitted = false;
    await expect(setup()).rejects.toBeInstanceOf(SetupStop);
    // The new token is asked for hidden at once, with no visible question a token could be pasted into.
    expect(printed).not.toContain('Paste a new');
    expect(printed.match(/Paste the coder's token here, then press Enter; it shows as stars \(Enter alone stops\): /g)).toHaveLength(2);
    expect(printed).toContain('FAIL  Identities  coder: the token is of reviewer-bot, and the coder is coder-bot');
    expect(printed).toContain("the coder's token reads only what anyone may read");
    expect(printed).toContain('Pending requests');
    // The second token was kept, so the next run checks it again without asking.
    expect(readFileSync(join(dir, 'env'), 'utf8')).toContain('CODER_PAT=coder-token\n');
  });

  it('stops, keeping the token, when the coder account has no Write role, instead of asking for a new token', async () => {
    answers = [...START, 'acme/api', 'coder-bot'];
    hidden = ['coder-token', 'another-token'];
    host.canPush = false;
    await expect(setup()).rejects.toThrow("The coder's token is kept. Run setup again once that is done");
    expect(printed).toContain('Give the coder account the Write role on this repository');
    expect(hidden).toEqual(['another-token']);
    expect(readFileSync(join(dir, 'env'), 'utf8')).toContain('CODER_PAT=coder-token\n');
  });

  it('proposes the repository config from a clone, with the stack detected and the commands confirmed, and stops for it to be committed', async () => {
    const origin = join(dir, 'origin');
    mkdirSync(origin);
    writeFileSync(join(origin, 'package.json'), JSON.stringify({ name: 'api', devDependencies: { vitest: '^4.0.0' } }));
    const git = (...args: string[]) => execFileSync('git', args, { cwd: origin, env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
    git('init', '--quiet', '--initial-branch', 'main');
    git('add', '.');
    git('commit', '--quiet', '-m', 'start');
    host.remote = origin;
    host.repoConfig = null;

    // Through the accounts, then Enter for every proposed value but the test paths.
    answers = [...START, 'acme/api', 'coder-bot', '', '', 'reviewer-bot', '', '', '', '', 'test/**, src/**/*.test.ts'];
    hidden = ['coder-token', 'reviewer-token'];
    await expect(setup()).rejects.toThrow(`commit it to main of acme/api as .agentsatwork.yml, and run setup again`);
    const proposal = readFileSync(join(dir, 'proposed.agentsatwork.yml'), 'utf8');
    expect(proposal).toContain('stack: node\n');
    expect(proposal).toContain('  build: "npm ci && npm run build"\n');
    expect(proposal).toContain('  test_files: "npx vitest run {files}"\n');
    expect(proposal).toContain('test_paths: ["test/**","src/**/*.test.ts"]\n');
    expect(printed).toContain('Stack, found: node');

    // Asked once: the next run points at the proposal again.
    printed = '';
    await expect(setup()).rejects.toThrow('The proposal is in');
    expect(printed).not.toContain('Stack, found');
  });

  it('puts every role of the copied teampack on the tool the team names, suggesting no model for a tool other than the example teampack\'s', async () => {
    // The account, a tool that is not one, then codex, and each role's model, the first asked twice.
    answers = ['', 'cursor', 'codex', '', 'codex-big', 'codex-small', 'codex-big', 'codex-small', 'codex-big', 'codex-small'];
    await expect(setup({ harnesses: { 'claude-code': claude, codex: tool('codex', true) } })).rejects.toBeInstanceOf(SetupStop);
    expect(printed).toContain('   1) claude-code  (suggested)\n     2) codex\n');
    expect(printed).toContain('"cursor" is not one of claude-code, codex.');
    expect(printed).toMatch(/codex's models:\n {3,}https:\/\/learn\.chatgpt\.com\/docs\/models\n/);
    expect(printed).toContain('   Model for the engineer: ');
    expect(printed).not.toContain('Model for the engineer [');
    const teampack = loadTeampack(join(dir, 'teampack'));
    expect(Object.fromEntries(Object.entries(teampack.roles).map(([name, role]) => [name, `${role.harness} ${role.model}`]))).toEqual({
      engineer: 'codex codex-big',
      reviewer: 'codex codex-small',
      'test-engineer': 'codex codex-big',
      'spec-reviewer': 'codex codex-small',
      interviewer: 'codex codex-big',
      learner: 'codex codex-small',
    });
    // The teampack's comments are kept, and the next run, with the teampack named, asks nothing about it.
    expect(readFileSync(join(dir, 'teampack', 'teampack.yaml'), 'utf8')).toContain('# The example teampack.');
    expect(printed).toContain(' ✓ agent tool        codex: codex 1.0.0\n');
    printed = '';
    await expect(setup({ harnesses: { 'claude-code': claude, codex: tool('codex', true) } })).rejects.toBeInstanceOf(SetupStop);
    expect(printed).not.toContain('Which agent tool');
  });

  it('suggests the example teampack\'s own models for its tool, and asks nothing about a teampack the config already names', async () => {
    answers = [...START];
    await expect(setup()).rejects.toBeInstanceOf(SetupStop);
    const example = loadTeampack(EXAMPLE_TEAMPACK);
    for (const [name, role] of Object.entries(example.roles)) expect(printed).toContain(`Model for the ${name} [${role.model}]: `);

    rmSync(dir, { recursive: true });
    mkdirSync(join(dir, 'home'), { recursive: true });
    writeFileSync(file(), `runtime_user: agentsatwork\nteampack: ${EXAMPLE_TEAMPACK}\n`);
    printed = '';
    answers = [];
    await expect(setup()).rejects.toBeInstanceOf(SetupStop);
    expect(printed).not.toContain('Which agent tool');
    expect(printed).toContain(' ✓ teampack          example version 1, 6 roles\n');
  });

  it('offers to install a missing agent tool with its own installer, as the account, and checks it again', async () => {
    let installed = false;
    let ran: readonly string[] = [];
    const missingClaude: HarnessAdapter = {
      ...claude,
      check: async () => [installed ? pass('Harness', 'claude-code: claude 2.1.325') : fail('Harness', 'claude-code: the claude program is not on the PATH that session_env passes on', 'Install it.')],
    };
    const base = deps({ harnesses: { 'claude-code': missingClaude } });
    const install = (works: boolean) => ({ ...base, io: { ...base.io, runInTerminal: async (argv: readonly string[]) => ((ran = argv), (installed = works), 0) } });

    // An answer that is neither yes nor no is asked again; Enter is yes.
    answers = [...START, 'maybe', ''];
    await expect(runSetup(file(), install(true))).rejects.toBeInstanceOf(SetupStop);
    expect(ran).toEqual(['bash', '-c', 'curl -fsSL https://claude.ai/install.sh | bash']);
    expect(printed).toContain(' Step 4 of 12 · Programs');
    expect(printed.match(/Install claude-code now, with its own installer, as agentsatwork\? \(y\/n\) \[y\]: /g)).toHaveLength(2);
    expect(printed).toContain(' ✓ agent tool        claude-code: claude 2.1.325\n');

    // An installer that ends well, with the program still not found, says where it went.
    installed = false;
    answers = [''];
    await expect(runSetup(file(), install(false))).rejects.toThrow(`claude-code was installed, but claude-code: the claude program is not on the PATH that session_env passes on. The installer puts it in ${join(dir, 'home', '.local', 'bin')}`);
  });

  it('names every missing program in one stop, the agent tool among them, when its install is declined', async () => {
    answers = [...START, 'n'];
    const bare = { ...executor, run: (request: Parameters<Executor['run']>[0], signal?: AbortSignal) => ('shell' in request.command && request.command.shell === 'command -v gh' ? Promise.resolve(result(1)) : executor.run(request, signal)) };
    const stop = setup({ executor: bare, nodeVersion: '22.22.1', harnesses: { 'claude-code': tool('claude-code', false) } });
    await expect(stop).rejects.toThrow('Node 22.22.1 is too old');
    expect(printed).not.toContain(' ✓ programs');
    answers = ['no'];
    await expect(setup({ executor: bare, nodeVersion: '22.22.1', harnesses: { 'claude-code': tool('claude-code', false) } })).rejects.toThrow(
      /gh is not installed[\s\S]*claude-code: the claude-code program is not on the PATH[\s\S]*The engineer, reviewer, test-engineer, spec-reviewer, interviewer, learner roles use it[\s\S]*Run setup again once they are installed\./,
    );
  });

  it('stops on a gh older than 2.48, which has no gh api --slurp, and names GitHub\'s own package', async () => {
    answers = [...START];
    const old = {
      ...executor,
      run: (request: Parameters<Executor['run']>[0], signal?: AbortSignal) =>
        'argv' in request.command && request.command.argv[0] === 'gh' && request.command.argv[1] === '--version'
          ? Promise.resolve(result(0, 'gh version 2.45.0 (2024-03-04)\n'))
          : executor.run(request, signal),
    };
    await expect(setup({ executor: old })).rejects.toThrow(/gh 2\.45\.0 is too old; AgentsAtWork needs gh 2\.48\.0 or newer[\s\S]*GitHub's own apt repository/);
    expect(printed).not.toContain(' ✓ programs');
  });

  it('stops at the service until it runs, with the line that shows its log', async () => {
    answers = [...START, 'acme/api', 'coder-bot', '', '', 'reviewer-bot', 'dana@acme.example', 'dana-acme', ''];
    hidden = ['coder-token', 'reviewer-token', 'good'];
    const stuck = { ...executor, run: (request: Parameters<Executor['run']>[0], signal?: AbortSignal) => ('shell' in request.command && request.command.shell.startsWith('systemctl is-active') ? Promise.resolve(result(3)) : executor.run(request, signal)) };
    await expect(setup({ executor: stuck })).rejects.toThrow('journalctl -u agentsatwork -n 50');
  });
});
