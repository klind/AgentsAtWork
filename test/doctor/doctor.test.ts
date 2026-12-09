import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ForgeError, type ForgeAdapter, type MergeWay, type RepositoryFacts } from '../../src/adapters/forge/forge.js';
import type { HarnessAdapter } from '../../src/adapters/harness/harness.js';
import { nodeStack } from '../../src/adapters/stack/node/node.js';
import type { Config } from '../../src/runtime/config/config.js';
import { fail, pass, render, type CheckLine } from '../../src/runtime/doctor/check.js';
import { runDoctor, type DoctorDeps } from '../../src/runtime/doctor/doctor.js';
import { hostExecutor } from '../../src/runtime/executor/host.js';
import { NotifyError } from '../../src/runtime/notify/notify.js';
import { recordInstalled } from '../../src/runtime/people/people.js';
import { openSqlite } from '../../src/runtime/store/database.js';

const EXAMPLE_TEAMPACK = fileURLToPath(new URL('../../teampacks/example', import.meta.url));

const REPO_CONFIG = `stack: node
base_branch: main
approval: not_required
commands: { build: "npm ci && npm run build", test: "npm test", test_files: "npx vitest run {files}", timeout_min: 10, whole_suite_in_session: true }
test_paths: ["**/*.test.ts"]
migrations: { enabled: false }
coverage: { enabled: false }
protected_paths: []
human_merge_paths: []
required_checks: { source: ruleset }
auto_merge_label: llm-auto-merge
isolation: host
`;

let root: string;
/** What the stand-in code host holds. A test changes it to break one thing. */
let host: {
  login: string | ForgeError;
  reviewerLogin: string | ForgeError;
  facts: RepositoryFacts | ForgeError;
  reviewerFacts: RepositoryFacts | ForgeError;
  repoConfig: string | null;
  required: string[] | ForgeError;
  label: boolean;
  admitted: true | ForgeError;
  reviewerAdmitted: true | ForgeError;
  way: MergeWay | ForgeError;
};
let harnessLines: CheckLine[];
let tokens: string[];
/** Whether a session of one turn works on a login. */
let loginWorks: boolean;

const answer = async <T>(value: T | ForgeError): Promise<T> => {
  if (value instanceof ForgeError) throw value;
  return value;
};
const unused = async (): Promise<never> => {
  throw new Error('doctor only reads');
};

const forge = (token: string): ForgeAdapter => {
  tokens.push(token);
  return {
    id: 'github',
    remoteUrl: () => {
      throw new Error('doctor fetches nothing');
    },
    push: unused,
    branchUrl: () => {
      throw new Error('doctor publishes nothing');
    },
    writtenSince: unused,
    pullRequestText: unused,
    editPullRequest: unused,
    openPullRequest: unused,
    status: unused,
    closePullRequest: unused,
    approvePullRequest: unused,
    failedCheckLog: unused,
    requiredChecks: () => answer(host.required),
    identity: async () => ({ login: await answer(token === 'reviewer-token' ? host.reviewerLogin : host.login), id: 1 }),
    repository: () => answer(token === 'reviewer-token' ? host.reviewerFacts : host.facts),
    admitted: async () => {
      await answer(token === 'reviewer-token' ? host.reviewerAdmitted : host.admitted);
    },
    mergeWay: () => answer(host.way),
    changedFiles: unused,
    comment: unused,
    enableAutoMerge: unused,
    enqueue: unused,
    inMergeQueue: unused,
    reviews: unused,
    replyToReviewComment: unused,
    fileOnBranch: async () => host.repoConfig,
    hasLabel: async () => host.label,
  };
};

const harness: HarnessAdapter = {
  id: 'claude-code',
  capabilities: () => ({ resume: true, sessionId: true, systemPrompt: true, reportsCostUsd: true, reportsTokens: true }),
  check: async () => harnessLines,
  // A person's login is a file named `login` in their folder for the tool.
  login: { kind: 'token', how: '', renewAfterDays: 335, present: (folder) => existsSync(join(folder, 'login')), env: () => ({}), save: () => {} },
  // The session of one turn that tries a login.
  run: async () => ({ sessionId: 's', isError: !loginWorks, turns: 1, resultText: loginWorks ? 'ready' : 'OAuth token has expired' }),
  reconstruct: () => null,
  view: () => ({ steps: [], context: null }),
  interactive: unused,
};

const config = (changes: Partial<Config> = {}): Config => ({
  file: join(root, 'agentsatwork.yaml'),
  secretsFile: join(root, 'env'),
  runtimeUser: 'agentsatwork',
  people: [{ email: 'Dana@acme.example', github: 'dana-acme' }],
  peopleDir: join(root, 'people'),
  runtimeRoot: join(root, 'state'),
  database: { kind: 'sqlite', file: join(root, 'state', 'db.sqlite') },
  dryRun: true,
  maxConcurrentJobs: 2,
  teampack: EXAMPLE_TEAMPACK,
  teampackRepo: null,
  repos: ['acme/api'],
  commandEnv: ['PATH'],
  sessionEnv: ['PATH', 'HOME'],
  forge: { kind: 'github', coder: 'coder-bot', reviewer: 'Reviewer-Bot', coderToken: 'coder-token', reviewerToken: 'reviewer-token' },
  tracker: { kind: 'github' },
  attachments: { maxFiles: 10, maxTotalBytes: 50 * 1024 * 1024, kinds: { png: 10 * 1024 * 1024 } },
  dashboard: { host: '127.0.0.1', port: 5199 },
  telemetry: { enabled: false },
  ...changes,
});

/**
 * The host, except that it has no journalctl: the log check runs only where systemd does, so
 * without this the lines would differ between a Mac and a Linux machine such as the CI runner.
 */
const withoutJournal: DoctorDeps['executor'] = {
  ...hostExecutor,
  run: (request, signal) =>
    'shell' in request.command && request.command.shell === 'command -v journalctl'
      ? Promise.resolve({ exitCode: 1, ended: 'exited' as const, stdout: '', stderr: '', durationMs: 1 })
      : hostExecutor.run(request, signal),
};

const deps = (changes: Partial<DoctorDeps> = {}): DoctorDeps => ({
  executor: withoutJournal,
  harnesses: { 'claude-code': harness },
  stacks: { node: nodeStack },
  forge,
  // git and gh stand in as programs every machine has: the check is `command -v`. The home folder
  // holds a git config with the name and email of the commits.
  environment: { PATH: process.env.PATH, HOME: join(root, 'home') },
  ...changes,
});

const failures = (lines: CheckLine[]) => lines.filter((line) => !line.passed);

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'agentsatwork-doctor-')));
  host = {
    login: 'coder-bot',
    reviewerLogin: 'reviewer-bot',
    facts: { defaultBranch: 'main', canPush: true, autoMergeAllowed: true },
    reviewerFacts: { defaultBranch: 'main', canPush: true },
    repoConfig: REPO_CONFIG,
    required: ['build'],
    label: true,
    admitted: true,
    reviewerAdmitted: true,
    way: { kind: 'auto', method: 'squash' },
  };
  harnessLines = [pass('Harness', 'claude-code: claude 2.1.289'), pass('Harness', 'claude-code: logged in (oauth_token)')];
  tokens = [];
  loginWorks = true;
  mkdirSync(join(root, 'people', 'dana@acme.example', 'claude-code'), { recursive: true });
  writeFileSync(join(root, 'people', 'dana@acme.example', 'claude-code', 'login'), '');
  mkdirSync(join(root, 'home'));
  writeFileSync(join(root, 'home', '.gitconfig'), '[user]\n\tname = coder-bot\n\temail = 1+coder-bot@users.noreply.github.com\n');
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('doctor on the reference samples', () => {
  /** A teampack folder copied from the example, with its samples replaced. */
  const teampackWith = (samples: Record<string, string[]>): string => {
    const dir = join(root, 'teampack');
    cpSync(EXAMPLE_TEAMPACK, dir, { recursive: true });
    rmSync(join(dir, 'samples'), { recursive: true, force: true });
    for (const [name, files] of Object.entries(samples)) {
      mkdirSync(join(dir, 'samples', name), { recursive: true });
      for (const file of files) writeFileSync(join(dir, 'samples', name, file), '{}\n');
    }
    return dir;
  };
  const sampleLines = async (teampack: string) => (await runDoctor(config({ teampack }), deps())).filter((line) => line.found.startsWith('sample') || line.found.startsWith('no reference samples'));

  it('fails a sample of a stack this runtime lacks, and one that does not look like its stack', async () => {
    expect(await sampleLines(teampackWith({ cobol: ['main.cbl'], node: ['README.md'] }))).toMatchObject([
      { passed: false, found: 'sample cobol: this runtime has no stack adapter named cobol' },
      { passed: false, found: expect.stringMatching(/^sample node: .* does not look like a node project$/) },
    ]);
  });

  it('says a teampack without samples parks greenfield jobs, without failing', async () => {
    expect(await sampleLines(teampackWith({}))).toMatchObject([{ passed: true, found: expect.stringContaining('greenfield jobs park until the teampack has one for their stack') }]);
  });
});

describe('doctor on a teampack repository', () => {
  const teampackLines = async (changes: Partial<Config>) => (await runDoctor(config({ teampackRepo: 'acme/teampack', ...changes }), deps())).filter((line) => line.area === 'Teampack');

  it('says start clones a missing folder, and checks that the coder reads the repository', async () => {
    const lines = await teampackLines({ teampack: join(root, 'teampack-clone') });
    expect(lines[0]).toMatchObject({ passed: true, found: `${join(root, 'teampack-clone')} is not there yet: start clones acme/teampack into it` });
    expect(lines.at(-1)).toMatchObject({ found: expect.stringContaining("acme/teampack: the coder's token reads it") });
  });

  it('fails a folder that is not the runtime\'s clone, with how to make room for one', async () => {
    const [line] = await teampackLines({});
    expect(line).toMatchObject({ passed: false, found: `${EXAMPLE_TEAMPACK} is not the runtime's clone of acme/teampack` });
    expect(line!.remedy).toContain('Move the folder away');
  });
});

describe('doctor on the version of gh', () => {
  /** A gh that prints `version` for gh --version. */
  const ghSays = (version: string): DoctorDeps['executor'] => ({
    ...hostExecutor,
    run: (request, signal) =>
      'argv' in request.command && request.command.argv[0] === 'gh' && request.command.argv[1] === '--version'
        ? Promise.resolve({ exitCode: 0, ended: 'exited', stdout: version, stderr: '', durationMs: 5 })
        : hostExecutor.run(request, signal),
  });
  const ghLine = async (version: string) => (await runDoctor(config(), deps({ executor: ghSays(version) }))).find((found) => found.found.startsWith('gh'))!;

  it('fails a gh older than 2.48, which has no gh api --slurp, and names GitHub\'s own package', async () => {
    const line = await ghLine('gh version 2.45.0 (2024-03-04)\nhttps://github.com/cli/cli/releases/tag/v2.45.0\n');
    expect(line).toMatchObject({ passed: false, found: 'gh 2.45.0 is too old; AgentsAtWork needs gh 2.48.0 or newer, for gh api --paginate --slurp' });
    expect(line.remedy).toContain("GitHub's own apt repository");
  });

  it('passes gh 2.48.0 and newer', async () => {
    expect(await ghLine('gh version 2.48.0 (2024-04-17)\n')).toMatchObject({ passed: true, found: 'gh: gh version 2.48.0 (2024-04-17)' });
    expect(await ghLine('gh version 3.0.1 (2027-01-01)\n')).toMatchObject({ passed: true });
  });
});

describe('doctor on reading the service\'s log', () => {
  /** A machine with journalctl, where the account has the given uid and groups. */
  const account = (uid: number, groups: string): DoctorDeps['executor'] => ({
    ...hostExecutor,
    run: (request, signal) => {
      const shell = 'shell' in request.command ? request.command.shell : '';
      const said = (stdout: string) => Promise.resolve({ exitCode: 0, ended: 'exited' as const, stdout, stderr: '', durationMs: 1 });
      if (shell === 'command -v journalctl') return said('/usr/bin/journalctl\n');
      if (shell === 'id -u') return said(`${uid}\n`);
      if (shell === 'id -nG') return said(`${groups}\n`);
      return hostExecutor.run(request, signal);
    },
  });
  const logLine = async (uid: number, groups: string) => (await runDoctor(config(), deps({ executor: account(uid, groups) }))).find((line) => line.area === 'Log');

  it('passes an account in systemd-journal, or root', async () => {
    expect(await logLine(1001, 'agentsatwork systemd-journal')).toMatchObject({ passed: true });
    expect(await logLine(0, 'root')).toMatchObject({ passed: true });
  });

  it('fails an account that may not read it, with the line for root', async () => {
    const line = await logLine(1001, 'agentsatwork');
    expect(line).toMatchObject({ passed: false });
    expect(line!.remedy).toContain('sudo usermod -aG systemd-journal');
  });
});

describe('doctor on a repository that runs its jobs in containers', () => {
  const withDocker = (answers: boolean): DoctorDeps['executor'] => ({
    ...hostExecutor,
    run: (request, signal) =>
      'argv' in request.command && request.command.argv[0] === 'docker'
        ? Promise.resolve({ exitCode: answers ? 0 : 1, ended: 'exited', stdout: answers ? '27.3.1\n' : '', stderr: answers ? '' : 'Cannot connect to the Docker daemon', durationMs: 5 })
        : hostExecutor.run(request, signal),
  });
  const line = async (answers: boolean) => {
    host.repoConfig = REPO_CONFIG.replace('isolation: host\n', 'isolation: container\ncontainer_image: acme/node-agent:24\n');
    return (await runDoctor(config(), deps({ executor: withDocker(answers) }))).find((found) => found.found.includes('isolation container'))!;
  };

  it('says which image, and that Docker answers', async () => {
    expect(await line(true)).toMatchObject({ passed: true, found: 'acme/api: isolation container, image acme/node-agent:24, Docker 27.3.1 answers' });
  });

  it('fails when the Docker daemon does not answer', async () => {
    expect(await line(false)).toMatchObject({ passed: false, found: 'acme/api: isolation container, and the Docker daemon does not answer' });
  });
});

describe('doctor on notifications', () => {
  const notify = { format: 'slack' as const, webhookUrl: 'https://hooks.example.com/x' };
  const line = async (changes: Partial<DoctorDeps>) => (await runDoctor(config({ notify }), deps(changes))).find((found) => found.area === 'Notify')!;

  it('posts nothing without --notify', async () => {
    let posts = 0;
    const counted = () => async () => void posts++;
    expect(await line({ notifier: counted })).toEqual({ area: 'Notify', passed: true, found: 'notifications are on, slack format, NOTIFY_WEBHOOK_URL set; run doctor --notify to post a test one' });
    expect(posts).toBe(0);
  });

  it('posts a test notification with --notify, and says when the webhook refuses it', async () => {
    const sent: unknown[] = [];
    const accepting = () => async (event: unknown) => void sent.push(event);
    expect(await line({ testNotify: true, notifier: accepting })).toMatchObject({ passed: true, found: 'the webhook accepted a test notification in the slack format' });
    expect(sent).toMatchObject([{ about: 'parked', job: { name: 'doctor', repo: 'acme/api' } }]);

    const refusing = () => async () => {
      throw new NotifyError('the webhook answered 404 Not Found');
    };
    expect(await line({ testNotify: true, notifier: refusing })).toMatchObject({ passed: false, found: 'the test notification was not accepted: the webhook answered 404 Not Found' });
  });
});

describe('doctor', () => {
  it('passes every check on a sound setup, and creates nothing', async () => {
    const lines = await runDoctor(config(), deps());

    expect(failures(lines)).toEqual([]);
    expect(lines.map((line) => line.found)).toEqual([
      `runtime root ${join(root, 'state')} (not there yet, start creates it)`,
      'no STOP file',
      `database ${join(root, 'state', 'db.sqlite')} (not there yet, start creates it)`,
      'notifications are off',
      'example version 1: 6 roles, every agent file, skill, and prompt found',
      'sample node: a node project, for greenfield jobs on that stack',
      'command_env: PATH, all set',
      'session_env: PATH, HOME, all set',
      expect.stringMatching(/^git: \//),
      'git commits as coder-bot <1+coder-bot@users.noreply.github.com>',
      expect.stringMatching(/^gh: gh version /),
      'claude-code: claude 2.1.289',
      'Dana@acme.example: claude-code: logged in (oauth_token)',
      'Dana@acme.example: the claude-code login works in a session of one turn',
      'coder: the token of coder-bot, as forge.coder says',
      "reviewer: the token of reviewer-bot, as forge.reviewer says, another account than the coder's",
      'acme/api: reachable, the coder may push, default branch main',
      'acme/api: .agentsatwork.yml is valid, stack node, base branch main',
      'acme/api: the slow-suite check is off, since .agentsatwork.yml has no slow_tests',
      'acme/api: the ruleset of main requires: build',
      'acme/api: auto-merge is allowed, and merges by squash',
      'acme/api: the label llm-auto-merge exists',
      'acme/api: the reviewer has write access, so its approval counts',
    ]);
    expect(tokens).toEqual(['coder-token', 'reviewer-token']);
    expect(existsSync(join(root, 'state'))).toBe(false);
  });

  it('fails when git has no name and email for the commits, naming the coder and its private address', async () => {
    rmSync(join(root, 'home', '.gitconfig'));
    expect(failures(await runDoctor(config(), deps()))).toEqual([
      {
        area: 'Tools',
        passed: false,
        found: 'git has no user.name and user.email for the commits the agents make',
        remedy:
          'As agentsatwork, set them: git config --global user.name "coder-bot" && git config --global user.email "<id>+coder-bot@users.noreply.github.com". The id is the coder account\'s number: gh api users/coder-bot --jq .id. Setup offers this when it is run again.',
      },
    ]);
  });

  it("checks each person's login to each tool the teampack uses, and says when the list is empty", async () => {
    harnessLines = [pass('Harness', 'claude-code: claude 2.1.289'), fail('Harness', 'claude-code: not logged in', 'Run agentsatwork people add <their email>.')];
    const people = [
      { email: 'Dana@acme.example', github: 'dana-acme' },
      { email: 'eli@acme.example', github: 'eli-acme' },
    ];
    expect(failures(await runDoctor(config({ people }), deps()))).toEqual([
      { area: 'People', passed: false, found: 'Dana@acme.example: claude-code: not logged in', remedy: 'Run agentsatwork people add Dana@acme.example.' },
      { area: 'People', passed: false, found: `eli@acme.example: no claude-code login in ${join(root, 'people', 'eli@acme.example', 'claude-code')}`, remedy: 'Add it with agentsatwork people add eli@acme.example.' },
    ]);
    expect(failures(await runDoctor(config({ people: [] }), deps()))).toMatchObject([{ area: 'People', found: `${join(root, 'agentsatwork.yaml')} lists no people, so every issue is refused` }]);
  });

  it('says when a token is due to be renewed and when a session fails on a login, the lines the daily look finds', async () => {
    recordInstalled(join(root, 'people'), 'Dana@acme.example', 'claude-code', new Date('2025-12-01T00:00:00Z'));
    loginWorks = false;
    expect(failures(await runDoctor(config(), deps({ now: () => new Date('2026-11-26T10:00:00Z') })))).toEqual([
      {
        area: 'People',
        passed: false,
        found: 'Dana@acme.example: the claude-code token was installed on 2025-12-01, 360 days ago, past the 335 after which it is renewed before it runs out',
        remedy: 'Ask Dana@acme.example for a new token, and install it with agentsatwork people add Dana@acme.example.',
      },
      {
        area: 'People',
        passed: false,
        found: 'Dana@acme.example: the claude-code login fails in a session of one turn, most likely expired or revoked: OAuth token has expired',
        remedy: 'Ask Dana@acme.example for a new login, and install it with agentsatwork people add Dana@acme.example, which tries it before it replaces the old one.',
      },
    ]);

    // A young token, on a login that works, is one passing line with its date.
    loginWorks = true;
    const lines = await runDoctor(config(), deps({ now: () => new Date('2026-06-01T00:00:00Z') }));
    expect(lines.filter((line) => line.area === 'People')).toEqual([
      { area: 'People', passed: true, found: 'Dana@acme.example: claude-code: logged in (oauth_token)' },
      { area: 'People', passed: true, found: 'Dana@acme.example: the claude-code login works in a session of one turn, installed on 2025-12-01' },
    ]);
  });

  it('looks at an existing database without changing it, and says what start would apply', async () => {
    mkdirSync(join(root, 'state'));
    const file = join(root, 'state', 'db.sqlite');
    await (await openSqlite(file)).destroy();
    const current = (await runDoctor(config(), deps())).find((line) => line.area === 'Storage')!;
    expect(current).toEqual({ area: 'Storage', passed: true, found: `database ${file} opens, schema current` });

    writeFileSync(file, 'not a database');
    const broken = (await runDoctor(config(), deps())).find((line) => line.area === 'Storage')!;
    expect(broken.passed).toBe(false);
    expect(broken.found).toContain(`database ${file} does not open`);
  });

  it('looks at a Postgres database read-only, and never names its user or password', async () => {
    const url = 'postgres://aaw:s3cret@db.internal:5432/agentsatwork';
    const storage = async (migrations: Set<string> | null) =>
      (await runDoctor(config({ database: { kind: 'postgres', url } }), deps({ postgresMigrations: async () => migrations }))).find((line) => line.area === 'Storage')!;
    expect(await storage(null)).toEqual({ area: 'Storage', passed: true, found: 'database postgres db.internal:5432/agentsatwork answers (no tables yet, start creates them)' });
    expect((await storage(new Set(['0001_jobs_ledger_effects']))).found).toContain('; start will apply 0002_sessions');
    const newer = await storage(new Set(['0001_jobs_ledger_effects', '9999_future']));
    expect(newer).toMatchObject({ passed: false, found: 'database postgres db.internal:5432/agentsatwork was written by a newer version: it has 9999_future' });
    expect(JSON.stringify(newer)).not.toContain('s3cret');
  });

  it('names what is wrong on this machine, each with its remedy', async () => {
    mkdirSync(join(root, 'state'));
    writeFileSync(join(root, 'state', 'STOP'), '');
    harnessLines = [fail('Harness', 'claude-code: not logged in', 'Run "claude auth login".')];
    const lines = await runDoctor(
      config({ teampack: join(root, 'no-teampack'), commandEnv: ['PATH', 'NPM_TOKEN'], database: { kind: 'postgres', url: 'postgres://db/aaw' } }),
      deps({ environment: { PATH: '/nonexistent', HOME: '/home/op' }, postgresMigrations: async () => Promise.reject(new Error('connect ECONNREFUSED')) }),
    );

    expect(failures(lines).map((line) => line.found)).toEqual([
      `the STOP file is present: ${join(root, 'state', 'STOP')}`,
      'database postgres db/aaw does not answer: connect ECONNREFUSED',
      expect.stringContaining(`no teampack at ${join(root, 'no-teampack', 'teampack.yaml')}`),
      expect.stringContaining('command_env lists NPM_TOKEN, not set in the environment'),
      "gh is not on the runtime's own PATH",
    ]);
    expect(failures(lines).every((line) => line.remedy !== undefined && line.remedy !== '')).toBe(true);
    // Without a teampack nobody knows which agent tools to ask, and without command_env, where git would be found.
    expect(lines.some((line) => line.area === 'Harness')).toBe(false);
  });

  it('reports an agent tool that is not installed once, and asks nobody about their login to it', async () => {
    harnessLines = [fail('Harness', 'claude-code: the claude program is not on the PATH that session_env passes on', 'Install Claude Code.')];
    expect(failures(await runDoctor(config(), deps()))).toEqual([{ area: 'Harness', passed: false, found: 'claude-code: the claude program is not on the PATH that session_env passes on', remedy: 'Install Claude Code.' }]);
  });

  it('stops at the identity when there is no coder token, or the code host refuses it', async () => {
    const without = await runDoctor(config({ forge: { kind: 'github', coder: 'coder-bot', reviewer: 'reviewer-bot' } }), deps());
    expect(failures(without)).toMatchObject([{ area: 'Identities', found: `coder: ${join(root, 'env')} has no CODER_PAT` }]);
    expect(tokens).toEqual([]);

    host.login = new ForgeError('gh api user failed: gh: Bad credentials (HTTP 401)');
    const refused = await runDoctor(config(), deps());
    expect(failures(refused)).toMatchObject([{ area: 'Identities', found: 'coder: the token was refused: gh api user failed: gh: Bad credentials (HTTP 401)' }]);
    expect(refused.some((line) => line.area === 'Code host')).toBe(false);
  });

  it('fails a token of another account than the config names, and goes on with the checks', async () => {
    host.login = 'someone-else';
    host.reviewerLogin = 'other-reviewer';
    const wrong = failures(await runDoctor(config(), deps()));
    expect(wrong).toMatchObject([
      { area: 'Identities', found: 'coder: the token is of someone-else, and forge.coder says coder-bot' },
      { area: 'Identities', found: 'reviewer: the token is of other-reviewer, and forge.reviewer says Reviewer-Bot' },
    ]);
    expect(wrong[0]!.remedy).toContain(`Correct forge.coder in ${join(root, 'agentsatwork.yaml')}`);
    expect(wrong[1]!.remedy).toContain('REVIEWER_PAT');
  });

  it('wants a reviewer token of a second account, with write access to every repository', async () => {
    const without = failures(await runDoctor(config({ forge: { kind: 'github', coder: 'coder-bot', reviewer: 'reviewer-bot', coderToken: 'coder-token' } }), deps()));
    expect(without).toMatchObject([{ area: 'Identities', found: `reviewer: ${join(root, 'env')} has no REVIEWER_PAT` }]);

    host.reviewerLogin = 'coder-bot';
    const same = failures(await runDoctor(config(), deps()));
    expect(same).toMatchObject([{ area: 'Identities', found: "reviewer: the token is of coder-bot, the coder's own account" }]);
    expect(same[0]!.remedy).toContain('cannot approve it');

    host.reviewerLogin = new ForgeError('gh api user failed: gh: Bad credentials (HTTP 401)');
    expect(failures(await runDoctor(config(), deps()))).toMatchObject([{ found: 'reviewer: the token was refused: gh api user failed: gh: Bad credentials (HTTP 401)' }]);

    host.reviewerLogin = 'reviewer-bot';
    host.reviewerFacts = { defaultBranch: 'main', canPush: false };
    expect(failures(await runDoctor(config(), deps()))).toMatchObject([{ area: 'Code host', found: 'acme/api: the reviewer has no write access, so its approval would not count' }]);

    host.reviewerFacts = new ForgeError('gh api repos/acme/api failed: gh: Not Found (HTTP 404)');
    expect(failures(await runDoctor(config(), deps()))).toMatchObject([{ found: "acme/api: not reachable with the reviewer's token: gh api repos/acme/api failed: gh: Not Found (HTTP 404)" }]);
  });

  it('finds a token that reads only what anyone may read, as one waiting for its organization to approve it', async () => {
    const pending = new ForgeError('gh api repos/acme/api/collaborators?per_page=1 failed: gh: Resource not accessible by personal access token (HTTP 403)');
    host.reviewerAdmitted = pending;
    const reviewer = failures(await runDoctor(config(), deps()));
    expect(reviewer).toMatchObject([{ area: 'Code host', found: `acme/api: the reviewer's token reads only what anyone may read: ${pending.message}` }]);
    expect(reviewer[0]!.remedy).toContain('Pending requests');

    host.reviewerAdmitted = true;
    host.admitted = pending;
    expect(failures(await runDoctor(config(), deps()))).toMatchObject([{ found: `acme/api: the coder's token reads only what anyone may read: ${pending.message}` }]);
  });

  it('names what a repository lacks on the code host', async () => {
    host.facts = { defaultBranch: 'main', canPush: false, autoMergeAllowed: false };
    host.required = [];
    host.label = false;
    expect(failures(await runDoctor(config(), deps())).map((line) => line.found)).toEqual([
      "acme/api: reachable, but the coder's token may not push",
      'acme/api: no ruleset requires a check on main',
      'acme/api: auto-merge is not allowed, and main has no merge queue',
      'acme/api: no label llm-auto-merge',
    ]);
    // Quoted, since a label's name may hold a space or a colon, as `aaw: auto-merge` does.
    expect(failures(await runDoctor(config(), deps())).at(-1)?.remedy).toBe("Create it: gh label create 'llm-auto-merge' --repo acme/api");

    // A merge queue takes the merges, so auto-merge is not needed.
    host.way = { kind: 'queue' };
    const queued = await runDoctor(config(), deps());
    expect(queued.map((line) => line.found)).toContain('acme/api: main takes merges through its merge queue');
    expect(failures(queued).map((line) => line.found)).not.toContain('acme/api: auto-merge is not allowed, and main has no merge queue');
    host.way = { kind: 'auto', method: 'squash' };

    // A private repository on a free account: the ruleset cannot even be read.
    host.facts = { defaultBranch: 'main', canPush: true };
    host.required = new ForgeError('gh api failed: Upgrade to GitHub Pro or make this repository public to enable this feature. (HTTP 403)');
    host.label = true;
    const free = failures(await runDoctor(config(), deps()));
    expect(free.map((line) => line.found)).toEqual([
      'acme/api: the ruleset of main could not be read: gh api failed: Upgrade to GitHub Pro or make this repository public to enable this feature. (HTTP 403)',
      'acme/api: the code host does not say whether auto-merge is allowed',
    ]);
    expect(free[0]!.remedy).toContain('required_checks: { source: list, names: [...] }');
  });

  it('says which step the slow-suite check times when the repository writes slow_tests', async () => {
    host.repoConfig = `${REPO_CONFIG}slow_tests: { step: Run tests, ceiling_seconds: 480, trend_percent: 25, min_rise_seconds: 45, max_trend_findings: 3 }\n`;
    const lines = await runDoctor(config(), deps());
    expect(failures(lines)).toEqual([]);
    expect(lines.find((line) => line.found.includes('slow-suite'))).toEqual({ area: 'Repo config', passed: true, found: 'acme/api: the slow-suite check times the step "Run tests", at most 480 seconds' });
  });

  it('checks every repository of the allow list, and takes required checks written as a list', async () => {
    host.repoConfig = REPO_CONFIG.replace('{ source: ruleset }', '{ source: list, names: [build, lint] }');
    host.required = new ForgeError('the ruleset is not asked for');
    const lines = await runDoctor(config({ repos: ['acme/api', 'acme/web'] }), deps());
    expect(failures(lines)).toEqual([]);
    expect(lines.filter((line) => line.found.includes('required checks')).map((line) => line.found)).toEqual([
      'acme/api: required checks from the list in .agentsatwork.yml: build, lint',
      'acme/web: required checks from the list in .agentsatwork.yml: build, lint',
    ]);
  });

  it('names a repository that cannot be reached, has no repo config, or has one that is wrong', async () => {
    host.repoConfig = null;
    expect(failures(await runDoctor(config(), deps()))).toMatchObject([{ area: 'Repo config', found: 'acme/api: no .agentsatwork.yml on main' }]);

    host.repoConfig = REPO_CONFIG.replace('stack: node', 'stack: cobol').replace('isolation: host\n', '');
    const wrong = failures(await runDoctor(config(), deps()));
    expect(wrong).toHaveLength(1);
    expect(wrong[0]!.found).toContain('isolation');

    host.repoConfig = REPO_CONFIG.replace('stack: node', 'stack: cobol');
    expect(failures(await runDoctor(config(), deps()))[0]).toMatchObject({ found: 'acme/api: stack cobol, and this runtime has no such stack adapter', remedy: 'Use one of: node.' });

    host.facts = new ForgeError('gh api repos/acme/api failed: gh: Not Found (HTTP 404)');
    expect(failures(await runDoctor(config(), deps()))).toMatchObject([{ area: 'Code host', found: 'acme/api: not reachable: gh api repos/acme/api failed: gh: Not Found (HTTP 404)' }]);
  });

  it('prints one line per check, with the remedy under each failure', () => {
    const text = render([pass('Teampack', 'example version 1'), fail('Code host', 'acme/api: no label llm-auto-merge', 'Create it.')]);
    expect(text).toBe('ok    Teampack   example version 1\nFAIL  Code host  acme/api: no label llm-auto-merge\n                 fix: Create it.\n');
  });
});
