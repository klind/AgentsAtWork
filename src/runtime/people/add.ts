import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isMap, isSeq, parseDocument, type YAMLMap } from 'yaml';
import type { HarnessAdapter } from '../../adapters/harness/harness.js';
import type { Config, Person } from '../config/config.js';
import type { Executor } from '../executor/executor.js';
import { sessionEnvironment } from '../executor/listed-env.js';
import type { Teampack } from '../teampack/teampack.js';
import { harnessesUsed, installedAt, loginDir, modelFor, personDir, personOfEmail, personOfLogin, recordInstalled, tryLogin } from './people.js';

/** Adding the person cannot go on; the message says why and what to do. */
export class PeopleError extends Error {}

export interface AddIo {
  out(text: string): void;
  /** One line typed in the terminal. */
  ask(question: string): Promise<string>;
  /** One line typed in the terminal and not shown, for a token. */
  askHidden(question: string): Promise<string>;
  /** Run a tool's own login in the operator's terminal, and resolve with its exit code. */
  runInTerminal(argv: readonly [string, ...string[]], cwd: string, env: Record<string, string>): Promise<number>;
}

export interface AddDeps {
  teampack: Teampack;
  harnesses: Record<string, HarnessAdapter>;
  executor: Executor;
  /** The environment the command was started from, which `session_env` picks from. */
  environment: Record<string, string | undefined>;
  io: AddIo;
  now?: () => Date;
}

/**
 * `agentsatwork people add <email>` (DESIGN.md section 13, setup decision 8): the operator, on the
 * server, as the runtime's account, adds a person or renews their logins. It asks for the person's
 * GitHub login, then installs their login to each agent tool the teampack uses: a Claude Code token the
 * person made with `claude setup-token`, pasted hidden; for Codex or OpenCode the tool's own login,
 * whose link and code the person approves from their own machine. Each new login is tried with a
 * session of one turn before it replaces anything, and only then is the person's line written into
 * the runtime config. Running it again for a listed person renews a login.
 */
export async function addPerson(email: string, config: Config, deps: AddDeps): Promise<void> {
  const { io } = deps;
  const now = deps.now ?? (() => new Date());
  if (!/^[^\s@/\\]+@[^\s@/\\]+\.[^\s@/\\]+$/.test(email)) throw new PeopleError(`"${email}" is not an email address.`);

  const listed = personOfEmail(config.people, email);
  const person: Person = listed ?? { email, github: await githubLogin(email, config, io) };
  if (listed) io.out(`${listed.email} is on the list, with the GitHub login ${listed.github}. Their logins are looked at one by one.\n\n`);

  const harnesses = harnessesUsed(deps.teampack).map((id) => {
    const harness = deps.harnesses[id];
    if (!harness) throw new PeopleError(`The teampack's roles use the agent tool ${id}, and this runtime has no such harness adapter.`);
    return harness;
  });
  // A session on the login sees what a job's session sees: session_env, and no gh or git login.
  const noGhLogin = mkdtempSync(join(tmpdir(), 'agentsatwork-no-gh-'));
  try {
    const base = sessionEnvironment(config.sessionEnv, config.file, noGhLogin, deps.environment);
    mkdirSync(config.peopleDir, { recursive: true, mode: 0o700 });
    mkdirSync(personDir(config.peopleDir, person.email), { recursive: true, mode: 0o700 });
    for (const harness of harnesses) await install(person, harness, base, config, deps, now);
  } finally {
    rmSync(noGhLogin, { recursive: true, force: true });
  }

  if (!listed) {
    writePerson(config.file, person);
    io.out(`\n   Added ${person.email} to the people list in ${config.file}.\n`);
  }
  io.out(`   ${person.email} can open issues assigned to @${config.forge.coder}; their jobs run on their own logins.\n`);
}

/** Ask for the person's GitHub username, which their issues name as the author. */
async function githubLogin(email: string, config: Config, io: AddIo): Promise<string> {
  io.out(`\n   The GitHub username of ${email}: the account they open issues with, as in github.com/<username>.\n`);
  const login = (await io.ask(`   GitHub username of ${email}: `)).trim().replace(/^@/, '').replace(/^(https?:\/\/)?(www\.)?github\.com\//, '').replace(/\/$/, '');
  if (!/^[A-Za-z0-9](?:-?[A-Za-z0-9])*$/.test(login) || login.length > 39) throw new PeopleError(`"${login}" is not the name of a GitHub account.`);
  if ([config.forge.coder, config.forge.reviewer].some((account) => account.toLowerCase() === login.toLowerCase())) {
    throw new PeopleError(`${login} is one of the pipeline's own accounts. A person opens issues with their own GitHub login.`);
  }
  const taken = personOfLogin(config.people, login);
  if (taken) throw new PeopleError(`${login} is already on the list, as ${taken.email}.`);
  return login;
}

/**
 * Install the person's login to one tool. A login already there is tried first and kept unless the
 * operator wants it replaced. A new one is made in a folder beside it and tried; only a login that
 * works replaces the old, so a failed renewal leaves the person's jobs running as before.
 */
async function install(person: Person, harness: HarnessAdapter, base: Record<string, string>, config: Config, deps: AddDeps, now: () => Date): Promise<void> {
  const { io } = deps;
  const folder = loginDir(config.peopleDir, person.email, harness.id);
  const check = (at: string) => tryLogin(harness, { folder: at, base, model: modelFor(deps.teampack, harness.id), executor: deps.executor, secretPaths: [config.secretsFile, config.peopleDir] });

  io.out(`${harness.id}:\n`);
  if (harness.login.present(folder)) {
    const since = installedAt(config.peopleDir, person.email)[harness.id];
    io.out(`  A login is installed${since ? ` since ${since.slice(0, 10)}` : ''}. Trying it with a session of one turn...\n`);
    const tried = await check(folder);
    io.out(tried.works ? '  It works.\n' : `  It does not work: ${tried.said}\n`);
    const answer = (await io.ask(`  Replace it with a new one? ${tried.works ? '[y/N]' : '[Y/n]'} `)).trim().toLowerCase();
    const replace = answer === '' ? !tried.works : answer.startsWith('y');
    if (!replace) {
      io.out('  Kept.\n\n');
      return;
    }
  }

  const staging = `${folder}.new`;
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true, mode: 0o700 });
  try {
    if (harness.login.kind === 'token') {
      io.out(`  Ask ${person.email} for their token. ${harness.login.how}\n`);
      const token = (await io.askHidden('  Paste the token, then press Enter (it shows as stars): ')).trim();
      if (token === '') throw new PeopleError(`No token was given; nothing of ${person.email}'s ${harness.id} login changed.`);
      harness.login.save(staging, token);
    } else {
      io.out(`  ${harness.id}'s own login runs now. It prints a link and a code: send both to ${person.email}, who opens the link on their own machine, signs in to their own subscription, and enters the code.\n\n`);
      const code = await io.runInTerminal(harness.login.command, staging, { ...base, ...harness.login.env(staging) });
      if (code !== 0 || !harness.login.present(staging)) {
        throw new PeopleError(`${harness.login.command.join(' ')} ended without a login (exit code ${code}); nothing of ${person.email}'s ${harness.id} login changed. Run the command again.`);
      }
    }
    io.out('  Trying the login with a session of one turn...\n');
    const tried = await check(staging);
    if (!tried.works) {
      throw new PeopleError(`The new ${harness.id} login of ${person.email} does not work: ${tried.said}\nNothing changed. Check that it was made with their own subscription, and run this again.`);
    }
    rmSync(folder, { recursive: true, force: true });
    renameSync(staging, folder);
    recordInstalled(config.peopleDir, person.email, harness.id, now());
    io.out('  It works, and is installed.\n\n');
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

/**
 * Write the person's line into the people list of the runtime config, keeping the file's comments
 * and layout. An empty flow list (`people: []`) becomes a block list.
 */
export function writePerson(file: string, person: Person): void {
  const doc = parseDocument(readFileSync(file, 'utf8'));
  const list = doc.get('people', true);
  if (!isSeq(list)) throw new PeopleError(`${file} has no people list to add ${person.email} to. Write people: [] in it, and run this again.`);
  if (list.items.some((item) => isMap(item) && String((item as YAMLMap).get('email')).toLowerCase() === person.email.toLowerCase())) return;
  const line = doc.createNode({ email: person.email, github: person.github });
  line.flow = true;
  list.flow = false;
  list.items.push(line);
  writeFileSync(file, doc.toString());
}
