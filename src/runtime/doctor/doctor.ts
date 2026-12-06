import { accessSync, constants, existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import pg from 'pg';
import { ForgeError, type ForgeAdapter, type RepositoryFacts } from '../../adapters/forge/forge.js';
import type { HarnessAdapter } from '../../adapters/harness/harness.js';
import type { StackAdapter } from '../../adapters/stack/stack.js';
import type { Config } from '../config/config.js';
import { ConfigError } from '../config/reader.js';
import type { Executor } from '../executor/executor.js';
import { ListedEnvError, listedEnvironment, sessionEnvironment, type EnvSetting } from '../executor/listed-env.js';
import { TeampackNotFoundError, loadTeampack, type Teampack } from '../teampack/teampack.js';
import { ageingLogin, liveLogin, missingLogin, type LiveCheckDeps, type LoginFinding } from '../people/health.js';
import { harnessesUsed, loginDir } from '../people/people.js';
import { REPO_CONFIG_FILE, parseRepoConfig, type RepoConfig } from '../repo/repo-config.js';
import { migrationProvider } from '../store/migrations.js';
import { NotifyError, createNotifier, type Notifier, type NotifierOptions } from '../notify/notify.js';
import { fail, pass, type CheckLine } from './check.js';
import { journalLine, mayReadJournal } from '../logs.js';
import { GH_UPGRADE, ghVersionProblem } from '../gh-version.js';
import { gitIdentity, identityLines } from '../git-identity.js';
import { cloneProblem } from '../teampack/teampacks.js';

export interface DoctorDeps {
  executor: Executor;
  /** The adapters this runtime has, by the id a teampack's role or a repo config names. */
  harnesses: Record<string, HarnessAdapter>;
  stacks: Record<string, StackAdapter>;
  /** The forge adapter working with the coder's token. */
  forge: (coderToken: string) => ForgeAdapter;
  /** The environment the command was started from, which `command_env` and `session_env` pick from. */
  environment: Record<string, string | undefined>;
  /** From `--notify`: post a test notification to the webhook, the one thing doctor sends anywhere. */
  testNotify?: boolean;
  /** Stands in for the webhook poster in tests. */
  notifier?: (options: NotifierOptions) => Notifier;
  /** Stands in for reading a Postgres database's migrations in tests: null when it has no tables. */
  postgresMigrations?: (url: string) => Promise<Set<string> | null>;
  /** The clock a token's age is told by. For tests. */
  now?: () => Date;
  /** How long a session of one turn on a login may take. For tests. */
  loginTimeoutMs?: number;
}

/** What section 13 lists and this version does not look at yet. The command says so after its lines. */
export const NOT_CHECKED = [
  "whether the reviewer's token may post a review: GitHub does not show a token's permissions, so give it Pull requests: Read and write, and Contents: Read",
  "each repository's toolchain: whether its build and test commands run (the pre-job check and the build gate find out)",
  "whether the teampack's reference samples build and pass their tests: build each one yourself after changing it",
  'for the tracker, whether each repository has issues turned on and the coder may comment on them and change their assignees',
];

const CHECK_TIMEOUT_MS = 30_000;

/**
 * `agentsatwork doctor` (DESIGN.md section 13): look at the whole setup and say, line by line, what
 * holds and what does not, with the remedy under each failure. It changes nothing: it creates no
 * folder and no database, fetches no repository, and only reads from the code host.
 */
export async function runDoctor(config: Config, deps: DoctorDeps): Promise<CheckLine[]> {
  const lines: CheckLine[] = [];

  lines.push(...runtimeRoot(config), await storage(config, deps), await notifications(config, deps), ...(await journal(config, deps)));

  const teampack = await teampackOf(config, deps, lines);
  if (teampack) lines.push(...(await samples(teampack, deps)));
  const commandEnv = environment('command_env', config.commandEnv, config, deps, lines);
  const sessionEnv = environment('session_env', config.sessionEnv, config, deps, lines);

  if (commandEnv) {
    const git = await program('git', commandEnv, 'the PATH that command_env passes on', 'Install git, and list PATH under command_env with the folder of git in it.', deps);
    lines.push(git);
    if (git.passed && sessionEnv) lines.push(await commitIdentity(config, sessionEnv, deps));
  }
  // The forge adapter starts gh with the runtime's own PATH.
  const ownPath = { PATH: deps.environment.PATH ?? '' };
  const gh = await program('gh', ownPath, "the runtime's own PATH", 'Install the GitHub command-line tool, gh, where the runtime finds it.', deps);
  lines.push(gh.passed ? await ghVersion(ownPath, deps) : gh);

  if (teampack && sessionEnv) lines.push(...(await people(config, teampack, sessionEnv, deps)));

  const token = config.forge.coderToken;
  if (token === undefined) {
    lines.push(fail('Identities', `coder: ${config.secretsFile} has no CODER_PAT`, `Add a line CODER_PAT=<token> to ${config.secretsFile}, and keep its mode at 600.`));
    return lines;
  }
  const forge = deps.forge(token);
  let coder: string;
  try {
    coder = (await forge.identity()).login;
  } catch (error) {
    lines.push(fail('Identities', `coder: the token was refused: ${said(error)}`, `Put a valid token of the coder account in ${config.secretsFile} as CODER_PAT.`));
    return lines;
  }
  lines.push(
    sameAccount(coder, config.forge.coder)
      ? pass('Identities', `coder: the token of ${coder}, as forge.coder says`)
      : fail('Identities', `coder: the token is of ${coder}, and forge.coder says ${config.forge.coder}`, mismatch('coder', 'CODER_PAT', config)),
  );
  const reviewerForge = await reviewer(config, coder, deps, lines);

  if (config.teampackRepo !== null) lines.push(await teampackRepoAccess(config.teampackRepo, forge));
  for (const repo of config.repos) {
    lines.push(...(await repository(repo, forge, deps)));
    if (reviewerForge) lines.push(await reviewerAccess(repo, reviewerForge));
  }
  return lines;
}

/** The coder's token must read the teampack's repository: the runtime fetches it before each new job. */
async function teampackRepoAccess(repo: string, forge: ForgeAdapter): Promise<CheckLine> {
  try {
    const facts = await forge.repository(repo);
    return pass('Teampack', `${repo}: the coder's token reads it, default branch ${facts.defaultBranch}`);
  } catch (error) {
    if (!(error instanceof ForgeError)) throw error;
    return fail('Teampack', `${repo}: not reachable with the coder's token: ${said(error)}`, "Check the name in teampack_repo, and give the coder's token access to that repository (Contents: Read and write, Pull requests: Read and write, for the learning job's pull requests).");
  }
}

/**
 * The agent tools the teampack's roles use, and each person's login to each (DESIGN.md section 13,
 * setup decisions 4, 5, 7, and 13): the program once, as a session would find it, then per person
 * whether their folder holds a login, the tool's own word on it, a token's age, and a session of
 * one turn on it, the same lines the runtime's daily look finds. The session is the one thing
 * doctor spends: one small turn per person and tool, on their own subscription.
 */
async function people(config: Config, teampack: Teampack, sessionEnv: Record<string, string>, deps: DoctorDeps): Promise<CheckLine[]> {
  const lines: CheckLine[] = [];
  if (config.people.length === 0) {
    lines.push(fail('People', `${config.file} lists no people, so every issue is refused`, 'Add the first person with agentsatwork people add <email>.'));
  }
  const cwd = dirname(config.file);
  const now = (deps.now ?? (() => new Date()))();
  // A login is tried as a job's session would run on it: session_env, and no gh or git login.
  const noGhLogin = mkdtempSync(join(tmpdir(), 'agentsatwork-no-gh-'));
  try {
    const live: LiveCheckDeps = {
      peopleDir: config.peopleDir,
      teampack,
      base: sessionEnvironment(config.sessionEnv, config.file, noGhLogin, deps.environment),
      executor: deps.executor,
      secretPaths: [config.secretsFile, config.peopleDir],
      ...(deps.loginTimeoutMs === undefined ? {} : { timeoutMs: deps.loginTimeoutMs }),
    };
    for (const id of harnessesUsed(teampack)) {
      const harness = deps.harnesses[id];
      if (!harness) continue;
      const [program] = await harness.check({ executor: deps.executor, env: sessionEnv, cwd });
      if (program) lines.push(program);
      if (!program?.passed) continue;
      for (const person of config.people) {
        const missing = missingLogin(person, harness, config.peopleDir);
        if (missing) {
          lines.push(personLine(missing));
          continue;
        }
        const folder = loginDir(config.peopleDir, person.email, id);
        const [, ...own] = await harness.check({ executor: deps.executor, env: { ...sessionEnv, ...harness.login.env(folder) }, cwd });
        lines.push(
          ...own.map((line) => ({
            ...line,
            area: 'People',
            found: `${person.email}: ${line.found}`,
            ...(line.remedy === undefined ? {} : { remedy: line.remedy.replaceAll('<their email>', person.email) }),
          })),
        );
        const ageing = ageingLogin(person, harness, config.peopleDir, now);
        if (ageing) lines.push(personLine(ageing));
        // The tool's own word costs nothing; a session is tried only on a login it does not refuse.
        if (own.every((line) => line.passed)) lines.push(personLine(await liveLogin(person, harness, live)));
      }
    }
  } finally {
    rmSync(noGhLogin, { recursive: true, force: true });
  }
  return lines;
}

/** A finding of the login check as a doctor line, under People, with the person's email in front. */
function personLine(finding: LoginFinding): CheckLine {
  const found = `${finding.email}: ${finding.found}`;
  return finding.kind === 'works' ? pass('People', found) : fail('People', found, finding.remedy ?? '');
}

/**
 * The reviewer identity (DESIGN.md section 6): a token of another account than the coder's, since
 * the code host does not let a pull request's author approve it. Returns the forge working with it,
 * or nothing when it cannot be used.
 */
async function reviewer(config: Config, coder: string, deps: DoctorDeps, lines: CheckLine[]): Promise<ForgeAdapter | undefined> {
  const area = 'Identities';
  const token = config.forge.reviewerToken;
  if (token === undefined) {
    lines.push(fail(area, `reviewer: ${config.secretsFile} has no REVIEWER_PAT`, `Add a line REVIEWER_PAT=<token> of a second account to ${config.secretsFile}, and keep its mode at 600.`));
    return undefined;
  }
  const forge = deps.forge(token);
  let login: string;
  try {
    login = (await forge.identity()).login;
  } catch (error) {
    lines.push(fail(area, `reviewer: the token was refused: ${said(error)}`, `Put a valid token of the reviewer account in ${config.secretsFile} as REVIEWER_PAT.`));
    return undefined;
  }
  if (login === coder) {
    lines.push(
      fail(area, `reviewer: the token is of ${login}, the coder's own account`, `The author of a pull request cannot approve it. Put a token of a second account in ${config.secretsFile} as REVIEWER_PAT.`),
    );
    return undefined;
  }
  if (!sameAccount(login, config.forge.reviewer)) {
    lines.push(fail(area, `reviewer: the token is of ${login}, and forge.reviewer says ${config.forge.reviewer}`, mismatch('reviewer', 'REVIEWER_PAT', config)));
    return forge;
  }
  lines.push(pass(area, `reviewer: the token of ${login}, as forge.reviewer says, another account than the coder's`));
  return forge;
}

/** The code host does not tell names apart by case. */
function sameAccount(login: string, named: string): boolean {
  return login.toLowerCase() === named.toLowerCase();
}

/** A token of another account than the config names would let the pipeline take its own reviews for a person's. */
function mismatch(who: 'coder' | 'reviewer', variable: string, config: Config): string {
  return `The pipeline skips reviews by the accounts the config names, so a wrong name makes it answer its own reviews. Correct forge.${who} in ${config.file}, or put the token of that account in ${config.secretsFile} as ${variable}.`;
}

/** Only an approval from an account with write access counts toward a branch's rules. */
export async function reviewerAccess(repo: string, forge: ForgeAdapter): Promise<CheckLine> {
  const area = 'Code host';
  try {
    if (!(await forge.repository(repo)).canPush) {
      return fail(area, `${repo}: the reviewer has no write access, so its approval would not count`, 'Give the reviewer account the Write role on this repository.');
    }
  } catch (error) {
    if (!(error instanceof ForgeError)) throw error;
    return fail(area, `${repo}: not reachable with the reviewer's token: ${said(error)}`, "Check that the reviewer's token covers this repository.");
  }
  const refused = await notAdmitted(repo, 'reviewer', forge);
  return refused ?? pass(area, `${repo}: the reviewer has write access, so its approval counts`);
}

/**
 * The failed line when the token reads only what anyone may read, as one that waits for its
 * organization's approval does (found in the real run of 2026-11-01), or nothing when it is let in.
 */
async function notAdmitted(repo: string, who: 'coder' | 'reviewer', forge: ForgeAdapter): Promise<CheckLine | undefined> {
  try {
    await forge.admitted(repo);
    return undefined;
  } catch (error) {
    if (!(error instanceof ForgeError)) throw error;
    return fail(
      'Code host',
      `${repo}: the ${who}'s token reads only what anyone may read: ${said(error)}`,
      `If an organization owns the repository and approves fine-grained tokens, an owner approves this one under the organization's Settings, Personal access tokens, Pending requests. Otherwise check that the ${who}'s token covers this repository.`,
    );
  }
}

/**
 * The teampack's reference samples, which greenfield jobs build to (decided 2026-11-09): each folder
 * under `samples/` must be named after a stack this runtime has, and look like a project of that
 * stack. A teampack without samples can still run brownfield jobs, so that is said, not failed. The
 * samples are not built here: doctor changes nothing, and a build needs an install.
 */
async function samples(teampack: Teampack, deps: DoctorDeps): Promise<CheckLine[]> {
  const area = 'Teampack';
  const dir = join(teampack.dir, 'samples');
  if (!existsSync(dir)) return [pass(area, `no reference samples under ${dir}: greenfield jobs park until the teampack has one for their stack`)];
  const lines: CheckLine[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue;
    const stack = deps.stacks[entry.name];
    const sample = join(dir, entry.name);
    if (!stack) {
      lines.push(fail(area, `sample ${entry.name}: this runtime has no stack adapter named ${entry.name}`, `Name the folder after a stack this runtime has: ${Object.keys(deps.stacks).join(', ')}.`));
    } else if (!(await stack.detect(sample))) {
      lines.push(fail(area, `sample ${entry.name}: ${sample} does not look like a ${entry.name} project`, `Make the sample a complete ${entry.name} project that builds and passes its tests: a greenfield job copies its shape.`));
    } else {
      lines.push(pass(area, `sample ${entry.name}: a ${entry.name} project, for greenfield jobs on that stack`));
    }
  }
  return lines;
}

/**
 * Notifications (DESIGN.md section 13): the webhook is set, which the config already insists on,
 * and, only with `--notify`, accepts a test post. Without the flag nothing is sent, since doctor
 * changes nothing and a post lands in a channel people read.
 */
async function notifications(config: Config, deps: DoctorDeps): Promise<CheckLine> {
  const area = 'Notify';
  if (!config.notify) return pass(area, 'notifications are off');
  if (!deps.testNotify) return pass(area, `notifications are on, ${config.notify.format} format, NOTIFY_WEBHOOK_URL set; run doctor --notify to post a test one`);
  const send = (deps.notifier ?? createNotifier)({ format: config.notify.format, webhookUrl: config.notify.webhookUrl });
  try {
    await send({
      about: 'parked',
      job: { id: 'doctor', name: 'doctor', repo: config.repos[0] ?? 'none', state: 'NeedsHuman', reason: 'a test notification from agentsatwork doctor; no job is waiting' },
      pullRequest: null,
      dashboard: `http://${config.dashboard.host.includes(':') ? `[${config.dashboard.host}]` : config.dashboard.host}:${config.dashboard.port}/dashboard`,
    });
    return pass(area, `the webhook accepted a test notification in the ${config.notify.format} format`);
  } catch (error) {
    if (!(error instanceof NotifyError)) throw error;
    return fail(area, `the test notification was not accepted: ${error.message}`, `Check NOTIFY_WEBHOOK_URL in ${config.secretsFile}, and that notify.format in ${config.file} matches what the webhook expects.`);
  }
}

/**
 * Whether the account doctor runs as may read the service's journal, so `agentsatwork logs` works
 * (decided by Kristian on 2026-11-28). Only on a machine with systemd, where the service runs.
 */
async function journal(config: Config, deps: DoctorDeps): Promise<CheckLine[]> {
  const run = (shell: string) => deps.executor.run({ command: { shell }, cwd: '/', env: { PATH: deps.environment.PATH ?? '' }, timeoutMs: 10_000 });
  if ((await run('command -v journalctl')).exitCode !== 0) return [];
  const uid = Number((await run('id -u')).stdout.trim());
  const groups = (await run('id -nG')).stdout.split(/\s+/).filter(Boolean);
  if (mayReadJournal(uid, groups)) return [pass('Log', 'this account may read the service\'s log: agentsatwork logs shows it')];
  return [fail('Log', 'this account may not read the service\'s log, so agentsatwork logs cannot show it', `A person with root runs ${journalLine(config.runtimeUser)}, then you log in to ${config.runtimeUser} again.`)];
}

function runtimeRoot(config: Config): CheckLine[] {
  const area = 'Runtime';
  // The root itself when it is there, otherwise the nearest folder above it, where it would be made.
  let folder = config.runtimeRoot;
  while (!existsSync(folder) && dirname(folder) !== folder) folder = dirname(folder);
  let writable = true;
  try {
    accessSync(folder, constants.W_OK);
  } catch {
    writable = false;
  }
  const stopFile = join(config.runtimeRoot, 'STOP');
  return [
    writable
      ? pass(area, `runtime root ${config.runtimeRoot}${folder === config.runtimeRoot ? '' : ' (not there yet, start creates it)'}`)
      : fail(area, `runtime root ${config.runtimeRoot}: ${folder} is not writable`, `Give the user that runs the runtime write access to ${folder}, or change runtime_root in ${config.file}.`),
    existsSync(stopFile)
      ? fail(area, `the STOP file is present: ${stopFile}`, 'Remove the file to let the scheduler work. While it is there, no job moves.')
      : pass(area, 'no STOP file'),
  ];
}

/**
 * The database is looked at read-only: a SQLite file that is not there yet, or a Postgres database
 * with no tables yet, is left for `start` to create.
 */
async function storage(config: Config, deps: DoctorDeps): Promise<CheckLine> {
  const area = 'Storage';
  if (config.database.kind === 'postgres') {
    const where = postgresTarget(config.database.url);
    let applied: Set<string> | null;
    try {
      applied = await (deps.postgresMigrations ?? postgresMigrations)(config.database.url);
    } catch (error) {
      return fail(area, `database ${where} does not answer: ${said(error)}`, 'Check DATABASE_URL in the env file, and that the server lets this machine in.');
    }
    if (applied === null) return pass(area, `database ${where} answers (no tables yet, start creates them)`);
    return schemaLine(area, `database ${where}`, applied);
  }
  const file = config.database.file;
  if (!existsSync(file)) return pass(area, `database ${file} (not there yet, start creates it)`);
  try {
    const sqlite = new DatabaseSync(file, { readOnly: true });
    try {
      return schemaLine(area, `database ${file}`, new Set(sqlite.prepare('select name from kysely_migration').all().map((row) => String(row.name))));
    } finally {
      sqlite.close();
    }
  } catch (error) {
    return fail(area, `database ${file} does not open: ${said(error)}`, 'Restore the file from a snapshot, or move it away and let start create a new one.');
  }
}

/** Whether the schema is the one this version writes, older, or newer. */
function schemaLine(area: string, what: string, applied: Set<string>): CheckLine {
  const known = Object.keys(migrations);
  const unknown = [...applied].filter((name) => !known.includes(name));
  if (unknown.length > 0) return fail(area, `${what} was written by a newer version: it has ${unknown.join(', ')}`, 'Run the version of agentsatwork that wrote it, or newer.');
  const waiting = known.filter((name) => !applied.has(name));
  return pass(area, `${what} opens${waiting.length === 0 ? ', schema current' : `; start will apply ${waiting.join(', ')}`}`);
}

/** The migrations a Postgres database has, or null when it has no tables yet. Reads only. */
async function postgresMigrations(url: string): Promise<Set<string> | null> {
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: CHECK_TIMEOUT_MS });
  await client.connect();
  try {
    const table = await client.query<{ name: string | null }>("select to_regclass('kysely_migration') as name");
    if (table.rows[0]?.name === null) return null;
    const rows = await client.query<{ name: string }>('select name from kysely_migration');
    return new Set(rows.rows.map((row) => row.name));
  } finally {
    await client.end();
  }
}

/** Host and database of a connection string, never its user or password. */
function postgresTarget(url: string): string {
  try {
    const parsed = new URL(url);
    return `postgres ${parsed.host}${parsed.pathname}`;
  } catch {
    return 'postgres';
  }
}

// The names are the same for both databases; only the SQL of a numbered column differs.
const migrations = await migrationProvider('sqlite').getMigrations();

async function teampackOf(config: Config, deps: DoctorDeps, lines: CheckLine[]): Promise<Teampack | undefined> {
  const area = 'Teampack';
  // With a teampack repository the folder is the runtime's own clone (DESIGN.md section 14, item 11,
  // decision (g)), kept at the last good commit: start makes it when it is missing.
  if (config.teampackRepo !== null) {
    if (!existsSync(config.teampack)) {
      lines.push(pass(area, `${config.teampack} is not there yet: start clones ${config.teampackRepo} into it`));
      return undefined;
    }
    const problem = await cloneProblem(config.teampack, config.teampackRepo);
    if (problem !== null) {
      lines.push(fail(area, `${config.teampack} is not the runtime's clone of ${config.teampackRepo}`, problem));
      return undefined;
    }
    lines.push(pass(area, `${config.teampack} is the runtime's clone of ${config.teampackRepo}`));
    const failure = teampackFailure(config);
    if (failure !== null) lines.push(failure);
  }
  let teampack: Teampack;
  try {
    teampack = loadTeampack(config.teampack, { learning: config.teampackRepo !== null });
  } catch (error) {
    if (!(error instanceof ConfigError) && !(error instanceof TeampackNotFoundError)) throw error;
    lines.push(fail(area, said(error), `Correct the teampack, or point teampack in ${config.file} at the right folder.`));
    return undefined;
  }
  lines.push(pass(area, `${teampack.name} version ${teampack.version}: ${Object.keys(teampack.roles).length} roles, every agent file, skill, and prompt found`));
  for (const [name, role] of Object.entries(teampack.roles)) {
    if (deps.harnesses[role.harness]) continue;
    lines.push(
      fail(
        area,
        `role ${name} names the harness ${role.harness}, and this runtime has no such harness adapter`,
        `Use one of: ${Object.keys(deps.harnesses).join(', ')} in ${teampack.file}.`,
      ),
    );
  }
  return teampack;
}

/**
 * The newest commit of the teampack repository that did not load, as the runtime last found it
 * (DESIGN.md section 14, item 11, decision (h)): a failed line with the reason, or null when there is
 * none or nothing is known yet. Read from a SQLite database only, read-only; a Postgres one is not
 * read here.
 */
function teampackFailure(config: Config): CheckLine | null {
  if (config.database.kind !== 'sqlite' || !existsSync(config.database.file)) return null;
  let row: Record<string, unknown> | undefined;
  try {
    const sqlite = new DatabaseSync(config.database.file, { readOnly: true });
    try {
      const table = sqlite.prepare("select name from sqlite_master where type = 'table' and name = 'teampack_state'").get();
      if (table === undefined) return null;
      row = sqlite.prepare('select * from teampack_state where id = 1').get() as Record<string, unknown> | undefined;
    } finally {
      sqlite.close();
    }
  } catch {
    // The storage check says what is wrong with the file.
    return null;
  }
  if (row === undefined || row.repo !== config.teampackRepo || row.failed_commit === null) return null;
  const good = row.good_commit === null ? 'no commit has loaded yet' : `new jobs keep ${String(row.good_commit)}`;
  return fail(
    'Teampack',
    `the newest commit of ${config.teampackRepo}, ${String(row.failed_commit)}, does not load (${good}): ${String(row.failed_reason)}`,
    `Correct the teampack in ${config.teampackRepo}; the runtime takes the next commit that loads.`,
  );
}

function environment(setting: EnvSetting, names: readonly string[], config: Config, deps: DoctorDeps, lines: CheckLine[]): Record<string, string> | undefined {
  try {
    const env = listedEnvironment(setting, names, config.file, deps.environment);
    lines.push(pass('Runtime', `${setting}: ${names.join(', ')}, all set`));
    return env;
  } catch (error) {
    if (!(error instanceof ListedEnvError)) throw error;
    lines.push(fail('Runtime', said(error), 'Set the variable where the runtime is started, or take it off the list.'));
    return undefined;
  }
}

async function program(name: string, env: Record<string, string>, where: string, remedy: string, deps: DoctorDeps): Promise<CheckLine> {
  const found = await deps.executor.run({ command: { shell: `command -v ${name}` }, cwd: '/', env, timeoutMs: CHECK_TIMEOUT_MS });
  return found.exitCode === 0 ? pass('Tools', `${name}: ${found.stdout.trim()}`) : fail('Tools', `${name} is not on ${where}`, remedy);
}

/**
 * The name and email the agents' commits carry. Without them every commit in a session fails, and
 * the job parks at the push with its work uncommitted, after every session has been paid for.
 */
async function commitIdentity(config: Config, sessionEnv: Record<string, string>, deps: DoctorDeps): Promise<CheckLine> {
  const identity = await gitIdentity(deps.executor, sessionEnv);
  if (identity !== null) return pass('Tools', `git commits as ${identity}`);
  return fail(
    'Tools',
    'git has no user.name and user.email for the commits the agents make',
    `As ${config.runtimeUser}, set them: ${identityLines(config.forge.coder, `<id>+${config.forge.coder}@users.noreply.github.com`)}. The id is the coder account's number: gh api users/${config.forge.coder} --jq .id. Setup offers this when it is run again.`,
  );
}

/** gh is there; whether it is new enough for the adapters' `gh api --paginate --slurp`. */
async function ghVersion(env: Record<string, string>, deps: DoctorDeps): Promise<CheckLine> {
  const found = await deps.executor.run({ command: { argv: ['gh', '--version'] }, cwd: '/', env, timeoutMs: CHECK_TIMEOUT_MS });
  const old = ghVersionProblem(found.stdout);
  if (old !== null) return fail('Tools', old, GH_UPGRADE);
  return pass('Tools', `gh: ${found.stdout.trim().split('\n')[0]}`);
}

/**
 * Whether the coder's token reaches the repository, may push, and is let in. The facts come back
 * when the repository could be read, for the checks that follow.
 */
export async function coderAccess(repo: string, forge: ForgeAdapter): Promise<{ line: CheckLine; facts?: RepositoryFacts }> {
  const area = 'Code host';
  let facts: RepositoryFacts;
  try {
    facts = await forge.repository(repo);
  } catch (error) {
    if (!(error instanceof ForgeError)) throw error;
    return { line: fail(area, `${repo}: not reachable: ${said(error)}`, "Check the name in the allow list, and that the coder's token covers this repository.") };
  }
  if (!facts.canPush) return { line: fail(area, `${repo}: reachable, but the coder's token may not push`, "Give the coder account the Write role on this repository (its Settings, Collaborators and teams), and its token read and write access to contents and pull requests of it."), facts };
  const refused = await notAdmitted(repo, 'coder', forge);
  return { line: refused ?? pass(area, `${repo}: reachable, the coder may push, default branch ${facts.defaultBranch}`), facts };
}

/** One repository of the allow list, as the code host shows it to the coder's token. */
export async function repository(repo: string, forge: ForgeAdapter, deps: Pick<DoctorDeps, 'executor' | 'stacks' | 'environment'>): Promise<CheckLine[]> {
  const area = 'Code host';
  const lines: CheckLine[] = [];
  /** Ask the code host; a refusal becomes a failed line and ends this repository's checks. */
  const ask = async <T>(what: string, remedy: string, question: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await question();
    } catch (error) {
      if (!(error instanceof ForgeError)) throw error;
      lines.push(fail(area, `${repo}: ${what}: ${said(error)}`, remedy));
      return undefined;
    }
  };

  const access = await coderAccess(repo, forge);
  lines.push(access.line);
  const { facts } = access;
  if (!facts) return lines;

  const text = await ask(`${REPO_CONFIG_FILE} could not be read`, "Check the token's access to the repository's contents.", () =>
    forge.fileOnBranch(repo, facts.defaultBranch, REPO_CONFIG_FILE),
  );
  if (text === undefined) return lines;
  if (text === null) {
    lines.push(fail('Repo config', `${repo}: no ${REPO_CONFIG_FILE} on ${facts.defaultBranch}`, `Add ${REPO_CONFIG_FILE} at the root of the repository, on its default branch.`));
    return lines;
  }
  let config: RepoConfig;
  try {
    config = parseRepoConfig(text, `${repo}:${REPO_CONFIG_FILE}`);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    lines.push(fail('Repo config', said(error), `Correct ${REPO_CONFIG_FILE} on ${facts.defaultBranch}.`));
    return lines;
  }
  lines.push(
    deps.stacks[config.stack]
      ? pass('Repo config', `${repo}: ${REPO_CONFIG_FILE} is valid, stack ${config.stack}, base branch ${config.baseBranch}`)
      : fail('Repo config', `${repo}: stack ${config.stack}, and this runtime has no such stack adapter`, `Use one of: ${Object.keys(deps.stacks).join(', ')}.`),
  );
  // Optional (decided 2026-11-21): without the block the check is off, which is said, not failed.
  lines.push(
    pass(
      'Repo config',
      config.slowTests
        ? `${repo}: the slow-suite check times the step "${config.slowTests.step}", at most ${config.slowTests.ceilingSeconds} seconds`
        : `${repo}: the slow-suite check is off, since ${REPO_CONFIG_FILE} has no slow_tests`,
    ),
  );
  if (config.isolation === 'container') {
    // The container CLI runs with the runtime's own PATH, as gh does.
    const docker = await deps.executor.run({ command: { argv: ['docker', 'version', '--format', '{{.Server.Version}}'] }, cwd: '/', env: { PATH: deps.environment.PATH ?? '', HOME: deps.environment.HOME ?? '' }, timeoutMs: CHECK_TIMEOUT_MS }).catch(() => undefined);
    lines.push(
      docker?.exitCode === 0
        ? pass('Repo config', `${repo}: isolation container, image ${config.containerImage}, Docker ${docker.stdout.trim()} answers`)
        : fail('Repo config', `${repo}: isolation container, and the Docker daemon does not answer`, 'Install Docker where the runtime finds it and start it, or set isolation: host. The image must hold the repository\'s toolchain and the agent tools; each job\'s person\'s logins are mounted into it.'),
    );
  }

  if (config.requiredChecks.source === 'list') {
    lines.push(pass(area, `${repo}: required checks from the list in ${REPO_CONFIG_FILE}: ${config.requiredChecks.names.join(', ')}`));
  } else {
    const names = await ask(
      `the ruleset of ${config.baseBranch} could not be read`,
      `On a free GitHub account a private repository has no rulesets. Make the repository public, upgrade the plan, or write required_checks: { source: list, names: [...] } in ${REPO_CONFIG_FILE}.`,
      () => forge.requiredChecks(repo, config.baseBranch),
    );
    if (names !== undefined) {
      lines.push(
        names.length > 0
          ? pass(area, `${repo}: the ruleset of ${config.baseBranch} requires: ${names.join(', ')}`)
          : fail(area, `${repo}: no ruleset requires a check on ${config.baseBranch}`, `Add a branch ruleset on ${config.baseBranch} with the required status checks, or write them as a list in ${REPO_CONFIG_FILE}.`),
      );
    }
  }

  // How a merge is handed over is read again before each merge; this says how it would go today.
  const way = await ask(`how ${config.baseBranch} takes a merge could not be read`, "Give the coder's token access that shows the repository's merge settings.", () =>
    forge.mergeWay(repo, config.baseBranch),
  );
  if (way?.kind === 'queue') {
    lines.push(pass(area, `${repo}: ${config.baseBranch} takes merges through its merge queue`));
  } else if (way !== undefined) {
    if (facts.autoMergeAllowed === undefined) {
      lines.push(fail(area, `${repo}: the code host does not say whether auto-merge is allowed`, "Give the coder's token access that shows the repository's merge settings, or check the setting by hand."));
    } else {
      lines.push(
        facts.autoMergeAllowed
          ? pass(area, `${repo}: auto-merge is allowed, and merges by ${way.method}`)
          : fail(area, `${repo}: auto-merge is not allowed, and ${config.baseBranch} has no merge queue`, 'Turn on "Allow auto-merge" in the repository\'s settings, or add a merge queue to the branch\'s ruleset.'),
      );
    }
  }

  const labelled = await ask(`the label ${config.autoMergeLabel} could not be looked up`, "Check the token's access to the repository's pull requests.", () =>
    forge.hasLabel(repo, config.autoMergeLabel),
  );
  if (labelled !== undefined) {
    lines.push(
      labelled
        ? pass(area, `${repo}: the label ${config.autoMergeLabel} exists`)
        : // Quoted for the shell, since a label's name may hold a space, as `aaw: auto-merge` does.
          fail(area, `${repo}: no label ${config.autoMergeLabel}`, `Create it: gh label create '${config.autoMergeLabel.replaceAll("'", "'\\''")}' --repo ${repo}`),
    );
  }
  return lines;
}

function said(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
