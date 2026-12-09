import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fail, pass } from '../../../runtime/doctor/check.js';
import { detectRateLimit } from '../claude-code/rate-limit.js';
import type { HarnessAdapter, SessionRequest, SessionResult } from '../harness.js';
import { runInTerminal, type InteractiveRequest } from '../interactive.js';
import { redactLine } from '../redact.js';
import { OpenCodeStreamParser, redact, sessionTotals, type Usage } from './stream.js';
import { openCodeView } from './view.js';

const MAX_STDERR_LENGTH = 2000;
const CHECK_TIMEOUT_MS = 30_000;
const EXPORT_TIMEOUT_MS = 60_000;

/** The agent every session runs as, defined in the config the adapter hands OpenCode. */
const AGENT = 'agentsatwork';
/** The agent a conversation runs as. */
const CONVERSATION_AGENT = 'agentsatwork-conversation';

/** Shell commands no agent may run, whatever its role (DESIGN.md section 9). */
const DENIED_COMMANDS = ['git push *', 'git -C *', 'gh *', 'curl *', 'wget *', 'ssh *', 'scp *'];
/** What a read-only role may not run on top: recording a change. */
const DENIED_TO_READ_ONLY = ['git add *', 'git commit *'];

type Action = 'allow' | 'deny';

/**
 * The permissions of one session's agent, derived from `read_only`. Every permission OpenCode has
 * is set, since one left at "ask" is refused in a headless run. Later patterns win over earlier
 * ones, so each list starts with its default. Tools may not leave the worktree, but for the
 * temporary folders; nobody reads the secret files, the SSH keys, or the code host's login; the
 * web, sub-agents, and search are off.
 */
export function permission(request: Pick<SessionRequest, 'role' | 'secretPaths' | 'env' | 'web'>): Record<string, Action | Record<string, Action>> {
  // Only the park triage is let onto the web (decided 2026-11-21).
  const web: Action = request.web === true ? 'allow' : 'deny';
  const home = request.env.HOME;
  // OpenCode keeps its login under XDG_DATA_HOME, which a job's person's folder sets.
  const data = request.env.XDG_DATA_HOME ?? (home === undefined ? undefined : join(home, '.local', 'share'));
  const unreadable = [
    // A secret path may be a folder, such as the people's login folders: what is inside it is denied too.
    ...request.secretPaths.flatMap((path) => [path, join(path, '**')]),
    ...(home === undefined ? [] : [join(home, '.ssh'), join(home, '.ssh', '**'), join(home, '.config', 'gh'), join(home, '.config', 'gh', '**')]),
    ...(data === undefined ? [] : [join(data, 'opencode', 'auth.json')]),
  ];
  const temporary = ['/tmp/**', '/private/tmp/**', ...(request.env.TMPDIR === undefined ? [] : [join(request.env.TMPDIR, '**')])];
  const bash: Record<string, Action> = { '*': 'allow' };
  for (const command of [...DENIED_COMMANDS, ...(request.role.readOnly ? DENIED_TO_READ_ONLY : [])]) bash[command] = 'deny';
  return {
    read: { '*': 'allow', ...Object.fromEntries(unreadable.map((path) => [path, 'deny' as const])) },
    edit: request.role.readOnly ? 'deny' : 'allow',
    glob: 'allow',
    grep: 'allow',
    list: 'allow',
    bash,
    task: 'deny',
    skill: 'allow',
    lsp: 'allow',
    todoread: 'allow',
    todowrite: 'allow',
    webfetch: web,
    websearch: web,
    codesearch: 'deny',
    external_directory: { '*': 'deny', ...Object.fromEntries(temporary.map((path) => [path, 'allow' as const])) },
    // The same call three times over is often a test run again; the turn cap stops a real loop.
    doom_loop: 'allow',
  };
}

/** The config the session runs with, handed over inline: it wins over every config file. */
export function inlineConfig(request: SessionRequest): string {
  return JSON.stringify({
    autoupdate: false,
    share: 'disabled',
    agent: { [AGENT]: { mode: 'primary', prompt: request.systemPrompt, permission: permission(request) } },
  });
}

/**
 * The environment of one session: the runtime's, with the inline config, and the switches that
 * keep `.claude` folders, updates, and language-server downloads out of it.
 */
export function sessionEnv(request: SessionRequest): Record<string, string> {
  return {
    ...request.env,
    OPENCODE_CONFIG_CONTENT: inlineConfig(request),
    OPENCODE_DISABLE_CLAUDE_CODE: '1',
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    OPENCODE_DISABLE_LSP_DOWNLOAD: '1',
  };
}

/**
 * The command line of one headless session. The prompt goes in on standard input. Errors are
 * printed to standard error, where a usage limit shows: OpenCode retries one without end and
 * prints nothing on standard output meanwhile, as a real session did (2026-11-18).
 */
export function commandLine(request: SessionRequest): [string, ...string[]] {
  const args: [string, ...string[]] = ['opencode', 'run', '--format', 'json', '--agent', AGENT, '-m', request.role.model, '--print-logs', '--log-level', 'ERROR'];
  if (request.role.effort !== undefined) args.push('--variant', request.role.effort);
  if (request.resumeSessionId !== undefined) args.push('--session', request.resumeSessionId);
  return args;
}

/**
 * A conversation: OpenCode's own interface, as an agent whose prompt is the script, with the
 * opener as the first message. The person's own config and permissions apply otherwise.
 */
export function interactiveCommand(request: InteractiveRequest): { argv: [string, ...string[]]; env: Record<string, string | undefined> } {
  return {
    argv: ['opencode', '--agent', CONVERSATION_AGENT, '--prompt', request.initialPrompt],
    env: { ...request.env, OPENCODE_CONFIG_CONTENT: JSON.stringify({ agent: { [CONVERSATION_AGENT]: { mode: 'primary', prompt: request.systemPrompt } } }) },
  };
}

export const opencode: HarnessAdapter = {
  id: 'opencode',
  // The session id is OpenCode's own, on every line. Cost and tokens come with every model call.
  capabilities: () => ({ resume: true, sessionId: false, systemPrompt: true, reportsCostUsd: true, reportsTokens: true }),

  interactive(request) {
    const { argv, env } = interactiveCommand(request);
    return runInTerminal(argv, request.cwd, env);
  },

  // A person's own OpenCode login, made by `opencode auth login` with the folder as XDG_DATA_HOME,
  // where OpenCode keeps `opencode/auth.json` (setup decision 7). Its sessions are kept there too.
  login: {
    kind: 'tool',
    command: ['opencode', 'auth', 'login'],
    present: (folder) => existsSync(join(folder, 'opencode', 'auth.json')),
    env: (folder) => ({ XDG_DATA_HOME: folder }),
  },

  async check({ executor, env, cwd }) {
    const area = 'Harness';
    const run = (...args: string[]) => executor.run({ command: { argv: ['opencode', ...args] }, cwd, env, timeoutMs: CHECK_TIMEOUT_MS });
    let version;
    try {
      version = await run('--version');
    } catch {
      version = undefined;
    }
    if (version === undefined || version.exitCode !== 0) {
      return [fail(area, 'opencode: the opencode program is not on the PATH that session_env passes on', 'Install OpenCode, and list PATH under session_env with the folder of opencode in it.')];
    }
    const lines = [pass(area, `opencode: opencode ${version.stdout.trim().split('\n')[0]}, reports cost, tokens, and turns`)];
    // A provider is reached with a stored login or with its key in the environment. Which one a
    // role's model needs is the provider's business; this asks only that there is some way in.
    const auth = await run('auth', 'list');
    const stored = Number(/(\d+)\s+credentials?/.exec(auth.stdout.replace(/\u001b\[[0-9;]*m/g, ''))?.[1] ?? 0);
    const keys = Object.keys(env).filter((name) => name.endsWith('_API_KEY'));
    lines.push(
      stored > 0 || keys.length > 0
        ? pass(area, `opencode: ${stored} stored provider login${stored === 1 ? '' : 's'}${keys.length > 0 ? `, and ${keys.join(', ')} in session_env` : ''}`)
        : fail(
            area,
            'opencode: no provider login and no provider key, as seen from the environment a session gets',
            "Log the person in again: the operator runs agentsatwork people add <their email>, and the person approves OpenCode's login from their own machine.",
          ),
    );
    return lines;
  },

  async run(request: SessionRequest, signal?: AbortSignal): Promise<SessionResult> {
    const parser = new OpenCodeStreamParser();
    // OpenCode has no turn cap of its own: the runtime counts the turns and kills the session past it.
    const overTurns = new AbortController();
    const limited = new AbortController();
    const stop = AbortSignal.any([overTurns.signal, limited.signal, ...(signal ? [signal] : [])]);

    mkdirSync(dirname(request.transcriptPath), { recursive: true });
    const transcript = openSync(request.transcriptPath, request.resumeSessionId === undefined ? 'w' : 'a');
    let pending = '';
    let pendingErr = '';
    let limitText: string | undefined;
    let named = false;
    const take = (line: string) => {
      // Every line is kept with what looks like a credential hidden.
      writeSync(transcript, `${redactLine(line)}\n`);
      const note = parser.line(line);
      if (!named && parser.sessionId !== undefined) {
        named = true;
        if (parser.sessionId !== request.resumeSessionId) request.onSessionId?.(parser.sessionId);
      }
      if (note !== null) request.onProgress?.(note);
      if (parser.turns > request.role.maxTurns) overTurns.abort();
    };
    const takeErr = (line: string) => {
      if (limitText === undefined && /\bERROR\b/.test(line) && (detectRateLimit(line) !== null || /\b429\b|too many requests/i.test(line))) {
        limitText = redact(line);
        limited.abort();
      }
    };

    let ended;
    try {
      ended = await request.executor.run(
        {
          command: { argv: commandLine(request) },
          cwd: request.cwd,
          env: sessionEnv(request),
          stdin: request.prompt,
          timeoutMs: request.timeoutMs,
          ...(request.onProcess ? { onStarted: request.onProcess } : {}),
          onOutput(chunk, stream) {
            const lines = ((stream === 'stdout' ? pending : pendingErr) + chunk).split('\n');
            const rest = lines.pop() ?? '';
            if (stream === 'stdout') {
              pending = rest;
              lines.forEach(take);
            } else {
              pendingErr = rest;
              lines.forEach(takeErr);
            }
          },
        },
        stop,
      );
      if (pending !== '') take(pending);
      if (pendingErr !== '') takeErr(pendingErr);
    } finally {
      closeSync(transcript);
    }

    const sessionId = parser.sessionId ?? request.resumeSessionId ?? '';
    if (limitText !== undefined) {
      return { sessionId, isError: true, errorKind: 'rate-limit', turns: parser.turns, model: request.role.model, resultText: limitText, ...spendOf(parser) };
    }
    // The cost and tokens of the whole session, earlier runs included, are OpenCode's own record of
    // it; a run's stream has only its own model calls.
    const totals = sessionId === '' ? undefined : await exported(request, sessionId);
    const stderr = redact(lastErrors(ended.stderr)).slice(0, MAX_STDERR_LENGTH);
    let result = parser.result(request.role.model, totals ?? undefined) ?? {
      // No model call finished and no error was reported: the tool was killed, or died at the start.
      sessionId,
      isError: true,
      errorKind: 'other' as const,
      turns: parser.turns,
      model: request.role.model,
      resultText: stderr || `opencode ended without a result (${ended.ended}, exit code ${ended.exitCode})`,
      ...spendOf(parser, totals ?? undefined),
    };
    if (ended.ended === 'timeout') result = { ...result, isError: true, errorKind: 'timeout' };
    else if (overTurns.signal.aborted) result = { ...result, isError: true, errorKind: 'max-turns' };
    else if (result.isError && detectRateLimit(result.resultText) !== null) result = { ...result, errorKind: 'rate-limit' };
    return result;
  },

  view: openCodeView,

  reconstruct(transcriptPath: string): SessionResult | null {
    let text: string;
    try {
      text = readFileSync(transcriptPath, 'utf8');
    } catch {
      return null;
    }
    const parser = new OpenCodeStreamParser();
    for (const line of text.split('\n')) parser.line(line);
    // The transcript holds this run's model calls only, and does not name the model.
    const result = parser.result('');
    if (result === null) return null;
    return result.isError && detectRateLimit(result.resultText) !== null ? { ...result, errorKind: 'rate-limit' } : result;
  },
};

/** What the session has cost, from OpenCode's export of it. Null when the export fails. */
async function exported(request: SessionRequest, sessionId: string) {
  try {
    const result = await request.executor.run({ command: { argv: ['opencode', 'export', sessionId] }, cwd: request.cwd, env: sessionEnv(request), timeoutMs: EXPORT_TIMEOUT_MS });
    return result.exitCode === 0 ? sessionTotals(result.stdout) : null;
  } catch {
    return null;
  }
}

function spendOf(parser: OpenCodeStreamParser, totals?: Usage): Pick<SessionResult, 'costUsd' | 'usage'> {
  const spent = totals ?? parser.usage;
  return { costUsd: spent.costUsd, usage: { input: spent.input, output: spent.output, cacheRead: spent.cacheRead, cacheWrite: spent.cacheWrite } };
}

/** The error lines of OpenCode's log, which is all `--log-level ERROR` prints. */
function lastErrors(stderr: string): string {
  return stderr
    .split('\n')
    .filter((line) => line.trim() !== '')
    .slice(-5)
    .join('\n');
}
