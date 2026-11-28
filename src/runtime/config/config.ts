import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { readEnvFile } from './env-file.js';
import { resolveFrom } from './paths.js';
import { ConfigError, Reader, type Section } from './reader.js';

/** The runtime config of DESIGN.md section 12, validated and with every path absolute. */
export interface Config {
  /** The file this was loaded from. */
  file: string;
  /** The env file the secrets were read from. */
  secretsFile: string;
  /**
   * The operating system account the runtime runs as (DESIGN.md section 13, setup decision 12).
   * `setup`, `doctor`, and `start` refuse to run as any other account.
   */
  runtimeUser: string;
  /**
   * The people whose issues become jobs, each run on that person's own agent logins (setup
   * decisions 4 and 5). Known by email; `github` is their login on the tracker. May be empty in the
   * file, so `setup` and `people add` can read it before the first person is added; `doctor` fails
   * and `start` refuses while it is.
   */
  people: Person[];
  /**
   * Where each person's logins are kept, one folder per email: `people/` in the folder of the
   * secrets file (assumption 106), so every secret of the runtime sits in one place.
   */
  peopleDir: string;
  runtimeRoot: string;
  database: { kind: 'sqlite'; file: string } | { kind: 'postgres'; url: string };
  dryRun: boolean;
  maxConcurrentJobs: number;
  teampack: string;
  /**
   * The GitHub repository the teampack lives in, as `owner/name`, or null for `none` (DESIGN.md
   * section 14, item 11, decisions (b) and (g)). With one, the runtime owns a clone of it in the
   * `teampack` folder, brings it up to date before each new job, and every job keeps the commit it
   * started with. With none, the folder is plain and read once, at start.
   */
  teampackRepo: string | null;
  /**
   * When present, the teampack learning job is on (DESIGN.md section 14, item 11): `person` is the
   * email of the person on the people list whose agent login runs its session, and `weekly` is when
   * it runs, in the time zone it names.
   */
  teampackLearning?: { person: string; weekly: Weekly };
  /**
   * The allow list: `owner/name` exactly as written (decided 2026-10-03). A spec must name a repo
   * with the same casing; anything else is rejected.
   */
  repos: string[];
  /**
   * The names of the environment variables a repository's build and test commands may see (decided
   * 2026-10-03). Those commands run code an agent wrote, so nothing else of the runtime's own
   * environment passes through.
   */
  commandEnv: string[];
  /**
   * The same for an agent session (decided 2026-10-03): what the harness needs to run and to reach
   * its model provider. A separate list, since a registry token belongs to the build, never to the agent.
   */
  sessionEnv: string[];
  /**
   * `coder` and `reviewer` are the code host's names of the two accounts, as written (decided
   * 2026-11-01): reviews by them are the pipeline's own. `doctor` checks them against the tokens.
   * `coderToken` is `CODER_PAT` and `reviewerToken` is `REVIEWER_PAT` from the secrets file, when the file holds them.
   */
  forge: { kind: 'github'; coder: string; reviewer: string; coderToken?: string; reviewerToken?: string };
  /**
   * Issues of the allowed repositories assigned to the coder's account become jobs. Always there:
   * every job comes from an issue since the inbox was dropped (decided 2026-11-21).
   */
  tracker: { kind: 'github' };
  /**
   * The files attached to an issue that a job takes along (decided 2026-11-22): at most `maxFiles`
   * of them, `maxTotalBytes` together, each of a kind in `kinds` (a file extension, lower case, to
   * the most bytes one such file may have). An issue with an attachment outside these is refused.
   */
  attachments: { maxFiles: number; maxTotalBytes: number; kinds: Record<string, number> };
  /** When present, notifications are on. `webhookUrl` is `NOTIFY_WEBHOOK_URL` from the secrets file. */
  notify?: { format: 'slack' | 'generic'; webhookUrl: string };
  dashboard: { host: string; port: number; accessToken?: string };
  telemetry: { enabled: boolean };
}

/** A person whose issues become jobs (setup decision 5): their email, and their login on the tracker. */
export interface Person {
  /** As written in the file. Compared without regard to case; their folder is named by it in lower case. */
  email: string;
  /** Their GitHub login, which an issue they open names as its author. */
  github: string;
}

/** The days a weekly run can fall on, as written in the config. */
export const WEEKDAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'] as const;
export type Weekday = (typeof WEEKDAYS)[number];

/**
 * A time once a week (DESIGN.md section 14, item 11, decision (c)): a day, a time of day as HH:MM,
 * and the IANA time zone both are in, so every runtime on one database agrees on when it is.
 */
export interface Weekly {
  day: Weekday;
  time: string;
  zone: string;
}

/** What the env file holds, by name. */
type Secrets = Record<string, string | undefined>;

const TOP_LEVEL = [
  'secrets_file',
  'runtime_user',
  'people',
  'runtime_root',
  'database',
  'dry_run',
  'max_concurrent_jobs',
  'teampack',
  'teampack_repo',
  'teampack_learning',
  'repos',
  'command_env',
  'session_env',
  'forge',
  'tracker',
  'attachments',
  'notify',
  'dashboard',
  'telemetry',
] as const;

/**
 * Validate the text of a config file. Strict (decided 2026-09-20): a misspelled key, a missing
 * required value, or a value of the wrong type refuses to start, and every problem is reported at
 * once with its line. Checks that need the outside world belong to `doctor`, not here.
 *
 * Settings come from the file and nowhere else (decided 2026-10-03): no environment variable
 * overrides one. Secrets come from the env file the config names in `secrets_file` and nowhere
 * else (decided 2026-10-03): never from the process environment, never from the config file.
 */
export function parseConfig(text: string, file: string, readSecrets: (path: string) => Secrets = readEnvFile): Config {
  const reader = new Reader(text);
  const root = reader.root;
  if (!root) throw new ConfigError(file, reader.problems);

  const baseDir = dirname(file);
  const path = (value: string) => resolveFrom(baseDir, value);

  // The values after `??` are never used: a setting that is missing or wrong is a reported problem,
  // and any problem throws below. They only let validation carry on and report everything at once.
  root.must('secrets_file', 'runtime_user', 'runtime_root', 'database', 'dry_run', 'max_concurrent_jobs', 'teampack');
  const secretsValue = root.string('secrets_file');
  const secretsFile = secretsValue === undefined ? '' : path(secretsValue);
  const secrets = secretsValue === undefined ? {} : readSecrets(secretsFile);
  const runtimeRoot = path(root.string('runtime_root') ?? '.');

  const config: Config = {
    file,
    secretsFile,
    runtimeUser: runtimeUser(root),
    // Read after the forge below, whose account names a person may not have.
    people: [],
    peopleDir: join(dirname(secretsFile), 'people'),
    runtimeRoot,
    database: database(root, runtimeRoot, secrets),
    dryRun: root.boolean('dry_run') ?? true,
    maxConcurrentJobs: root.integer('max_concurrent_jobs', { min: 1 }) ?? 1,
    teampack: path(root.string('teampack') ?? '.'),
    teampackRepo: teampackRepo(root),
    repos: repos(root),
    commandEnv: envList(root, 'command_env'),
    sessionEnv: envList(root, 'session_env'),
    forge: forge(root, secrets),
    tracker: tracker(root),
    attachments: attachments(root),
    dashboard: dashboard(root, secrets),
    telemetry: telemetry(root),
  };
  config.people = people(root, config.forge);
  const notifyConfig = notify(root, secrets);
  if (notifyConfig) config.notify = notifyConfig;
  const learning = teampackLearning(root, config.teampackRepo, config.people);
  if (learning) config.teampackLearning = learning;

  root.done(TOP_LEVEL);
  if (reader.problems.length > 0) throw new ConfigError(file, reader.problems);
  return config;
}

/**
 * `sqlite`, a file under the runtime root, or `postgres`, reached with `DATABASE_URL` from the env
 * file. A connection string carries a password, so it is a secret and is never written here.
 */
function database(root: Section, runtimeRoot: string, secrets: Secrets): Config['database'] {
  const sqlite: Config['database'] = { kind: 'sqlite', file: join(runtimeRoot, 'db.sqlite') };
  const value = root.string('database');
  if (value === undefined || value === 'sqlite') return sqlite;
  if (/^postgres(ql)?:\/\//.test(value)) {
    root.problem('database', 'a connection string belongs in the env file as DATABASE_URL, never in this file; write database: postgres here');
    return sqlite;
  }
  if (value !== 'postgres') {
    root.problem('database', 'expected "sqlite" or "postgres"');
    return sqlite;
  }
  const url = secrets.DATABASE_URL;
  if (!url) {
    root.problem('database', 'is postgres, and the env file has no DATABASE_URL; add the postgres:// connection string there');
    return sqlite;
  }
  if (!/^postgres(ql)?:\/\/\S+$/.test(url)) {
    root.problem('database', 'DATABASE_URL in the env file is not a postgres:// connection string');
    return sqlite;
  }
  return { kind: 'postgres', url };
}

/** An operating system account name, as `useradd` takes it. */
function runtimeUser(root: Section): string {
  const name = root.string('runtime_user');
  if (name === undefined) return '';
  if (!/^[a-z_][a-z0-9_-]*\$?$/.test(name) || name.length > 32) root.problem('runtime_user', `"${name}" is not the name of an account on this machine`);
  return name;
}

/**
 * The people list (setup decision 5): each person's email and GitHub login, both unique without
 * regard to case. Neither pipeline account may be on it: an issue the coder files runs on the
 * account of the job it came from (decision 6), and the reviewer files none.
 */
function people(root: Section, forgeConfig: Config['forge']): Person[] {
  root.must('people');
  const entries = root.sections('people');
  if (entries === undefined) return [];
  const result: Person[] = [];
  const emails = new Set<string>();
  const logins = new Set<string>();
  for (const entry of entries) {
    entry.must('email', 'github');
    const email = entry.string('email');
    const github = entry.string('github');
    entry.done(['email', 'github']);
    if (email === undefined || github === undefined) continue;
    if (!/^[^\s@/\\]+@[^\s@/\\]+\.[^\s@/\\]+$/.test(email)) entry.problem('email', `"${email}" is not an email address`);
    else if (emails.has(email.toLowerCase())) entry.problem('email', `${email} is listed twice`);
    if (!/^[A-Za-z0-9](?:-?[A-Za-z0-9])*$/.test(github) || github.length > 39) entry.problem('github', `"${github}" is not the name of a GitHub account`);
    else if (logins.has(github.toLowerCase())) entry.problem('github', `${github} is listed twice`);
    else if ([forgeConfig.coder, forgeConfig.reviewer].some((account) => account.toLowerCase() === github.toLowerCase())) {
      entry.problem('github', `${github} is one of the pipeline's own accounts; list the people who open issues, each with their own GitHub login`);
    }
    emails.add(email.toLowerCase());
    logins.add(github.toLowerCase());
    result.push({ email, github });
  }
  return result;
}

function repos(root: Section): Config['repos'] {
  // A plain list: nothing about a repository is configured here. Its base branch, stack, and
  // commands live in its own .agentsatwork.yml (decided 2026-10-03).
  root.must('repos');
  const names = root.stringList('repos');
  if (names === undefined) return [];
  // An empty allow list would start fine and then reject every spec. Say so now instead.
  if (names.length === 0) root.problem('repos', 'list at least one repository, as owner/name');

  for (const name of names) {
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(name)) root.problem('repos', `expected owner/name, got "${name}"`);
    if (names.indexOf(name) !== names.lastIndexOf(name)) root.problem('repos', `${name} is listed twice`);
  }
  return [...new Set(names)];
}

/**
 * `none`, or the teampack's own repository as `owner/name` (DESIGN.md section 14, item 11, decision
 * (b)). Required like every setting, so the file says in plain words that there is none.
 */
function teampackRepo(root: Section): string | null {
  root.must('teampack_repo');
  const value = root.string('teampack_repo');
  if (value === undefined || value === 'none') return null;
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value)) {
    root.problem('teampack_repo', `expected none, or the teampack's repository as owner/name, got "${value}"`);
    return null;
  }
  return value;
}

/**
 * The teampack learning job (DESIGN.md section 14, item 11), written like every optional feature:
 * `enabled: false`, or `enabled: true` with the person whose login runs its session and the weekly
 * time. It learns into the teampack's repository, so it needs one.
 */
function teampackLearning(root: Section, repo: string | null, list: Person[]): Config['teampackLearning'] {
  const feature = optionalFeature(root, 'teampack_learning', ['person', 'weekly']);
  if (!feature) return undefined;
  const { section, enabled } = feature;
  const person = section.string('person');
  const weekly = weeklyOf(section);
  section.done(['enabled', 'person', 'weekly']);
  if (!enabled) return undefined;
  if (repo === null) {
    section.problem('enabled', 'the teampack learning job opens its pull requests in the teampack\'s repository; set teampack_repo to it, or set enabled: false');
    return undefined;
  }
  if (person === undefined || weekly === undefined) return undefined;
  const listed = list.find((entry) => entry.email.toLowerCase() === person.toLowerCase());
  if (!listed) {
    section.problem('person', `${person} is not on the people list; its session runs on that person's agent login, so add them with agentsatwork people add <email>`);
    return undefined;
  }
  return { person: listed.email, weekly };
}

/** `weekly: { day: monday, time: "06:00", zone: Europe/Copenhagen }`. */
function weeklyOf(section: Section): Weekly | undefined {
  const weekly = section.section('weekly');
  if (!weekly) return undefined;
  weekly.must('day', 'time', 'zone');
  const day = weekly.oneOf('day', WEEKDAYS);
  const time = weekly.string('time');
  const zone = weekly.string('zone');
  weekly.done(['day', 'time', 'zone']);
  let ok = day !== undefined;
  if (time !== undefined && !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) {
    weekly.problem('time', `expected a time of day as HH:MM, such as "06:00", got "${time}"`);
    ok = false;
  }
  if (zone !== undefined && !knownZone(zone)) {
    weekly.problem('zone', `"${zone}" is not a time zone; write one such as Europe/Copenhagen or UTC`);
    ok = false;
  }
  if (!ok || time === undefined || zone === undefined) return undefined;
  return { day: day!, time, zone };
}

/** Whether Node knows the IANA time zone. */
function knownZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

function envList(root: Section, key: 'command_env' | 'session_env'): string[] {
  // The list may be empty, but it must be written: what a build or an agent can see is never implied.
  root.must(key);
  const names = root.stringList(key) ?? [];
  for (const name of new Set(names)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) root.problem(key, `"${name}" is not the name of an environment variable`);
    if (names.indexOf(name) !== names.lastIndexOf(name)) root.problem(key, `${name} is listed twice`);
    if (key === 'session_env' && LOGIN_VARIABLES.includes(name)) {
      root.problem(key, `${name} would give an agent a login to the code host; the runtime keeps every gh and git login away from sessions`);
    }
    if (key === 'session_env' && PERSON_LOGIN_VARIABLES.includes(name)) {
      root.problem(key, `${name} comes from the login folder of the person whose job it is; add a person's logins with agentsatwork people add <email>`);
    }
  }
  return [...new Set(names)];
}

/**
 * What gives gh or git a login, or a way to one, past what the runtime sets for a session. A session
 * gets none of them from the config (decided 2026-10-24).
 */
const LOGIN_VARIABLES = [
  'GH_CONFIG_DIR',
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'GH_ENTERPRISE_TOKEN',
  'GITHUB_ENTERPRISE_TOKEN',
  'GIT_CONFIG_NOSYSTEM',
  'GIT_CONFIG_SYSTEM',
  'GIT_CONFIG_COUNT',
  'GIT_TERMINAL_PROMPT',
  'GIT_ASKPASS',
  'SSH_ASKPASS',
  'GIT_SSH',
  'GIT_SSH_COMMAND',
  'SSH_AUTH_SOCK',
];

/**
 * What hands an agent tool a person's login (setup decisions 4 and 7). The runtime sets them for
 * each job from its person's folder, so the config may not list them for everyone.
 */
const PERSON_LOGIN_VARIABLES = ['CLAUDE_CODE_OAUTH_TOKEN', 'CODEX_HOME', 'XDG_DATA_HOME'];

function forge(root: Section, secrets: Secrets): Config['forge'] {
  const section = root.section('forge');
  if (!section) {
    if (!root.has('forge')) root.required('forge.kind');
    return { kind: 'github', coder: '', reviewer: '' };
  }
  section.must('kind', 'coder', 'reviewer');
  const kind = section.oneOf('kind', ['github']) ?? 'github';
  const coder = account(section, 'coder');
  const reviewer = account(section, 'reviewer');
  if (coder !== '' && coder.toLowerCase() === reviewer.toLowerCase()) {
    section.problem('reviewer', 'must be another account than the coder, since the author of a pull request cannot approve it');
  }
  section.done(['kind', 'coder', 'reviewer']);
  // The token comes from the env file, never from this file. Whether it is needed is the runtime's to say.
  const coderToken = secrets.CODER_PAT;
  const reviewerToken = secrets.REVIEWER_PAT;
  return { kind, coder, reviewer, ...(coderToken ? { coderToken } : {}), ...(reviewerToken ? { reviewerToken } : {}) };
}

/** A GitHub account name: letters, digits, and single hyphens, not at either end, at most 39 long. */
function account(section: Section, key: 'coder' | 'reviewer'): string {
  const name = section.string(key);
  if (name === undefined) return '';
  if (!/^[A-Za-z0-9](?:-?[A-Za-z0-9])*$/.test(name) || name.length > 39) section.problem(key, `"${name}" is not the name of a GitHub account`);
  return name;
}

/**
 * GitHub Issues of the allowed repositories (decided 2026-11-07). Issues are assigned to the
 * coder's account, so the tracker names no account of its own, and an issue says how it is doing
 * in comments, so it names no project board. It cannot be turned off (decided 2026-11-21): every
 * job comes from an issue, so the section names the tracker and nothing else.
 */
function tracker(root: Section): Config['tracker'] {
  const section = root.section('tracker');
  if (!section) {
    if (!root.has('tracker')) root.required('tracker.kind');
    return { kind: 'github' };
  }
  if (section.has('enabled')) {
    section.problem('enabled', 'is gone: every job comes from an issue since the inbox was dropped, so the tracker is always on. Remove the line, and write kind: github');
    section.boolean('enabled');
  }
  section.must('kind');
  const kind = section.oneOf('kind', ['github']) ?? 'github';
  section.done(['enabled', 'kind']);
  return { kind };
}

const MB = 1024 * 1024;

/**
 * What an issue may have attached (decided 2026-11-22). Required like every setting, with no
 * built-in list: which kinds of file a job takes along, and how large, is the company's to say.
 * `kinds` maps a file extension to the most megabytes one such file may have.
 */
function attachments(root: Section): Config['attachments'] {
  const result: Config['attachments'] = { maxFiles: 0, maxTotalBytes: 0, kinds: {} };
  const section = root.section('attachments');
  if (!section) {
    if (!root.has('attachments')) root.required('attachments');
    return result;
  }
  section.must('max_files', 'max_total_mb', 'kinds');
  result.maxFiles = section.integer('max_files', { min: 1 }) ?? 0;
  result.maxTotalBytes = Math.floor((section.number('max_total_mb', { above: 0 }) ?? 0) * MB);
  const kinds = section.section('kinds');
  if (kinds) {
    const extensions = kinds.keys();
    if (extensions.length === 0) section.problem('kinds', 'list at least one file extension, such as png: 10');
    for (const extension of extensions) {
      if (!/^[a-z0-9]+$/.test(extension)) {
        kinds.problem(extension, 'expected a file extension in lower case without the dot, such as png');
        kinds.number(extension);
        continue;
      }
      const megabytes = kinds.number(extension, { above: 0 });
      if (megabytes !== undefined) result.kinds[extension] = Math.floor(megabytes * MB);
    }
  }
  section.done(['max_files', 'max_total_mb', 'kinds']);
  return result;
}

/**
 * A webhook told when a job parks, waits for a person, merges, or is cancelled (decided
 * 2026-09-19). The URL is a secret, since anyone who has it can post to the channel: it is
 * `NOTIFY_WEBHOOK_URL` in the env file, and turning notifications on without it refuses to start.
 */
function notify(root: Section, secrets: Secrets): Config['notify'] {
  const feature = optionalFeature(root, 'notify', ['format']);
  if (!feature) return undefined;
  const { section, enabled } = feature;
  if (section.has('webhook_url')) {
    section.problem('webhook_url', 'belongs in the env file as NOTIFY_WEBHOOK_URL, never in this file');
    section.string('webhook_url');
  }
  const format = section.oneOf('format', ['slack', 'generic']) ?? 'generic';
  section.done(['enabled', 'format', 'webhook_url']);
  if (!enabled) return undefined;
  const webhookUrl = secrets.NOTIFY_WEBHOOK_URL;
  if (!webhookUrl) {
    section.problem('enabled', 'notifications are on, and the env file has no NOTIFY_WEBHOOK_URL; add it there, or set enabled: false');
    return undefined;
  }
  if (!/^https?:\/\/\S+$/.test(webhookUrl)) {
    section.problem('enabled', 'NOTIFY_WEBHOOK_URL in the env file is not an http or https address');
    return undefined;
  }
  return { format, webhookUrl };
}

/**
 * An optional feature still has to be written (decided 2026-10-03): its section is required and
 * says `enabled: true` or `enabled: false`, so the file states in plain words that a feature is off.
 * When it is on, every one of `keys` is required. When it is off they may be left out, and any that
 * are written are still checked.
 */
function optionalFeature(root: Section, name: string, keys: readonly string[]): { section: Section; enabled: boolean } | undefined {
  const section = root.section(name);
  if (!section) {
    if (!root.has(name)) root.required(`${name}.enabled`);
    return undefined;
  }
  section.must('enabled');
  const enabled = section.boolean('enabled') === true;
  if (enabled) section.must(...keys);
  return { section, enabled };
}

function telemetry(root: Section): Config['telemetry'] {
  const section = root.section('telemetry');
  if (!section) {
    if (!root.has('telemetry')) root.required('telemetry.enabled');
    return { enabled: false };
  }
  section.must('enabled');
  const enabled = section.boolean('enabled') ?? false;
  section.done(['enabled']);
  return { enabled };
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);

function dashboard(root: Section, secrets: Secrets): Config['dashboard'] {
  const result: Config['dashboard'] = { host: '127.0.0.1', port: 0 };
  const section = root.section('dashboard');
  if (!section) {
    if (!root.has('dashboard')) root.required('dashboard.bind');
    return result;
  }
  if (section.has('access_token')) {
    section.problem('access_token', 'belongs in the env file as DASHBOARD_TOKEN, never in this file');
    section.string('access_token');
  }
  section.must('bind');
  const bind = section.string('bind');
  section.done(['bind', 'access_token']);
  if (bind === undefined) return result;

  const match = /^(.+):(\d+)$/.exec(bind);
  const port = match ? Number(match[2]) : NaN;
  if (!match || port < 1 || port > 65535) {
    section.problem('bind', 'expected host:port, for example 127.0.0.1:5199');
    return result;
  }
  result.host = match[1]!.replace(/^\[(.*)\]$/, '$1');
  result.port = port;

  const token = secrets.DASHBOARD_TOKEN;
  if (token) result.accessToken = token;
  // Any address other than this machine needs an access token; the runtime refuses to start otherwise.
  if (!LOOPBACK.has(result.host) && !token) {
    section.problem(
      'bind',
      `binding to ${result.host} exposes the dashboard beyond this machine; set DASHBOARD_TOKEN in the env file`,
    );
  }
  return result;
}

export interface LoadOptions {
  /** From `--config`. When given, it is the only place looked at. */
  explicitPath?: string;
  cwd?: string;
}

export class ConfigNotFoundError extends Error {
  constructor(file: string, explicit: boolean) {
    super(
      explicit
        ? `no config file at ${file}`
        : `no config file at ${file}. Run from the folder that holds agentsatwork.yaml, or name the file with --config.`,
    );
  }
}

/**
 * Read and validate the config. It is looked for in exactly one place, with no fallback (decided
 * 2026-09-20): the file named by `--config`, or else `agentsatwork.yaml` in the working directory.
 */
export async function loadConfig(options: LoadOptions = {}): Promise<Config> {
  const cwd = options.cwd ?? process.cwd();

  const explicit = options.explicitPath !== undefined;
  const file = explicit ? resolveFrom(cwd, options.explicitPath!) : resolve(cwd, 'agentsatwork.yaml');

  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new ConfigNotFoundError(file, explicit);
    throw error;
  }
  return parseConfig(text, file);
}
