import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Document, isMap, parseDocument } from 'yaml';
import { ForgeError, type ForgeAdapter } from '../../adapters/forge/forge.js';
import type { HarnessAdapter } from '../../adapters/harness/harness.js';
import type { StackAdapter } from '../../adapters/stack/stack.js';
import { parseConfig, type Config } from '../config/config.js';
import { EnvFileError, readEnvFile } from '../config/env-file.js';
import { resolveFrom } from '../config/paths.js';
import { ConfigError } from '../config/reader.js';
import { wrongAccount } from '../config/runtime-user.js';
import { render, type CheckLine } from '../doctor/check.js';
import { coderAccess, repository, reviewerAccess, runDoctor, type DoctorDeps } from '../doctor/doctor.js';
import type { Executor } from '../executor/executor.js';
import { ListedEnvError, listedEnvironment } from '../executor/listed-env.js';
import { TeampackNotFoundError, loadTeampack, type Teampack } from '../teampack/teampack.js';
import { PeopleError, addPerson, type AddIo } from '../people/add.js';
import { harnessesUsed } from '../people/people.js';
import { REPO_CONFIG_FILE } from '../repo/repo-config.js';
import { ProposalError, proposeRepoConfig } from './repo-config.js';
import { Screen, type ScreenOptions } from './screen.js';
import { GH_UPGRADE, ghVersionProblem } from '../gh-version.js';
import { gitIdentity, identityLines, noreplyAddress } from '../git-identity.js';
import { UNIT, journalLine } from '../logs.js';

/** Setup stops here. The message says what to do; running setup again picks up at this step. */
export class SetupStop extends Error {}

export interface SetupDeps {
  io: AddIo;
  /** The account setup runs as. */
  user: string;
  /** That account's home folder, where the service file is written. */
  home: string;
  /** The version of Node running setup, as process.versions.node. */
  nodeVersion: string;
  /** The environment setup was started from, which the config's env lists pick from. */
  environment: Record<string, string | undefined>;
  executor: Executor;
  harnesses: Record<string, HarnessAdapter>;
  stacks: Record<string, StackAdapter>;
  forge: (token: string) => ForgeAdapter;
  /** The example teampack shipped with AgentsAtWork, copied as the first teampack. */
  exampleTeampack: string;
  /** How the service starts the runtime: Node and the command's script, both absolute. */
  command: readonly [string, string];
  /** Whether the dashboard answers its health check at the address. */
  healthy: (url: string) => Promise<boolean>;
  now?: () => Date;
  /** How the terminal is drawn: its width and whether it takes colour (decision 20). */
  screen?: ScreenOptions;
}

/** Where each program setup needs is installed from: its own instructions, which stay right as they change (setup decision 15). */
const INSTALL_PAGES: Record<string, string> = {
  node: 'https://nodejs.org/en/download',
  git: 'https://git-scm.com/downloads',
  gh: 'https://cli.github.com/',
  'claude-code': 'https://code.claude.com/docs/en/setup',
  codex: 'https://learn.chatgpt.com/docs/codex/cli',
  opencode: 'https://opencode.ai/docs/',
};

/**
 * The line that installs each agent tool setup offers to install (decision 21): run as the runtime's
 * account, with no sudo, each putting the program in ~/.local/bin, from the tool's own instructions
 * as checked on 2026-11-28. Codex is installed with npm, whose prefix getting-started sets to
 * ~/.local, since the page does not say where its curl installer puts it. OpenCode has none: the
 * adapter was built against OpenCode 1, whose npm package needs an install script that npm may
 * refuse, and its curl installer puts it outside ~/.local/bin, so it keeps its link.
 */
const INSTALL_LINES: Record<string, string> = {
  'claude-code': 'curl -fsSL https://claude.ai/install.sh | bash',
  codex: 'npm install -g @openai/codex',
};

/**
 * Where the models of each agent tool are listed, for the tools setup suggests no model for
 * (decision 19): which models work depends on the team's plan or provider and changes often.
 */
const MODEL_PAGES: Record<string, string> = {
  codex: 'https://learn.chatgpt.com/docs/models',
  opencode: 'https://opencode.ai/docs/models/',
};

/** The token permissions of each account (docs/operations.md), as GitHub's template link names them. */
const PERMISSIONS = {
  coder: { contents: 'write', pull_requests: 'write', issues: 'write', actions: 'read', checks: 'read', statuses: 'read' },
  reviewer: { contents: 'read', pull_requests: 'write' },
} as const;

/** Each permission as GitHub's token page names it. */
const PERMISSION_NAMES = {
  contents: 'Contents',
  pull_requests: 'Pull requests',
  issues: 'Issues',
  actions: 'Actions',
  checks: 'Checks',
  statuses: 'Commit statuses',
} as const;

/**
 * `agentsatwork setup` (DESIGN.md section 13, Setup, decisions 1 to 20): a walkthrough in the
 * terminal, on the server, as the runtime's own account, with no agent session except the one-turn
 * check of each login. Every run checks each step from the top and starts at the first that does not
 * hold, so it can be stopped anywhere and run again; what was entered is in the files it wrote (the
 * runtime config, the secrets file, the people folders), so nothing is asked twice. It never uses
 * sudo, creates nothing on GitHub, and files no issue.
 */
export async function runSetup(file: string, setupDeps: SetupDeps): Promise<void> {
  const deps: Run = { ...setupDeps, ui: new Screen(setupDeps.io, setupDeps.screen) };
  deps.io.out(`\n AgentsAtWork setup, writing ${file}\n\n`);
  deps.ui.explain('Each step is checked from the top, and a step that holds is passed over: stop at any time and run setup again.');
  const draft = new Draft(file);
  await account(draft, deps);
  places(draft, deps);
  const teampack = await teampackStep(draft, deps);
  await programs(draft, teampack, deps);
  const repo = await playground(draft, deps);
  const coderToken = await githubAccount('coder', draft, repo, deps);
  const reviewerToken = await githubAccount('reviewer', draft, repo, deps);
  await repoConfig(draft, repo, deps.forge(coderToken), deps);
  await codeHost(repo, deps.forge(coderToken), deps.forge(reviewerToken), deps);
  const config = await firstPerson(draft, teampack, deps);
  await doctor(config, deps);
  await service(config, deps);
  finish(config, repo, deps);
}

/**
 * The runtime config as setup builds it: read loosely, since the strict reader refuses a file with
 * any setting missing, and written back after every answer, comments kept.
 */
class Draft {
  private doc: Document;

  constructor(readonly file: string) {
    this.doc = new Document({});
    if (!existsSync(file)) return;
    const read = parseDocument(readFileSync(file, 'utf8'));
    if (read.errors.length > 0) throw new SetupStop(`${file} is not valid YAML: ${read.errors[0]!.message}`);
    if (isMap(read.contents)) this.doc = read;
  }

  get dir(): string {
    return dirname(this.file);
  }

  /** A setting as plain data, or undefined when it is not written. */
  get(...path: string[]): unknown {
    let value: unknown = this.doc.toJS();
    for (const key of path) value = typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[key] : undefined;
    return value;
  }

  text(...path: string[]): string | undefined {
    const value = this.get(...path);
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
  }

  /** A path setting, resolved as the config resolves it: from the config file's folder. */
  path(key: string): string | undefined {
    const value = this.text(key);
    return value === undefined ? undefined : resolveFrom(this.dir, value);
  }

  set(path: string[], value: unknown, flow = false): void {
    this.doc.setIn(path, this.doc.createNode(value, { flow }));
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(this.file, this.doc.toString());
  }

  /** The whole config through the strict reader, once every setting is written. */
  config(): Config {
    try {
      return parseConfig(readFileSync(this.file, 'utf8'), this.file);
    } catch (error) {
      if (error instanceof ConfigError || error instanceof EnvFileError) throw new SetupStop(`${error.message}\nCorrect ${this.file}, and run setup again.`);
      throw error;
    }
  }
}

/** The steps, for the "Step N of 12" headings (setup decision 20). */
const STEPS = 12;

/** The deps of one run, with its screen. */
type Run = SetupDeps & { ui: Screen };

/** A step that holds: its check line. */
function ok(deps: Run, label: string, found: string): void {
  deps.ui.ok(label, found);
}

/** Step 1, the account (decisions 2 and 12): named once in the config, and setup runs as nobody else. */
async function account(draft: Draft, deps: Run): Promise<void> {
  let name = draft.text('runtime_user');
  if (name === undefined) {
    deps.ui.heading(1, STEPS, 'The account');
    deps.ui.explain("The runtime runs as an account made for it, which holds nothing else: the clone, the agent logins, the secrets file, and the service all belong to it, and an agent reaches nothing of a person's.");
    name = await deps.ui.ask('Name of that account', 'agentsatwork');
    if (!/^[a-z_][a-z0-9_-]*\$?$/.test(name) || name.length > 32) throw new SetupStop(`"${name}" is not a Linux account name: lower case letters, digits, _ and -, at most 32.`);
    if (name !== deps.user) {
      throw new SetupStop(
        [
          `Setup runs as ${deps.user}, not as ${name}. Make the account, switch to it, clone AgentsAtWork there, and run setup again:`,
          '',
          `  sudo useradd --create-home --shell /bin/bash ${name}`,
          `  sudo -iu ${name}`,
          '',
          'Setup never uses sudo itself; a person who may runs these lines.',
        ].join('\n'),
      );
    }
    draft.set(['runtime_user'], name);
  }
  const wrong = wrongAccount(name, draft.file, deps.user);
  if (wrong !== null) throw new SetupStop(wrong);
  ok(deps, 'account', `setup runs as ${name}, as runtime_user says`);
}

/**
 * Step 4, the programs setup and the runtime need (decisions 15, 19, and 21): Node, git, gh, and
 * each agent tool the teampack's roles use, as a session would find it. A missing agent tool with an
 * install line is offered to be installed there and then, as this account; every program still
 * missing is named with its install page in one stop. The teampack is read as it stands on every run, so
 * a teampack moved to another tool later is checked too.
 */
async function programs(draft: Draft, teampack: Teampack, deps: Run): Promise<void> {
  const missing: string[] = [];
  const major = Number(deps.nodeVersion.split('.')[0]);
  if (!(major >= 24)) missing.push(`Node ${deps.nodeVersion} is too old; AgentsAtWork needs Node 24 or newer. Install it: ${INSTALL_PAGES.node}`);
  for (const name of ['git', 'gh']) {
    const found = await deps.executor.run({ command: { shell: `command -v ${name}` }, cwd: '/', env: { PATH: deps.environment.PATH ?? '' }, timeoutMs: 30_000 });
    if (found.exitCode !== 0) {
      missing.push(`${name} is not installed. Install it: ${INSTALL_PAGES[name]}`);
      continue;
    }
    if (name === 'gh') {
      const version = await deps.executor.run({ command: { argv: ['gh', '--version'] }, cwd: '/', env: { PATH: deps.environment.PATH ?? '' }, timeoutMs: 30_000 });
      const old = ghVersionProblem(version.stdout);
      if (old !== null) missing.push(`${old}. ${GH_UPGRADE}`);
    }
  }

  const env = sessionEnv(draft, deps);
  const tools: string[] = [];
  let headed = false;
  for (const id of harnessesUsed(teampack)) {
    const roles = Object.entries(teampack.roles)
      .filter(([, role]) => role.harness === id)
      .map(([name]) => name);
    const uses = `The ${roles.join(', ')} ${roles.length === 1 ? 'role uses' : 'roles use'} it`;
    const harness = deps.harnesses[id];
    if (!harness) {
      missing.push(`The teampack's roles use the agent tool ${id}, and this version has no such harness adapter. Use one of ${Object.keys(deps.harnesses).join(', ')} in ${teampack.file}.`);
      continue;
    }
    const check = async () => (await harness.check({ executor: deps.executor, env, cwd: draft.dir }))[0];
    const program = await check();
    if (program?.passed) {
      tools.push(program.found);
      continue;
    }
    const notFound = `${program?.found ?? `${id} did not answer`}. ${uses}.`;
    const line = INSTALL_LINES[id];
    if (line === undefined) {
      missing.push(`${notFound} Install it: ${INSTALL_PAGES[id] ?? 'see its own documentation'}`);
      continue;
    }
    if (!headed) deps.ui.heading(4, STEPS, 'Programs');
    headed = true;
    deps.ui.say(notFound);
    if (!(await yes(`Install ${id} now, with its own installer, as ${deps.user}?`, deps))) {
      deps.io.out('\n');
      missing.push(`${notFound} Install it: ${INSTALL_PAGES[id]}`);
      continue;
    }
    deps.ui.say(`\n  ${line}\n`);
    const exit = await deps.io.runInTerminal(['bash', '-c', line], deps.home, env);
    deps.io.out('\n');
    if (exit !== 0) {
      missing.push(`The installer of ${id} ended with exit code ${exit}. ${uses}. Install it by hand: ${INSTALL_PAGES[id]}`);
      continue;
    }
    const installed = await check();
    if (installed?.passed) tools.push(installed.found);
    else {
      missing.push(
        `${id} was installed, but ${installed?.found ?? `${id} did not answer`}. The installer puts it in ${join(deps.home, '.local', 'bin')}, which must be on the PATH setup is started with, since session_env passes that PATH on. Log in to ${deps.user} again, which adds that folder once it exists, and run setup again.`,
      );
    }
  }
  if (missing.length > 0) throw new SetupStop(`${missing.join('\n')}\nRun setup again once ${missing.length === 1 ? 'it is' : 'they are'} installed.`);
  ok(deps, 'programs', `Node ${deps.nodeVersion}, git, gh`);
  for (const found of tools) ok(deps, 'agent tool', found);
}

/** A yes or no, yes on Enter, asked again on any other answer. */
async function yes(question: string, deps: Run): Promise<boolean> {
  for (;;) {
    const answer = (await deps.ui.ask(`${question} (y/n)`, 'y')).toLowerCase();
    if (answer === 'y' || answer === 'yes') return true;
    if (answer === 'n' || answer === 'no') return false;
  }
}

/** Step 2, where things live, and the settings with a working value, written once and edited by hand later. */
function places(draft: Draft, deps: Run): void {
  const defaults: [string, unknown, boolean][] = [
    ['secrets_file', 'env', false],
    ['people', [], true],
    ['runtime_root', 'state', false],
    ['database', 'sqlite', false],
    ['dry_run', true, false],
    ['max_concurrent_jobs', 1, false],
    ['command_env', ['PATH', 'HOME'], true],
    ['session_env', ['PATH', 'HOME'], true],
    // A teampack in a repository of its own, and the job that learns into it, are added later by
    // hand (DESIGN.md section 14, item 11): setup writes nothing to GitHub.
    ['teampack_repo', 'none', false],
    ['teampack_learning', { enabled: false }, true],
    ['tracker', { kind: 'github' }, true],
    ['attachments', { max_files: 10, max_total_mb: 50, kinds: { png: 10, jpg: 10, jpeg: 10, gif: 10, webp: 10, pdf: 20, md: 10, txt: 10, log: 10 } }, false],
    ['notify', { enabled: false }, true],
    ['dashboard', { bind: '127.0.0.1:5199' }, false],
    ['telemetry', { enabled: false }, true],
  ];
  const written = defaults.filter(([key]) => draft.get(key) === undefined);
  for (const [key, value, flow] of written) draft.set([key], value, flow);
  if (written.length > 0) {
    deps.ui.heading(2, STEPS, 'Where things live');
    deps.ui.explain(`Wrote the settings that have a working value (${written.map(([key]) => key).join(', ')}). Edit them in ${draft.file} at any time.`);
  }

  const secrets = draft.path('secrets_file')!;
  if (!existsSync(secrets)) {
    mkdirSync(dirname(secrets), { recursive: true, mode: 0o700 });
    writeFileSync(secrets, '# Secrets of AgentsAtWork, one KEY=VALUE per line. Keep the mode at 600.\n', { mode: 0o600 });
  }
  readSecrets(secrets);
  ok(deps, 'places', `secrets in ${secrets}, state in ${draft.path('runtime_root')}, dry run ${draft.get('dry_run') === true ? 'on' : 'off'}`);
}

function readSecrets(file: string): Record<string, string> {
  try {
    return readEnvFile(file);
  } catch (error) {
    if (error instanceof EnvFileError) throw new SetupStop(error.message);
    throw error;
  }
}

/** Set one KEY=VALUE in the secrets file, replacing a line of the same key, and keep it at mode 600. */
function setSecret(file: string, key: string, value: string): void {
  const lines = existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter((line, index, all) => line !== '' || index < all.length - 1) : [];
  const kept = lines.filter((line) => line.split('=')[0]?.trim() !== key);
  writeFileSync(file, `${[...kept, `${key}=${value}`].join('\n')}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
}

/**
 * Step 3, the teampack (decision 19): a copy of the example teampack beside the config, every role on the
 * agent tool the team uses, made the team's own later with onboard. The answers are asked before
 * anything is written, and `teampack` is set in the config last, so a run stopped halfway asks again.
 * A config that already names a teampack is asked nothing.
 */
async function teampackStep(draft: Draft, deps: Run): Promise<Teampack> {
  if (draft.get('teampack') === undefined) {
    deps.ui.heading(3, STEPS, 'The teampack');
    const example = loadTeampack(deps.exampleTeampack);
    const tool = await askTool(example, deps);
    const models: Record<string, string> = {};
    for (const role of Object.keys(example.roles)) models[role] = await askModel(role, tool, example, deps);
    const copy = join(draft.dir, 'teampack');
    if (!existsSync(copy)) cpSync(deps.exampleTeampack, copy, { recursive: true });
    setRoles(join(copy, 'teampack.yaml'), tool, models);
    deps.io.out('\n');
    deps.ui.explain(`Copied the example teampack to ${copy}, every role on ${tool}. agentsatwork onboard makes it your team's own; roles on different tools are set in its teampack.yaml.`);
    draft.set(['teampack'], 'teampack');
  }
  try {
    const teampack = loadTeampack(draft.path('teampack')!);
    ok(deps, 'teampack', `${teampack.name} version ${teampack.version}, ${Object.keys(teampack.roles).length} roles`);
    return teampack;
  } catch (error) {
    if (error instanceof ConfigError || error instanceof TeampackNotFoundError) throw new SetupStop(`${error.message}\nCorrect the teampack, or point teampack in ${draft.file} at the right folder.`);
    throw error;
  }
}

/** The agent tool every role runs on, one of the harness adapters, suggesting the example teampack's own. */
async function askTool(example: Teampack, deps: Run): Promise<string> {
  const tools = Object.keys(deps.harnesses);
  const suggested = harnessesUsed(example).find((id) => tools.includes(id)) ?? tools[0]!;
  deps.ui.explain('The agents run on an agent tool your team already uses, each job on the subscription of the person whose issue it is. Every role of the teampack gets the tool you name; roles on different tools are a later edit of the teampack.');
  return deps.ui.choose('Which agent tool does your team use?', tools, suggested);
}

/**
 * A role's model. The example teampack's model is suggested when its role is on the same tool; for the
 * other tools nothing is suggested (decision 19), and the person names it from the tool's own list.
 */
async function askModel(role: string, tool: string, example: Teampack, deps: Run): Promise<string> {
  const exampleRole = example.roles[role]!;
  const suggested = exampleRole.harness === tool ? exampleRole.model : undefined;
  if (role === Object.keys(example.roles)[0]) {
    deps.io.out('\n');
    if (suggested === undefined) {
      const format = tool === 'opencode' ? ' as provider/model' : '';
      deps.ui.explain(`Name each role's model${format}, as ${tool} knows it. Setup suggests none for ${tool}: which models work depends on your plan, and they change often. ${tool}'s models:\n  ${MODEL_PAGES[tool] ?? 'see its own documentation'}`);
    } else deps.ui.explain("Each role's model. Press Enter to take the suggested one.");
  }
  for (;;) {
    const answer = await deps.ui.ask(`Model for the ${role}`, suggested);
    if (answer !== '') return answer;
  }
}

/** Write the tool and each role's model into a teampack.yaml, its comments kept. */
function setRoles(file: string, tool: string, models: Record<string, string>): void {
  const doc = parseDocument(readFileSync(file, 'utf8'));
  for (const [role, model] of Object.entries(models)) {
    doc.setIn(['roles', role, 'harness'], tool);
    doc.setIn(['roles', role, 'model'], model);
  }
  writeFileSync(file, doc.toString());
}

/**
 * Step 5, the playground (decision 9): any repository the person chooses, with a copy of one of
 * their own recommended, so the original is never touched.
 */
async function playground(draft: Draft, deps: Run): Promise<string> {
  const listed = draft.get('repos');
  if (!Array.isArray(listed) || listed.length === 0) {
    deps.ui.heading(5, STEPS, 'The playground');
    deps.ui.explain(
      [
        'The first jobs run in one GitHub repository of your choice, the playground. Any repository works, and while dry_run is on nothing is pushed or opened in it.',
        '',
        "We recommend a copy of one of your own repositories: the agents work on code like yours, and the original is never touched. Once you are comfortable, switch to your real repositories, or add them beside it, in the repos list of the config.",
        '',
        'Later steps check that the coder and reviewer accounts can reach it and that its settings hold: GitHub Actions on (off on a fork) with the secrets its CI uses, a ruleset with required checks, and auto-merge.',
        '',
        'Type it as owner/name, the part of its address after github.com/: for https://github.com/acme/api, type acme/api.',
      ].join('\n'),
    );
    // Its address, pasted whole, is taken too.
    const repo = (await deps.ui.ask('The playground repository (owner/name)')).replace(/^(https?:\/\/)?(www\.)?github\.com\//, '').replace(/(\.git)?\/?$/, '');
    if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(repo)) throw new SetupStop(`"${repo}" is not owner/name.`);
    draft.set(['repos'], [repo], true);
  }
  const repo = String((draft.get('repos') as unknown[])[0]);
  ok(deps, 'playground', repo);
  return repo;
}

/**
 * Steps 6 and 7, the two GitHub accounts (decision 16): what each is for, its login, a link that
 * opens GitHub's new token page filled in, and the token, pasted hidden, checked as doctor checks it.
 */
async function githubAccount(who: 'coder' | 'reviewer', draft: Draft, repo: string, deps: Run): Promise<string> {
  const { io } = deps;
  const variable = who === 'coder' ? 'CODER_PAT' : 'REVIEWER_PAT';
  const secrets = draft.path('secrets_file')!;
  let login = draft.text('forge', who);
  let token: string | undefined = readSecrets(secrets)[variable];
  if (login === undefined || token === undefined) deps.ui.heading(who === 'coder' ? 6 : 7, STEPS, `The ${who} account`);
  if (login === undefined) {
    deps.ui.explain(
      who === 'coder'
        ? `The coder account pushes the agents' commits and opens the pull requests. It is a GitHub account of its own, with its own email, never a person's, and needs the Write role on ${repo}.`
        : `The reviewer account approves the pull requests. GitHub refuses an approval by a pull request's author, so it is a second account of its own, with its own email, and needs the Write role on ${repo} so its approval counts.`,
    );
    login = (await deps.ui.ask(`GitHub username of the ${who} account, as in github.com/<username>`)).replace(/^@/, '');
    if (!/^[A-Za-z0-9](?:-?[A-Za-z0-9])*$/.test(login) || login.length > 39) throw new SetupStop(`"${login}" is not the name of a GitHub account.`);
    if (who === 'reviewer' && login.toLowerCase() === draft.text('forge', 'coder')?.toLowerCase()) throw new SetupStop('The reviewer must be another account than the coder: GitHub refuses an approval by the pull request\'s author.');
    if (draft.get('forge', 'kind') === undefined) draft.set(['forge', 'kind'], 'github');
    draft.set(['forge', who], login);
  }

  for (;;) {
    if (token === undefined) {
      io.out('\n');
      deps.ui.explain(`Sign in to GitHub as ${login}, open this link, choose "Only select repositories" and ${repo} (the link cannot choose them), check the page, and generate the token:`);
      deps.ui.say(`  ${tokenLink(who, repo)}\n`);
      deps.ui.explain(
        `The link fills in these repository permissions; check them on the page before generating (Metadata, read-only, GitHub adds itself):\n${Object.entries(PERMISSIONS[who])
          .map(([name, level]) => `  ${PERMISSION_NAMES[name as keyof typeof PERMISSION_NAMES]}: ${level === 'write' ? 'Read and write' : 'Read-only'}`)
          .join('\n')}`,
      );
      token = (await io.askHidden(`   Paste the ${who}'s token here, then press Enter; it shows as stars (Enter alone stops): `)).trim();
      if (token === '') throw new SetupStop(`No token was given. Run setup again once the ${who}'s token is made.`);
      setSecret(secrets, variable, token);
    }
    const problem = await accountProblem(who, login, token, repo, draft, deps);
    if (problem === null) break;
    io.out(render([problem.line]));
    if (!problem.newToken) throw new SetupStop(`The ${who}'s token is kept. Run setup again once that is done; it checks the token again without asking.`);
    // Straight to the hidden prompt: a visible yes-or-no question here had a token pasted into it,
    // which printed the token on the screen.
    token = undefined;
  }
  ok(deps, who, `the token of ${login}, with write access to ${repo}`);
  if (who === 'coder') await commitIdentity(draft, deps.forge(token), deps);
  return token;
}

/**
 * Part of step 6: the name and email on the agents' commits, in this account's own git config,
 * where the sessions' git finds them. The coder account and its GitHub private address are offered,
 * so GitHub links the commits to the account that pushes them, and no real address is written into
 * a repository's history (decided by Kristian, 2026-11-28).
 */
async function commitIdentity(draft: Draft, coder: ForgeAdapter, deps: Run): Promise<void> {
  const env = sessionEnv(draft, deps);
  let identity = await gitIdentity(deps.executor, env);
  if (identity === null) {
    const { login, id } = await coder.identity();
    deps.io.out('\n');
    deps.ui.explain(
      `The agents' commits need a name and an email, which git keeps in ${deps.user}'s own git config. Without them every commit fails and a job stops at the push. We recommend the coder account with its GitHub private address: GitHub then links the commits to ${login}, and no real address goes into the history.`,
    );
    const name = await deps.ui.ask('Name on the commits', login);
    const email = await deps.ui.ask('Email on the commits', noreplyAddress(login, id));
    for (const [key, value] of [['user.name', name], ['user.email', email]] as const) {
      const set = await deps.executor.run({ command: { argv: ['git', 'config', '--global', key, value] }, cwd: '/', env, timeoutMs: 30_000 });
      if (set.exitCode !== 0) throw new SetupStop(`git config --global ${key} failed: ${set.stderr.trim() || `exit code ${set.exitCode}`}`);
    }
    identity = await gitIdentity(deps.executor, env);
    if (identity === null) throw new SetupStop(`git still has no name and email with the HOME that session_env passes on. Set them as ${deps.user}: ${identityLines(name, email)}, and run setup again.`);
  }
  ok(deps, 'commits', `git commits as ${identity}`);
}

/** The environment a session gets, as the draft's session_env lists it. */
function sessionEnv(draft: Draft, deps: Run): Record<string, string> {
  try {
    return listedEnvironment('session_env', (draft.get('session_env') as string[] | undefined) ?? [], draft.file, deps.environment);
  } catch (error) {
    if (error instanceof ListedEnvError) throw new SetupStop(`${error.message}\nSet it where setup is started, or take it off session_env.`);
    throw error;
  }
}

/** GitHub's new fine-grained token page, filled in by its template parameters (since 2025-08-26). */
export function tokenLink(who: 'coder' | 'reviewer', repo: string): string {
  const params = new URLSearchParams({
    name: `agentsatwork ${who}`,
    description: `The ${who} account of AgentsAtWork, for ${repo}`,
    target_name: repo.split('/')[0]!,
    expires_in: '366',
    ...PERMISSIONS[who],
  });
  return `https://github.com/settings/personal-access-tokens/new?${params.toString()}`;
}

/** What is wrong with an account's token, and whether a new token is the fix; null when nothing is. */
async function accountProblem(who: 'coder' | 'reviewer', login: string, token: string, repo: string, draft: Draft, deps: SetupDeps): Promise<{ line: CheckLine; newToken: boolean } | null> {
  const fail = (found: string, remedy: string, newToken = true) => ({ line: { area: 'Identities', passed: false, found: `${who}: ${found}`, remedy }, newToken });
  const forge = deps.forge(token);
  let seen: string;
  try {
    seen = (await forge.identity()).login;
  } catch (error) {
    if (!(error instanceof ForgeError)) throw error;
    return fail(`GitHub refused the token: ${error.message}`, `Make a new token as ${login}.`);
  }
  if (seen.toLowerCase() !== login.toLowerCase()) {
    return fail(`the token is of ${seen}, and the ${who} is ${login}`, `Make the token while signed in as ${login}. If ${login} is the wrong name, correct forge.${who} in ${draft.file} and run setup again.`);
  }
  if (who === 'reviewer' && seen.toLowerCase() === draft.text('forge', 'coder')?.toLowerCase()) {
    return fail("the token is of the coder's own account", 'Make the token as the reviewer account.');
  }
  const line = who === 'reviewer' ? await reviewerAccess(repo, forge) : (await coderAccess(repo, forge)).line;
  if (line.passed) return null;
  // A token waiting for an organization owner's approval is right; only the owner can let it in. An
  // account without the Write role is fixed on the repository, not with a new token, and its token
  // is kept for the next run to check again.
  const waiting = line.found.includes('reads only what anyone may read');
  const role = line.found.includes('may not push') || line.found.includes('has no write access');
  return { line: { ...line, found: `${who}: ${line.found}` }, newToken: !waiting && !role };
}

/**
 * Step 8, the repository config (decision 9): read from the default branch; when there is none, one
 * is proposed with the stack detected and the commands for the person to confirm, written beside
 * the config for them to commit. Setup writes nothing to GitHub.
 */
async function repoConfig(draft: Draft, repo: string, forge: ForgeAdapter, deps: Run): Promise<void> {
  const facts = await forge.repository(repo);
  const text = await forge.fileOnBranch(repo, facts.defaultBranch, REPO_CONFIG_FILE);
  const proposal = join(draft.dir, `proposed${REPO_CONFIG_FILE}`);
  if (text !== null) {
    ok(deps, 'repository config', `${repo} has ${REPO_CONFIG_FILE} on ${facts.defaultBranch}`);
    if (existsSync(proposal)) rmSync(proposal);
    return;
  }
  if (!existsSync(proposal)) {
    deps.ui.heading(8, STEPS, 'The repository config');
    try {
      await proposeRepoConfig({ repo, defaultBranch: facts.defaultBranch, out: proposal, remoteUrl: forge.remoteUrl(repo), io: deps.io, executor: deps.executor, stacks: deps.stacks, environment: deps.environment });
    } catch (error) {
      if (error instanceof ProposalError || error instanceof ConfigError) throw new SetupStop(`${error.message}\nRun setup again to be asked again, or write ${REPO_CONFIG_FILE} by hand (docs/operations.md says what goes in it).`);
      throw error;
    }
  }
  throw new SetupStop(
    [
      `${repo} has no ${REPO_CONFIG_FILE} on ${facts.defaultBranch}. The proposal is in ${proposal}.`,
      `Read it, commit it to ${facts.defaultBranch} of ${repo} as ${REPO_CONFIG_FILE}, and run setup again.`,
      `To be asked again instead, delete ${proposal}.`,
    ].join('\n'),
  );
}

/** Step 9, the repository's settings on GitHub, by doctor's own checks: the ruleset, auto-merge, the label, the reviewer's access. */
async function codeHost(repo: string, coder: ForgeAdapter, reviewer: ForgeAdapter, deps: Run): Promise<void> {
  const lines = [...(await repository(repo, coder, deps)), await reviewerAccess(repo, reviewer)];
  const failed = lines.filter((line) => !line.passed);
  if (failed.length > 0) {
    deps.ui.heading(9, STEPS, "The playground's settings");
    deps.io.out(render(failed));
    throw new SetupStop(`Setup creates nothing on GitHub: a person with admin rights on ${repo} does the above, and runs setup again. A required check runs only where GitHub Actions is turned on.`);
  }
  ok(deps, 'code host', `${repo} has its ruleset, auto-merge, and label, and the reviewer's approval counts`);
}

/** Step 10, the first person (decision 8): `people add` for whoever runs setup, their own logins checked by a session of one turn. */
async function firstPerson(draft: Draft, teampack: Teampack, deps: Run): Promise<Config> {
  let config = draft.config();
  if (config.people.length === 0) {
    deps.ui.heading(10, STEPS, 'You, the first person');
    deps.ui.explain('Each job runs on the agent logins of the person whose issue it is: their own subscription, so what each spent can be seen. Add yourself first; colleagues are added later with agentsatwork people add <email>.');
    const email = await deps.ui.ask('Your email');
    try {
      await addPerson(email, config, { teampack, harnesses: deps.harnesses, executor: deps.executor, environment: deps.environment, io: deps.io, ...(deps.now ? { now: deps.now } : {}) });
    } catch (error) {
      if (error instanceof PeopleError) throw new SetupStop(error.message);
      throw error;
    }
    config = draft.config();
  }
  ok(deps, 'people', config.people.map((person) => person.email).join(', '));
  return config;
}

/** Step 11, every check doctor makes. */
async function doctor(config: Config, deps: Run): Promise<void> {
  const doctorDeps: DoctorDeps = { executor: deps.executor, harnesses: deps.harnesses, stacks: deps.stacks, forge: deps.forge, environment: deps.environment, ...(deps.now ? { now: deps.now } : {}) };
  const lines = await runDoctor(config, doctorDeps);
  const failed = lines.filter((line) => !line.passed);
  if (failed.length > 0) {
    deps.ui.heading(11, STEPS, 'Doctor');
    deps.io.out(render(failed));
    throw new SetupStop(`${failed.length} of doctor's ${lines.length} checks failed. Do what each says, and run setup again.`);
  }
  ok(deps, 'doctor', `all ${lines.length} checks passed`);
}


/** The systemd unit (decision 10): a system unit, run as the runtime's account. */
export function unitFile(config: Config, deps: Pick<SetupDeps, 'command' | 'environment' | 'home'>): string {
  return [
    '[Unit]',
    'Description=AgentsAtWork runtime',
    'After=network-online.target',
    'Wants=network-online.target',
    '',
    '[Service]',
    `User=${config.runtimeUser}`,
    `WorkingDirectory=${dirname(config.file)}`,
    // The env lists of the config pick from what the runtime is started with.
    `Environment=PATH=${deps.environment.PATH ?? '/usr/local/bin:/usr/bin:/bin'}`,
    `Environment=HOME=${deps.home}`,
    `ExecStart=${deps.command[0]} ${deps.command[1]} start --config ${config.file}`,
    'Restart=on-failure',
    'RestartSec=10',
    // A stop signals the runtime alone, which ends its own sessions and keeps them as cut off by the
    // stop; were systemd to signal the sessions too, they would end first and count as failed.
    // Anything still running after the timeout is killed and recovered at the next start.
    'KillMode=mixed',
    'TimeoutStopSec=60',
    '',
    '[Install]',
    'WantedBy=multi-user.target',
    '',
  ].join('\n');
}

/**
 * Step 12, the service (decision 10): the unit file written into the account's folder, the sudo lines
 * printed for a person who may run them, then a wait and a check that the service runs and the
 * dashboard answers. Setup never runs sudo.
 */
async function service(config: Config, deps: Run): Promise<void> {
  const run = (shell: string) => deps.executor.run({ command: { shell }, cwd: '/', env: { PATH: deps.environment.PATH ?? '' }, timeoutMs: 30_000 });
  if ((await run('command -v systemctl')).exitCode !== 0) {
    throw new SetupStop(`This machine has no systemd, and the runtime runs as a systemd service on the server. Run setup on the Linux server, or start the runtime by hand: agentsatwork start --config ${config.file}`);
  }
  const url = `http://${config.dashboard.host.includes(':') ? `[${config.dashboard.host}]` : config.dashboard.host}:${config.dashboard.port}`;
  const active = async () => (await run(`systemctl is-active --quiet ${UNIT}`)).exitCode === 0;
  if (!(await active())) {
    const unit = join(deps.home, `${UNIT}.service`);
    writeFileSync(unit, unitFile(config, deps));
    deps.ui.heading(12, STEPS, 'The service');
    deps.ui.explain(
      [
        'Your setup is almost complete. One last thing: the runtime runs as a service, so it starts when the server starts and starts again if it stops.',
        '',
        `Setup wrote the service file to ${unit}. Installing it needs root, which this account does not have on purpose. A user with root access (root, or an account that may use sudo) runs the following commands in another terminal, for example a second SSH session to this server. The last one lets ${config.runtimeUser} read the service's log, and nothing more, so agentsatwork logs works from its next login:`,
      ].join('\n'),
    );
    deps.ui.say([`  sudo cp ${unit} /etc/systemd/system/${UNIT}.service`, '  sudo systemctl daemon-reload', `  sudo systemctl enable --now ${UNIT}`, `  ${journalLine(config.runtimeUser)}`, ''].join('\n'));
    await deps.io.ask('   Press Enter here once they have run, and setup checks that the service runs. ');
    if (!(await active())) throw new SetupStop(`The service does not run. Its log says why: journalctl -u ${UNIT} -n 50\nRun setup again once it runs.`);
  }
  if (!(await deps.healthy(`${url}/healthz`))) throw new SetupStop(`The service runs, and the dashboard does not answer at ${url}. Its log says why: journalctl -u ${UNIT} -n 50`);
  ok(deps, 'service', `${UNIT} runs, and the dashboard answers at ${url}`);
}

/** The end (decisions 17 and 18): the SSH tunnel to the dashboard, and the first issue, which the person files as themselves. */
function finish(config: Config, repo: string, deps: Run): void {
  const port = config.dashboard.port;
  deps.io.out('\n Everything is checked, and the runtime runs.\n\n');
  deps.ui.explain(
    `The dashboard listens on this server only. To open it, run this on your own machine, not here, with the user and the address you SSH to this server with (and -i <key file> if you use a key):`,
  );
  deps.ui.say(`  ssh -N -L ${port}:127.0.0.1:${port} <user>@<server address>\n`);
  deps.ui.explain('It prints nothing and keeps running while the tunnel is open; Ctrl-C closes it.');
  deps.ui.explain('To follow the runtime\'s log on this server, readably, run agentsatwork logs (Ctrl-C stops it).');
  deps.ui.explain(
    `and open http://127.0.0.1:${port}/dashboard there.\nThe first job: on GitHub, as yourself, open an issue in ${repo}, assigned to @${config.forge.coder}, in the shape docs/getting-started.md shows. It runs on your own agent logins${config.dryRun ? ', as a dry run: nothing is pushed while dry_run is true' : ''}.`,
  );
}
