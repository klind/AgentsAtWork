#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { ConfigNotFoundError, loadConfig, type Config } from './config/config.js';
import { EnvFileError } from './config/env-file.js';
import { resolveFrom } from './config/paths.js';
import { wrongAccount } from './config/runtime-user.js';
import { ConfigError } from './config/reader.js';
import { githubForge } from '../adapters/forge/github/github.js';
import { ForgeError } from '../adapters/forge/forge.js';
import { stopText } from './setup/screen.js';
import { SetupStop, runSetup, type SetupDeps } from './setup/setup.js';
import { HARNESSES } from '../adapters/harness/harnesses.js';
import { STACKS } from '../adapters/stack/stacks.js';
import { NOT_CHECKED, runDoctor, type DoctorDeps } from './doctor/doctor.js';
import { render } from './doctor/check.js';
import { hostExecutor } from './executor/host.js';
import { ListedEnvError } from './executor/listed-env.js';
import { stdoutLogger, type Logger } from './log.js';
import { journalLine, mayReadJournal, showLogs } from './logs.js';
import { TeampackNotFoundError, loadTeampack } from './teampack/teampack.js';
import { PeopleError, addPerson } from './people/add.js';
import { runInTerminal } from '../adapters/harness/interactive.js';
import type { Executor } from './executor/executor.js';
import { StartupError, startRuntime } from './runtime.js';
import type { HarnessAdapter } from '../adapters/harness/harness.js';
import {
  CONVERSATIONS,
  ConversationError,
  draft,
  interview,
  onboard,
  personsGh,
  plan,
  submitSettings,
  submitSpec,
  validate,
  type Conversation,
  type ConversationDeps,
  type PersonsGh,
} from '../conversations/conversations.js';
import { SHIM_HARNESSES, writeShims, type ShimHarness } from '../conversations/shims.js';

const HARNESS_IDS = Object.keys(HARNESSES);

const USAGE = `Usage: agentsatwork <command> [options]

Commands:
  setup             Walk through setting up this server, step by step; run it again at any time
  start             Run the runtime in the foreground until it is interrupted
  doctor            Check the setup and say what is wrong and how to fix it; changes nothing
  logs              Follow the runtime's log, readably      [--since <time>] [--no-follow]
  people add <email>
                    Add a person whose issues become jobs, or renew their agent logins
  submit <file>     Check a spec and file it as an issue assigned to the pipeline, with your own gh login

Conversations, in your own agent tool (--harness names it):
  draft             Turn an idea into a PRD                 --out <prd> [--idea <text>]
  interview         Interview for a TRD, then validate it   --prd <prd> --repo <owner/name> --out <trd>
  validate          Check a TRD covers its PRD              --prd <prd> --trd <trd>
  plan              Plan a change to existing code          --prd <prd> --repo <owner/name> --repo-dir <folder> --out <plan>
  onboard           Set up a teampack, configs, and a first job
  shims <folder>    Write the shims that start the conversations from inside your tool

Options:
  --config <path>   Read this config file instead of agentsatwork.yaml in the current folder
  --harness <id>    The agent tool a conversation runs in: ${HARNESS_IDS.join(', ')}
  --notify          With doctor: post a test notification to the webhook
  --help            Show this text
  --version         Show the version
`;

export interface Io {
  out(text: string): void;
  err(text: string): void;
  logger: Logger;
  cwd: string;
  /** Aborted when the process is asked to stop. */
  signal: AbortSignal;
  /** Stand-ins for what `doctor` looks at, for tests. */
  doctor?: Partial<DoctorDeps>;
  /** Ask the person a question in the terminal, between conversations. */
  ask?: (question: string) => Promise<string>;
  /** The person's environment, which a conversation's tool runs with. */
  env?: Record<string, string | undefined>;
  /** Stand-ins for the harness adapters, for tests. */
  harnesses?: Record<string, HarnessAdapter>;
  /** A stand-in for the person's own `gh`, which `submit` files the issue with, for tests. */
  gh?: PersonsGh;
  /** The account the command runs as, in place of the one the operating system says, for tests. */
  user?: string;
  /** Ask for a line that is not shown as it is typed, such as a token. */
  askHidden?: (question: string) => Promise<string>;
  /** Run a program in the person's terminal, such as an agent tool's own login. A stand-in for tests. */
  runInTerminal?: (argv: readonly [string, ...string[]], cwd: string, env: Record<string, string>) => Promise<number>;
  /** What runs a command on this machine, such as a login check's session. A stand-in for tests. */
  executor?: Executor;
  /** Stand-ins for what `setup` reaches, for tests. */
  setup?: Partial<SetupDeps>;
}

const COMMANDS = ['setup', 'start', 'doctor', 'logs', 'people', 'submit', 'shims', ...CONVERSATIONS] as const;

/** Run one command and return the process exit code: 0 done, 1 could not start or a check failed, 2 wrong usage. */
export async function main(argv: string[], io: Io): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        config: { type: 'string' },
        notify: { type: 'boolean' },
        harness: { type: 'string' },
        prd: { type: 'string' },
        trd: { type: 'string' },
        repo: { type: 'string' },
        'repo-dir': { type: 'string' },
        out: { type: 'string' },
        idea: { type: 'string' },
        since: { type: 'string' },
        'no-follow': { type: 'boolean' },
        help: { type: 'boolean' },
        version: { type: 'boolean' },
      },
    });
  } catch (error) {
    io.err(`${(error as Error).message}\n\n${USAGE}`);
    return 2;
  }
  const { values, positionals } = parsed;

  if (values.help) {
    io.out(USAGE);
    return 0;
  }
  if (values.version) {
    io.out(`${version()}\n`);
    return 0;
  }

  const [command, ...extra] = positionals;
  if (command === undefined) {
    io.err(USAGE);
    return 2;
  }
  if (command === 'people' && (extra.length !== 2 || extra[0] !== 'add')) {
    io.err(`people takes add and an email: agentsatwork people add <email>\n\n${USAGE}`);
    return 2;
  }
  const takesOne = command === 'submit' || command === 'shims';
  if (!(COMMANDS as readonly string[]).includes(command) || (command !== 'people' && (extra.length > (takesOne ? 1 : 0) || (takesOne && extra.length === 0)))) {
    io.err(`${takesOne ? `${command} takes one argument` : `unknown command: ${positionals.join(' ')}`}\n\n${USAGE}`);
    return 2;
  }

  if (command === 'shims') {
    const harness = values.harness;
    if (harness === undefined || !(SHIM_HARNESSES as readonly string[]).includes(harness)) {
      io.err(`shims needs --harness, one of: ${SHIM_HARNESSES.join(', ')}\n`);
      return 2;
    }
    for (const file of writeShims(harness as ShimHarness, resolve(io.cwd, extra[0]!))) io.out(`wrote ${file}\n`);
    return 0;
  }

  if ((CONVERSATIONS as readonly string[]).includes(command)) {
    return converse(command as Conversation, values, io);
  }

  if (command === 'setup') return setup(values, io);
  if (command === 'logs') return logs(values, io);

  try {
    if (command === 'submit') {
      try {
        io.out(`Filed: ${await submit(resolve(io.cwd, extra[0]!), values, io)}\n`);
        return 0;
      } catch (error) {
        if (!(error instanceof ConversationError)) throw error;
        io.err(`${error.message}\n`);
        return 1;
      }
    }
    const config = await loadConfig({ cwd: io.cwd, ...(values.config === undefined ? {} : { explicitPath: values.config }) });
    const wrong = wrongAccount(config.runtimeUser, config.file, io.user);
    if (wrong !== null) {
      io.err(wrong);
      return 1;
    }
    if (command === 'people') {
      try {
        await addPerson(extra[1]!, config, {
          teampack: loadTeampack(config.teampack, { learning: config.teampackRepo !== null }),
          harnesses: io.harnesses ?? HARNESSES,
          executor: io.executor ?? hostExecutor,
          environment: io.env ?? process.env,
          io: {
            out: io.out,
            ask: io.ask ?? askInTerminal,
            askHidden: io.askHidden ?? askHiddenInTerminal,
            runInTerminal: io.runInTerminal ?? runInTerminal,
          },
        });
        return 0;
      } catch (error) {
        if (!(error instanceof PeopleError)) throw error;
        io.err(`${error.message}\n`);
        return 1;
      }
    }
    if (command === 'doctor') {
      const lines = await runDoctor(config, {
        executor: hostExecutor,
        harnesses: HARNESSES,
        stacks: STACKS,
        forge: (coderToken) => githubForge({ executor: hostExecutor, coderToken, path: process.env.PATH ?? '' }),
        environment: process.env,
        testNotify: values.notify === true,
        ...io.doctor,
      });
      const failed = lines.filter((line) => !line.passed).length;
      io.out(render(lines));
      io.out(`\nNot checked by this version:\n${NOT_CHECKED.map((item) => `  ${item}\n`).join('')}`);
      io.out(`\n${failed === 0 ? `All ${lines.length} checks passed.` : `${failed} of ${lines.length} checks failed.`}\n`);
      return failed === 0 ? 0 : 1;
    }
    const runtime = await startRuntime(config, { logger: io.logger });
    // Every setting in use, so nobody has to guess what the runtime read. Never a secret.
    io.logger.info('runtime started', {
      version: version(),
      ...effective(config),
      teampackName: runtime.teampack.name,
      teampackVersion: runtime.teampack.version,
      caps: { ...runtime.teampack.policy.caps, ...runtime.teampack.budget },
      dashboard: url(runtime.address),
    });
    await aborted(io.signal);
    io.logger.info('runtime stopping');
    await runtime.stop();
    return 0;
  } catch (error) {
    const expected = [ConfigError, ConfigNotFoundError, EnvFileError, TeampackNotFoundError, ListedEnvError, StartupError].some(
      (kind) => error instanceof kind,
    );
    if (!expected) throw error;
    io.err(`${(error as Error).message}\n`);
    return 1;
  }
}

type Values = Partial<Record<'config' | 'harness' | 'prd' | 'trd' | 'repo' | 'repo-dir' | 'out' | 'idea' | 'since', string>> & { 'no-follow'?: boolean };

/**
 * `agentsatwork setup` (DESIGN.md section 13): the config is the one `start` would read, and need
 * not exist yet. A step that cannot go on ends the command with 1 and says what to do.
 */
/**
 * `agentsatwork logs`: the service's journal, readable. It needs no config: the service's name is
 * fixed. Reading the journal takes root or the systemd-journal group, which setup's service step
 * gives the runtime's account (decided by Kristian on 2026-11-28).
 */
async function logs(values: Values, io: Io): Promise<number> {
  const account = io.user ?? userInfo().username;
  const run = (shell: string) => (io.executor ?? hostExecutor).run({ command: { shell }, cwd: '/', env: { PATH: process.env.PATH ?? '' }, timeoutMs: 10_000 });
  if ((await run('command -v journalctl')).exitCode !== 0) {
    io.err('journalctl was not found. The runtime logs to the systemd journal, so this command runs on the server that runs the service.\n');
    return 1;
  }
  const groups = (await run('id -nG')).stdout.split(/\s+/).filter(Boolean);
  if (!mayReadJournal(process.getuid?.() ?? -1, groups)) {
    io.err(`${account} may not read the service's log. A person with root runs this, then you log in to ${account} again:\n\n  ${journalLine(account)}\n\n`);
    return 1;
  }
  try {
    return await showLogs(
      { ...(values.since === undefined ? {} : { since: values.since }), follow: values['no-follow'] !== true, colorize: process.stdout.hasColors?.() ?? false },
      io.out,
      io.signal,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    io.err('journalctl was not found. The runtime logs to the systemd journal, so this command runs on the server that runs the service.\n');
    return 1;
  }
}

async function setup(values: Values, io: Io): Promise<number> {
  const file = values.config === undefined ? resolve(io.cwd, 'agentsatwork.yaml') : resolveFrom(io.cwd, values.config);
  const executor = io.executor ?? hostExecutor;
  // Drawn for this terminal: wrapped at its width, in colour unless NO_COLOR or not a terminal.
  const screen = { ...(process.stdout.columns ? { width: process.stdout.columns } : {}), color: process.stdout.hasColors?.() === true };
  try {
    await runSetup(file, {
      screen,
      io: { out: io.out, ask: io.ask ?? askInTerminal, askHidden: io.askHidden ?? askHiddenInTerminal, runInTerminal: io.runInTerminal ?? runInTerminal },
      user: io.user ?? userInfo().username,
      home: homedir(),
      nodeVersion: process.versions.node,
      environment: io.env ?? process.env,
      executor,
      harnesses: io.harnesses ?? HARNESSES,
      stacks: STACKS,
      forge: (coderToken) => githubForge({ executor: hostExecutor, coderToken, path: process.env.PATH ?? '' }),
      exampleTeampack: fileURLToPath(new URL('../../teampacks/example', import.meta.url)),
      command: [process.execPath, realpathSync(process.argv[1] ?? fileURLToPath(import.meta.url))],
      healthy: dashboardAnswers,
      ...io.setup,
    });
    return 0;
  } catch (error) {
    if (error instanceof SetupStop || error instanceof ForgeError) {
      io.err(stopText(error instanceof ForgeError ? `GitHub did not answer as expected: ${error.message}` : error.message, io.setup?.screen ?? screen));
      return 1;
    }
    throw error;
  }
}

/** Whether the dashboard answers its health check, asked for up to 30 seconds while a service starts. */
async function dashboardAnswers(url: string): Promise<boolean> {
  for (let tries = 0; tries < 30; tries++) {
    try {
      if ((await fetch(url, { signal: AbortSignal.timeout(2000) })).ok) return true;
    } catch {
      // Not listening yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return false;
}

/**
 * Run a conversation in the person's own tool (DESIGN.md section 11). Every file it needs is named
 * on the command line; one left out is named back, never asked for or guessed.
 */
async function converse(name: Conversation, values: Values, io: Io): Promise<number> {
  const harnesses = io.harnesses ?? HARNESSES;
  const harness = values.harness === undefined ? undefined : harnesses[values.harness];
  if (!harness) {
    io.err(`${name} needs --harness, the agent tool to talk in: ${Object.keys(harnesses).join(', ')}\n`);
    return 2;
  }
  const needs: Record<Conversation, (keyof Values)[]> = { draft: ['out'], interview: ['prd', 'repo', 'out'], validate: ['prd', 'trd'], plan: ['prd', 'repo', 'repo-dir', 'out'], onboard: [] };
  const missing = needs[name].filter((option) => values[option] === undefined);
  if (missing.length > 0) {
    io.err(`${name} needs ${missing.map((option) => `--${option}`).join(', ')}\n`);
    return 2;
  }

  const ask = io.ask ?? askInTerminal;
  const deps: ConversationDeps = {
    harness,
    io: { out: io.out, ask, env: io.env ?? process.env, cwd: io.cwd },
    // The runtime config is read only when the person asks to submit, so a conversation needs none.
    submit: (file) => submit(file, values, io),
    harnessIds: Object.keys(harnesses),
    stackIds: Object.keys(STACKS),
  };
  try {
    if (name === 'draft') await draft({ out: values.out!, ...(values.idea === undefined ? {} : { idea: values.idea }) }, deps);
    if (name === 'interview') await interview({ prd: values.prd!, repo: values.repo!, out: values.out! }, deps);
    if (name === 'validate') await validate({ prd: values.prd!, trd: values.trd! }, deps);
    if (name === 'plan') await plan({ prd: values.prd!, repo: values.repo!, repoDir: values['repo-dir']!, out: values.out! }, deps);
    if (name === 'onboard') await onboard(deps);
    return 0;
  } catch (error) {
    const expected = [ConversationError, ConfigError, ConfigNotFoundError, EnvFileError].some((kind) => error instanceof kind);
    if (!expected) throw error;
    io.err(`${(error as Error).message}\n`);
    return 1;
  }
}

/**
 * File a spec as an issue with the person's own `gh` (decided 2026-11-21). Only `repos` and
 * `forge.coder` are read from the runtime config, found as `start` finds it; the env file is not.
 */
async function submit(file: string, values: Values, io: Io): Promise<string> {
  const config = values.config === undefined ? resolve(io.cwd, 'agentsatwork.yaml') : resolveFrom(io.cwd, values.config);
  let text: string;
  try {
    text = await readFile(config, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new ConfigNotFoundError(config, values.config !== undefined);
    throw error;
  }
  return submitSpec(file, submitSettings(text, config), io.gh ?? personsGh(io.env ?? process.env));
}

/**
 * One line typed in the terminal without showing it, for a token: the terminal is put in raw mode
 * and each character typed or pasted shows as a star. Backspace takes a character back; Ctrl-C
 * ends with nothing.
 */
async function askHiddenInTerminal(question: string): Promise<string> {
  const input = process.stdin;
  if (!input.isTTY) throw new PeopleError('A token is asked for without showing it, which needs a terminal. Run the command in one.');
  process.stdout.write(question);
  input.setRawMode(true);
  input.resume();
  input.setEncoding('utf8');
  try {
    return await new Promise<string>((resolve) => {
      let typed = '';
      const onData = (chunk: string) => {
        for (const char of chunk) {
          if (char === '\r' || char === '\n') {
            input.off('data', onData);
            // A terminal in bracketed paste mode wraps a paste in ESC[200~ and ESC[201~.
            resolve(typed.replace(/\u001b\[20[01]~/g, ''));
            return;
          }
          if (char === '\u0003') {
            input.off('data', onData);
            resolve('');
            return;
          }
          // A star for each character, so a paste is seen to arrive; the token itself is never shown.
          if (char === '\u007f' || char === '\b') {
            if (typed.length > 0) process.stdout.write('\b \b');
            typed = typed.slice(0, -1);
          } else if (char >= ' ') {
            typed += char;
            process.stdout.write('*');
          } else typed += char;
        }
      };
      input.on('data', onData);
    });
  } finally {
    input.setRawMode(false);
    input.pause();
    process.stdout.write('\n');
  }
}

/**
 * One line typed in the terminal. Ctrl-C ends the command as the terminal's own interrupt does;
 * the input ending (Ctrl-D) before an answer ends it with a line saying so.
 */
async function askInTerminal(question: string): Promise<string> {
  // Not as a terminal: the terminal's own line editing is enough, and readline's redrawing of the
  // prompt (it clears from the prompt's line down) erased the end of wrapped text above it.
  const terminal = createInterface({ input: process.stdin, output: process.stdout, terminal: false });
  let answered = false;
  terminal.once('close', () => {
    if (answered) return;
    process.stdout.write('\nThe input ended before an answer. Run the command again to go on.\n');
    process.exit(1);
  });
  try {
    const answer = await terminal.question(question);
    answered = true;
    return answer;
  } finally {
    answered = true;
    terminal.close();
  }
}

function effective(config: Config): Record<string, unknown> {
  return {
    config: config.file,
    secretsFile: config.secretsFile,
    runtimeUser: config.runtimeUser,
    people: config.people.map((person) => person.email),
    runtimeRoot: config.runtimeRoot,
    database: config.database.kind === 'sqlite' ? config.database.file : 'postgres',
    dryRun: config.dryRun,
    maxConcurrentJobs: config.maxConcurrentJobs,
    teampack: config.teampack,
    repos: config.repos,
    commandEnv: config.commandEnv,
    sessionEnv: config.sessionEnv,
    forge: config.forge.kind,
    tracker: config.tracker.kind,
    notify: config.notify !== undefined,
    telemetry: config.telemetry.enabled,
  };
}

function url({ host, port }: { host: string; port: number }): string {
  return `http://${host.includes(':') ? `[${host}]` : host}:${port}/dashboard`;
}

function aborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener('abort', () => resolve(), { once: true });
  });
}

function version(): string {
  const manifest = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string };
  return manifest.version;
}

if (import.meta.main) {
  const stop = new AbortController();
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => stop.abort());
  process.exitCode = await main(process.argv.slice(2), {
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
    logger: stdoutLogger,
    cwd: process.cwd(),
    signal: stop.signal,
  });
}
