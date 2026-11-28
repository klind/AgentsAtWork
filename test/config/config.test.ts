import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConfigNotFoundError, loadConfig, parseConfig } from '../../src/runtime/config/config.js';
import { EnvFileError, parseEnv } from '../../src/runtime/config/env-file.js';
import { ConfigError } from '../../src/runtime/config/reader.js';

const FILE = '/etc/agentsatwork/agentsatwork.yaml';

/** Every required setting, one block per top-level key. */
const SETTINGS: Record<string, string> = {
  secrets_file: 'secrets_file: ~/.config/agentsatwork/env',
  runtime_user: 'runtime_user: agentsatwork',
  people: 'people:\n  - { email: Dana@acme.example, github: dana-acme }',
  runtime_root: 'runtime_root: ~/agentsatwork',
  database: 'database: sqlite',
  dry_run: 'dry_run: true',
  max_concurrent_jobs: 'max_concurrent_jobs: 2',
  teampack: 'teampack: ./teampacks/example',
  teampack_repo: 'teampack_repo: none',
  teampack_learning: 'teampack_learning: { enabled: false }',
  repos: 'repos:\n  - acme/api',
  command_env: 'command_env: [PATH, HOME]',
  session_env: 'session_env: [PATH, HOME]',
  forge: 'forge: { kind: github, coder: coder-bot, reviewer: reviewer-bot }',
  tracker: 'tracker: { kind: github }',
  attachments: 'attachments: { max_files: 10, max_total_mb: 50, kinds: { png: 10, pdf: 20 } }',
  notify: 'notify: { enabled: false }',
  dashboard: 'dashboard: { bind: "127.0.0.1:5199" }',
  telemetry: 'telemetry: { enabled: false }',
};

/** The complete config with some top-level blocks replaced, added, or (with null) left out. */
function yaml(changes: Record<string, string | null> = {}): string {
  const blocks = { ...SETTINGS, ...changes };
  return `${Object.values(blocks)
    .filter((block) => block !== null)
    .join('\n')}\n`;
}

const MINIMAL = yaml();

/** Validate without touching the disk: `secrets` stands in for what the env file holds. */
function parse(text: string, secrets: Record<string, string> = {}) {
  return parseConfig(text, FILE, () => secrets);
}

function problems(text: string, secrets: Record<string, string> = {}) {
  try {
    parse(text, secrets);
  } catch (error) {
    if (error instanceof ConfigError) return error.problems;
    throw error;
  }
  throw new Error('expected the config to be rejected');
}

describe('a valid config', () => {
  it('reads the smallest complete config', () => {
    expect(parse(MINIMAL)).toEqual({
      file: FILE,
      secretsFile: join(homedir(), '.config', 'agentsatwork', 'env'),
      runtimeUser: 'agentsatwork',
      people: [{ email: 'Dana@acme.example', github: 'dana-acme' }],
      peopleDir: join(homedir(), '.config', 'agentsatwork', 'people'),
      runtimeRoot: join(homedir(), 'agentsatwork'),
      database: { kind: 'sqlite', file: join(homedir(), 'agentsatwork', 'db.sqlite') },
      dryRun: true,
      maxConcurrentJobs: 2,
      teampack: '/etc/agentsatwork/teampacks/example',
      teampackRepo: null,
      repos: ['acme/api'],
      commandEnv: ['PATH', 'HOME'],
      sessionEnv: ['PATH', 'HOME'],
      forge: { kind: 'github', coder: 'coder-bot', reviewer: 'reviewer-bot' },
      dashboard: { host: '127.0.0.1', port: 5199 },
      telemetry: { enabled: false },
      tracker: { kind: 'github' },
      attachments: { maxFiles: 10, maxTotalBytes: 50 * 1024 * 1024, kinds: { png: 10 * 1024 * 1024, pdf: 20 * 1024 * 1024 } },
    });
  });

  it('wants the attachments an issue may have written out, with each kind a lower-case extension and a size', () => {
    expect(parse(yaml({ attachments: 'attachments: { max_files: 1, max_total_mb: 0.5, kinds: { txt: 0.25 } }' })).attachments).toEqual({
      maxFiles: 1,
      maxTotalBytes: 512 * 1024,
      kinds: { txt: 256 * 1024 },
    });
    expect(problems(yaml({ attachments: null })).map((p) => `${p.path}: ${p.message}`)).toEqual(['attachments: is required']);
    expect(problems(yaml({ attachments: 'attachments: {}' })).map((p) => `${p.path}: ${p.message}`)).toEqual([
      'attachments.max_files: is required',
      'attachments.max_total_mb: is required',
      'attachments.kinds: is required',
    ]);
    expect(problems(yaml({ attachments: 'attachments: { max_files: 0, max_total_mb: 0, kinds: { .PNG: 10, pdf: big, md: 0 } }' })).map((p) => `${p.path}: ${p.message}`)).toEqual([
      'attachments.max_files: must be at least 1',
      'attachments.max_total_mb: must be more than 0',
      'attachments.kinds..PNG: expected a file extension in lower case without the dot, such as png',
      'attachments.kinds.pdf: expected a number',
      'attachments.kinds.md: must be more than 0',
    ]);
    expect(problems(yaml({ attachments: 'attachments: { max_files: 1, max_total_mb: 1, kinds: {} }' })).map((p) => `${p.path}: ${p.message}`)).toEqual([
      'attachments.kinds: list at least one file extension, such as png: 10',
    ]);
  });

  it('accepts an empty command_env, but wants it written, with real variable names, each once', () => {
    expect(parse(yaml({ command_env: 'command_env: []' })).commandEnv).toEqual([]);
    expect(problems(yaml({ command_env: null })).map((p) => `${p.path}: ${p.message}`)).toEqual(['command_env: is required']);
    expect(problems(yaml({ command_env: 'command_env: [PATH, "NPM TOKEN", PATH]' })).map((p) => `${p.path}: ${p.message}`)).toEqual([
      'command_env: PATH is listed twice',
      'command_env: "NPM TOKEN" is not the name of an environment variable',
    ]);
    expect(problems(yaml({ session_env: null })).map((p) => `${p.path}: ${p.message}`)).toEqual(['session_env: is required']);
    expect(parse(yaml({ session_env: 'session_env: [PATH, HOME, ANTHROPIC_API_KEY]' })).sessionEnv).toEqual(['PATH', 'HOME', 'ANTHROPIC_API_KEY']);
  });

  it('refuses to pass a gh or git login on to a session, and leaves it to the build', () => {
    expect(problems(yaml({ session_env: 'session_env: [PATH, GH_TOKEN, GH_CONFIG_DIR, SSH_AUTH_SOCK]' })).map((p) => `${p.path}: ${p.message}`)).toEqual([
      'session_env: GH_TOKEN would give an agent a login to the code host; the runtime keeps every gh and git login away from sessions',
      'session_env: GH_CONFIG_DIR would give an agent a login to the code host; the runtime keeps every gh and git login away from sessions',
      'session_env: SSH_AUTH_SOCK would give an agent a login to the code host; the runtime keeps every gh and git login away from sessions',
    ]);
    expect(parse(yaml({ command_env: 'command_env: [PATH, GH_TOKEN]' })).commandEnv).toEqual(['PATH', 'GH_TOKEN']);
  });

  it('wants runtime_user written, as the name of an account', () => {
    expect(problems(yaml({ runtime_user: null })).map((p) => `${p.path}: ${p.message}`)).toEqual(['runtime_user: is required']);
    expect(problems(yaml({ runtime_user: 'runtime_user: "Agents At Work"' })).map((p) => `${p.path}: ${p.message}`)).toEqual([
      'runtime_user: "Agents At Work" is not the name of an account on this machine',
    ]);
    expect(parse(yaml({ runtime_user: 'runtime_user: svc-agents' })).runtimeUser).toBe('svc-agents');
  });

  it('wants the people list written, each person once by email and by login, and none of the pipeline accounts', () => {
    expect(parse(yaml({ people: 'people: []' })).people).toEqual([]);
    expect(problems(yaml({ people: null })).map((p) => `${p.path}: ${p.message}`)).toEqual(['people: is required']);
    expect(
      problems(
        yaml({
          people: [
            'people:',
            '  - { email: dana@acme.example, github: dana-acme }',
            '  - { email: DANA@acme.example, github: other }',
            '  - { email: not-an-email, github: Dana-Acme }',
            '  - { email: bot@acme.example, github: Coder-Bot }',
            '  - { email: x@acme.example }',
            '  - { email: y@acme.example, github: y, gitlab: y }',
          ].join('\n'),
        }),
      ).map((p) => `${p.path}: ${p.message}`),
    ).toEqual([
      'people[1].email: DANA@acme.example is listed twice',
      'people[2].email: "not-an-email" is not an email address',
      'people[2].github: Dana-Acme is listed twice',
      "people[3].github: Coder-Bot is one of the pipeline's own accounts; list the people who open issues, each with their own GitHub login",
      'people[4].github: is required',
      'people[5].gitlab: unknown setting. Did you mean "github"?',
    ]);
  });

  it("refuses to list a person's login variable under session_env: it comes from the job's person", () => {
    expect(problems(yaml({ session_env: 'session_env: [PATH, CLAUDE_CODE_OAUTH_TOKEN, CODEX_HOME]' })).map((p) => `${p.path}: ${p.message}`)).toEqual([
      'session_env: CLAUDE_CODE_OAUTH_TOKEN comes from the login folder of the person whose job it is; add a person\'s logins with agentsatwork people add <email>',
      'session_env: CODEX_HOME comes from the login folder of the person whose job it is; add a person\'s logins with agentsatwork people add <email>',
    ]);
  });

  it('accepts the example file shipped in the repository', async () => {
    const example = await readFile(new URL('../../agentsatwork.example.yaml', import.meta.url), 'utf8');
    expect(parse(example)).toMatchObject({ dryRun: true, repos: ['acme/api'], dashboard: { host: '127.0.0.1', port: 5199 } });
  });

  it('reads the full example from the design brief', () => {
    const config = parse(
      `
secrets_file: ~/.config/agentsatwork/env
runtime_user: agentsatwork
people:
  - { email: dana@acme.example, github: dana-acme }
runtime_root: ~/agentsatwork
database: sqlite            # or postgres://...
dry_run: true
max_concurrent_jobs: 2
teampack: ./teampacks/example
teampack_repo: none
teampack_learning: { enabled: false }
repos:                      # allow list
  - acme/api
  - Acme/Web
command_env: [PATH, HOME, NPM_TOKEN]
session_env: [PATH, HOME]
forge: { kind: github, coder: agentsatwork-bot, reviewer: agentsatwork-reviewer }
tracker: { kind: github }
attachments: { max_files: 10, max_total_mb: 50, kinds: { png: 10 } }
notify:  { enabled: true, format: slack }
dashboard:
  bind: 127.0.0.1:5199
telemetry: { enabled: false }
`,
      { NOTIFY_WEBHOOK_URL: 'https://hooks.slack.com/services/T0/B0/x' },
    );
    // Kept exactly as written: a spec must name the repo with the same casing.
    expect(config.repos).toEqual(['acme/api', 'Acme/Web']);
    expect(config.tracker).toEqual({ kind: 'github' });
    expect(config.notify).toEqual({ format: 'slack', webhookUrl: 'https://hooks.slack.com/services/T0/B0/x' });
  });

  it('resolves relative paths against the config file, not the working directory', () => {
    const config = parse(yaml({ runtime_root: 'runtime_root: ../state', secrets_file: 'secrets_file: env' }));
    expect(config.secretsFile).toBe('/etc/agentsatwork/env');
    expect(config.runtimeRoot).toBe('/etc/state');
    expect(config.database).toEqual({ kind: 'sqlite', file: '/etc/state/db.sqlite' });
  });

  it('takes settings from the file only: nothing in the env file overrides one', () => {
    const config = parse(MINIMAL, {
      AGENTSATWORK_DRY_RUN: 'false',
      AGENTSATWORK_MAX_CONCURRENT_JOBS: '5',
      AGENTSATWORK_DATABASE: 'postgres://db.internal/agentsatwork',
      AGENTSATWORK_DASHBOARD_BIND: '127.0.0.1:9000',
    });
    expect(config.dryRun).toBe(true);
    expect(config.maxConcurrentJobs).toBe(2);
    expect(config.database.kind).toBe('sqlite');
    expect(config.dashboard.port).toBe(5199);
  });
});

describe('a wrong config refuses to start', () => {
  it('rejects a misspelled key and says what was probably meant, with the line', () => {
    expect(problems(`${MINIMAL}max_concurent_jobs: 4\n`)).toEqual([
      { path: 'max_concurent_jobs', message: 'unknown setting. Did you mean "max_concurrent_jobs"?', line: 22, column: 1 },
    ]);
  });

  it('reads the teampack repository and the learning job, and checks each part of the weekly time', () => {
    const on = 'teampack_learning: { enabled: true, person: dana@acme.example, weekly: { day: monday, time: "06:00", zone: Europe/Copenhagen } }';
    const config = parse(yaml({ teampack_repo: 'teampack_repo: acme/teampack', teampack_learning: on }));
    expect(config.teampackRepo).toBe('acme/teampack');
    // The email as the people list writes it.
    expect(config.teampackLearning).toEqual({ person: 'Dana@acme.example', weekly: { day: 'monday', time: '06:00', zone: 'Europe/Copenhagen' } });
    expect(parse(MINIMAL).teampackLearning).toBeUndefined();

    const said = (changes: Record<string, string>) => problems(yaml(changes)).map((p) => `${p.path}: ${p.message}`);
    expect(said({ teampack_repo: 'teampack_repo: just-a-name' })).toEqual(['teampack_repo: expected none, or the teampack\'s repository as owner/name, got "just-a-name"']);
    expect(said({ teampack_learning: on })).toEqual([
      "teampack_learning.enabled: the teampack learning job opens its pull requests in the teampack's repository; set teampack_repo to it, or set enabled: false",
    ]);
    expect(said({ teampack_repo: 'teampack_repo: acme/teampack', teampack_learning: 'teampack_learning: { enabled: true }' })).toEqual([
      'teampack_learning.person: is required',
      'teampack_learning.weekly: is required',
    ]);
    expect(
      said({
        teampack_repo: 'teampack_repo: acme/teampack',
        teampack_learning: 'teampack_learning: { enabled: true, person: kim@acme.example, weekly: { day: someday, time: "6am", zone: Mars/Olympus } }',
      }),
    ).toEqual([
      'teampack_learning.weekly.day: expected one of: monday, tuesday, wednesday, thursday, friday, saturday, sunday',
      'teampack_learning.weekly.time: expected a time of day as HH:MM, such as "06:00", got "6am"',
      'teampack_learning.weekly.zone: "Mars/Olympus" is not a time zone; write one such as Europe/Copenhagen or UTC',
    ]);
    expect(
      said({
        teampack_repo: 'teampack_repo: acme/teampack',
        teampack_learning: 'teampack_learning: { enabled: true, person: kim@acme.example, weekly: { day: monday, time: "06:00", zone: UTC } }',
      }),
    ).toEqual(["teampack_learning.person: kim@acme.example is not on the people list; its session runs on that person's agent login, so add them with agentsatwork people add <email>"]);
  });

  it('wants an optional feature written out as on or off, and complete when on', () => {
    const found = problems(yaml({ notify: 'notify: { enabled: true }' }), { NOTIFY_WEBHOOK_URL: 'https://hooks.example.com/x' });
    expect(found.map((p) => `${p.path}: ${p.message}`)).toEqual(['notify.format: is required']);
  });

  it('wants the tracker named, and refuses to turn it off: every job comes from an issue', () => {
    expect(problems(yaml({ tracker: 'tracker: {}' })).map((p) => `${p.path}: ${p.message}`)).toEqual(['tracker.kind: is required']);
    expect(problems(yaml({ tracker: 'tracker: { enabled: false }' })).map((p) => `${p.path}: ${p.message}`)).toEqual([
      'tracker.enabled: is gone: every job comes from an issue since the inbox was dropped, so the tracker is always on. Remove the line, and write kind: github',
      'tracker.kind: is required',
    ]);
  });

  it('takes the Postgres connection string from the env file, and only there', () => {
    const postgres = yaml({ database: 'database: postgres' });
    expect(parse(postgres, { DATABASE_URL: 'postgres://aaw:pw@db.internal/agentsatwork' }).database).toEqual({ kind: 'postgres', url: 'postgres://aaw:pw@db.internal/agentsatwork' });
    expect(problems(postgres).map((p) => `${p.path}: ${p.message}`)).toEqual(['database: is postgres, and the env file has no DATABASE_URL; add the postgres:// connection string there']);
    expect(problems(postgres, { DATABASE_URL: 'mysql://x' }).map((p) => p.message)).toEqual(['DATABASE_URL in the env file is not a postgres:// connection string']);
    expect(problems(yaml({ database: 'database: postgres://aaw:pw@db/agentsatwork' })).map((p) => p.message)).toEqual([
      'a connection string belongs in the env file as DATABASE_URL, never in this file; write database: postgres here',
    ]);
  });

  it('wants the webhook of notifications that are on in the env file, and only there', () => {
    const on = 'notify: { enabled: true, format: generic }';
    expect(problems(yaml({ notify: on })).map((p) => `${p.path}: ${p.message}`)).toEqual([
      'notify.enabled: notifications are on, and the env file has no NOTIFY_WEBHOOK_URL; add it there, or set enabled: false',
    ]);
    expect(problems(yaml({ notify: on }), { NOTIFY_WEBHOOK_URL: 'hooks.example.com/x' }).map((p) => p.message)).toEqual([
      'NOTIFY_WEBHOOK_URL in the env file is not an http or https address',
    ]);
    const written = problems(yaml({ notify: 'notify: { enabled: true, format: generic, webhook_url: "https://x" }' }), { NOTIFY_WEBHOOK_URL: 'https://x' });
    expect(written.map((p) => `${p.path}: ${p.message}`)).toEqual(['notify.webhook_url: belongs in the env file as NOTIFY_WEBHOOK_URL, never in this file']);
  });

  it('refuses the tracker settings that are gone: issues go to the coder, and say how they do in comments', () => {
    const found = problems(yaml({ tracker: 'tracker: { kind: github, project: "acme/1", assignee: bot }' }));
    expect(found.map((p) => p.path)).toEqual(['tracker.project', 'tracker.assignee']);
  });

  it('still checks what is written inside a feature that is off', () => {
    const found = problems(yaml({ notify: 'notify: { enabled: false, fromat: slack }' }));
    expect(found.map((p) => `${p.path}: ${p.message}`)).toEqual(['notify.fromat: unknown setting. Did you mean "format"?']);
  });

  it('has no defaults: every setting left out is named', () => {
    expect(problems('repos:\n  - acme/api\n').map((p) => `${p.path}: ${p.message}`)).toEqual([
      'secrets_file: is required',
      'runtime_user: is required',
      'runtime_root: is required',
      'database: is required',
      'dry_run: is required',
      'max_concurrent_jobs: is required',
      'teampack: is required',
      'teampack_repo: is required',
      'command_env: is required',
      'session_env: is required',
      'forge.kind: is required',
      'tracker.kind: is required',
      'attachments: is required',
      'dashboard.bind: is required',
      'telemetry.enabled: is required',
      'people: is required',
      'notify.enabled: is required',
      'teampack_learning.enabled: is required',
    ]);
  });

  it('requires the settings inside a section that is present but empty', () => {
    const found = problems(yaml({ forge: 'forge: {}', dashboard: 'dashboard: {}', telemetry: 'telemetry: {}', notify: 'notify: {}' }));
    expect(found.map((p) => `${p.path}: ${p.message}`)).toEqual([
      'forge.kind: is required',
      'forge.coder: is required',
      'forge.reviewer: is required',
      'dashboard.bind: is required',
      'telemetry.enabled: is required',
      'notify.enabled: is required',
    ]);
  });

  it('reports every problem at once', () => {
    const found = problems(`
dry_run: "yes"
max_concurrent_jobs: 0
database: mysql://nope
repos:
  - not-a-repo
  - acme/api
dashboard: { bind: nonsense }
`);
    expect(found.map((p) => `${p.path}: ${p.message}`)).toEqual([
      'secrets_file: is required',
      'runtime_user: is required',
      'runtime_root: is required',
      'teampack: is required',
      'database: expected "sqlite" or "postgres"',
      'dry_run: expected true or false',
      'max_concurrent_jobs: must be at least 1',
      'teampack_repo: is required',
      'repos: expected owner/name, got "not-a-repo"',
      'command_env: is required',
      'session_env: is required',
      'forge.kind: is required',
      'tracker.kind: is required',
      'attachments: is required',
      'dashboard.bind: expected host:port, for example 127.0.0.1:5199',
      'telemetry.enabled: is required',
      'people: is required',
      'notify.enabled: is required',
      'teampack_learning.enabled: is required',
    ]);
  });

  it("wants the pipeline's two accounts by their names on the code host, and two different ones", () => {
    const found = problems(yaml({ forge: 'forge: { kind: github, coder: "-bot", reviewer: "Coder-Bot " }' }));
    expect(found.map((p) => `${p.path}: ${p.message}`)).toEqual([
      'forge.coder: "-bot" is not the name of a GitHub account',
      'forge.reviewer: "Coder-Bot " is not the name of a GitHub account',
    ]);
    expect(problems(yaml({ forge: 'forge: { kind: github, coder: coder-bot, reviewer: Coder-Bot }' })).map((p) => `${p.path}: ${p.message}`)).toEqual([
      'forge.reviewer: must be another account than the coder, since the author of a pull request cannot approve it',
    ]);
  });

  it('rejects an empty allow list, which would otherwise start and then reject every spec', () => {
    expect(problems(yaml({ repos: 'repos: []' })).map((p) => p.message)).toEqual([
      'list at least one repository, as owner/name',
    ]);
  });

  it('wants the allow list as a plain list, each repository once', () => {
    // Nothing about a repository is configured here: its base branch lives in its own .agentsatwork.yml.
    expect(problems(yaml({ repos: 'repos:\n  acme/api: { base_branch: main }' })).map((p) => p.message)).toEqual([
      'expected a list of text values',
    ]);
    expect(problems(yaml({ repos: 'repos: [acme/api, acme/api]' })).map((p) => p.message)).toEqual([
      'acme/api is listed twice',
      'acme/api is listed twice',
    ]);
  });

  it('reports YAML syntax errors with their position', () => {
    const [problem] = problems('teampack: [unclosed\n');
    expect(problem).toMatchObject({ path: '(file)', line: expect.any(Number) });
  });
});

describe('the dashboard address', () => {
  const exposed = yaml({ dashboard: 'dashboard: { bind: "0.0.0.0:5199" }' });

  it('refuses any address beyond this machine without an access token', () => {
    expect(problems(exposed)[0]!.message).toContain('set DASHBOARD_TOKEN');
  });

  it('accepts it once the token is among the secrets', () => {
    const config = parse(exposed, { DASHBOARD_TOKEN: 's3cret' });
    expect(config.dashboard).toEqual({ host: '0.0.0.0', port: 5199, accessToken: 's3cret' });
  });

  it('refuses a token written into the config file', () => {
    const found = problems(yaml({ dashboard: 'dashboard: { bind: "127.0.0.1:5199", access_token: oops }' }));
    expect(found[0]!.message).toContain('belongs in the env file');
  });
});

describe('finding and loading', () => {
  let dir: string;

  /** A config whose secrets file is `env` in its own folder, so nothing outside `dir` is read. */
  const local = (changes: Record<string, string | null> = {}) => yaml({ secrets_file: 'secrets_file: env', ...changes });
  const exposed = { dashboard: 'dashboard: { bind: "0.0.0.0:80" }' };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'agentsatwork-config-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('loads agentsatwork.yaml from the working directory, with secrets from the file it names', async () => {
    await writeFile(join(dir, 'agentsatwork.yaml'), local(exposed));
    await writeFile(join(dir, 'env'), '# secrets\nDASHBOARD_TOKEN = from-file\n', { mode: 0o600 });

    const config = await loadConfig({ cwd: dir });
    expect(config.file).toBe(join(dir, 'agentsatwork.yaml'));
    expect(config.secretsFile).toBe(join(dir, 'env'));
    expect(config.dashboard.accessToken).toBe('from-file');
  });

  it('starts without a secrets file: a first dry run needs no secrets', async () => {
    await writeFile(join(dir, 'agentsatwork.yaml'), local());
    await expect(loadConfig({ cwd: dir })).resolves.toMatchObject({ secretsFile: join(dir, 'env') });
  });

  it('takes secrets from the env file only, never from the process environment', async () => {
    await writeFile(join(dir, 'agentsatwork.yaml'), local(exposed));
    process.env.DASHBOARD_TOKEN = 'exported-in-the-shell';
    try {
      await expect(loadConfig({ cwd: dir })).rejects.toThrow('set DASHBOARD_TOKEN in the env file');
    } finally {
      delete process.env.DASHBOARD_TOKEN;
    }
  });

  it('refuses an env file other users can read', async () => {
    await writeFile(join(dir, 'agentsatwork.yaml'), local());
    await writeFile(join(dir, 'env'), 'X=1\n');
    await chmod(join(dir, 'env'), 0o644);
    await expect(loadConfig({ cwd: dir })).rejects.toBeInstanceOf(EnvFileError);
  });

  it('looks in the working directory and nowhere else', async () => {
    const attempt = loadConfig({ cwd: dir });
    await expect(attempt).rejects.toBeInstanceOf(ConfigNotFoundError);
    await expect(attempt).rejects.toThrow(`no config file at ${join(dir, 'agentsatwork.yaml')}`);
  });

  it('reads only the named file when --config is given, even if the working directory has one', async () => {
    await writeFile(join(dir, 'agentsatwork.yaml'), local());
    const attempt = loadConfig({ cwd: dir, explicitPath: 'other.yaml' });
    await expect(attempt).rejects.toThrow(`no config file at ${join(dir, 'other.yaml')}`);
  });

  it('does not let an environment variable choose the file', async () => {
    await writeFile(join(dir, 'elsewhere.yaml'), local());
    process.env.AGENTSATWORK_CONFIG = join(dir, 'elsewhere.yaml');
    try {
      await expect(loadConfig({ cwd: dir })).rejects.toBeInstanceOf(ConfigNotFoundError);
    } finally {
      delete process.env.AGENTSATWORK_CONFIG;
    }
  });
});

describe('the env file format', () => {
  it('splits at the first equals sign and skips comments and junk', () => {
    expect(parseEnv('# comment\n\nA=1\nB = two=2 \nnot a pair\n=nokey\n')).toEqual({ A: '1', B: 'two=2' });
  });
});
