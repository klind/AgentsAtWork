import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, writeFileSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fail, pass } from '../../../runtime/doctor/check.js';
import type { HarnessAdapter, SessionRequest, SessionResult } from '../harness.js';
import { runInTerminal, type InteractiveRequest } from '../interactive.js';
import { redactLine } from '../redact.js';
import { detectRateLimit, resetTimeOfDay } from './rate-limit.js';
import { StreamParser } from './stream.js';
import { claudeCodeView } from './view.js';

const MAX_STDERR_LENGTH = 2000;
const CHECK_TIMEOUT_MS = 30_000;

/** The file in a person's Claude Code folder that holds their subscription token, mode 600. */
export const TOKEN_FILE = 'token';

/**
 * What no agent may do, whatever its role (DESIGN.md section 9): push, reach the code host or the
 * network, or step outside its worktree with git. Deny rules win over allow rules.
 */
const DENIED_TO_ALL = [
  'Bash(git push:*)',
  'Bash(git -C:*)',
  'Bash(gh:*)',
  'Bash(curl:*)',
  'Bash(wget:*)',
  'Bash(ssh:*)',
  'Bash(scp:*)',
  'WebFetch',
  'WebSearch',
  // Built-in tools that reach beyond the job: schedules, remote sessions, messages to other
  // sessions, notifications, other worktrees. A real session was offered all of them (2026-10-04).
  'CronCreate',
  'CronDelete',
  'RemoteTrigger',
  'ScheduleWakeup',
  'PushNotification',
  'SendMessage',
  'EnterWorktree',
  'ExitWorktree',
  'DesignSync',
  'Workflow',
  'Read(//Users/**/.ssh/**)',
  'Read(//home/**/.ssh/**)',
  'Read(//Users/**/.config/gh/**)',
  'Read(//home/**/.config/gh/**)',
  'Read(//Users/**/.claude/.credentials.json)',
  'Read(//home/**/.claude/.credentials.json)',
];

/** What a read-only role is denied on top: changing files, and recording a change. */
const DENIED_TO_READ_ONLY = ['Edit', 'Write', 'NotebookEdit', 'Bash(git add:*)', 'Bash(git commit:*)'];

/**
 * The permission settings of one session, derived from `read_only`, the only permission an agent
 * file states (decided 2026-10-03). Anything not allowed here is denied, since nobody answers a
 * permission prompt in a headless session. A writing role edits files only inside its worktree
 * (decided 2026-11-09, after an engineer wrote its plan into the folder above the worktree); an
 * `Edit` rule covers `Write` and `NotebookEdit` too. Bash is not held to the worktree.
 */
export function permissions(role: { readOnly: boolean }, secretPaths: readonly string[], worktree: string, web = false): { allow: string[]; deny: string[] } {
  // Only the park triage is let onto the web (decided 2026-11-21).
  const deniedToAll = web ? DENIED_TO_ALL.filter((rule) => !WEB_TOOLS.includes(rule)) : DENIED_TO_ALL;
  return {
    allow: [...(role.readOnly ? ['Bash'] : ['Bash', `Edit(/${worktree}/**)`]), ...(web ? WEB_TOOLS : [])],
    // A secret path may be a folder, such as the people's login folders: what is inside it is denied too.
    deny: [...(role.readOnly ? DENIED_TO_READ_ONLY : []), ...deniedToAll, ...secretPaths.flatMap((path) => [`Read(/${path})`, `Read(/${path}/**)`])],
  };
}

const WEB_TOOLS = ['WebFetch', 'WebSearch'];

/** The command line of one headless session. The prompt itself goes in on standard input. */
export function commandLine(request: SessionRequest): [string, ...string[]] {
  const args: [string, ...string[]] = [
    'claude',
    '-p',
    // Headless stream-json refuses to run without --verbose.
    '--verbose',
    '--output-format',
    'stream-json',
    '--model',
    request.role.model,
    '--append-system-prompt',
    request.systemPrompt,
    '--settings',
    JSON.stringify({ permissions: permissions(request.role, request.secretPaths, realpathSync(request.cwd), request.web === true) }),
    // The settings of whoever runs the runtime (hooks, plugins, allow rules) stay out of the session.
    '--setting-sources',
    'project',
    '--strict-mcp-config',
    '--permission-prompts',
    'none',
  ];
  if (request.role.effort !== undefined) args.push('--effort', request.role.effort);
  if (request.resumeSessionId !== undefined) args.push('--resume', request.resumeSessionId);
  else if (request.sessionId !== undefined) args.push('--session-id', request.sessionId);
  return args;
}

/**
 * The command line of a conversation: Claude Code's own interactive mode, with the script added to
 * its system prompt and the opener as the first message. The person's own settings apply: it is
 * their tool, and it asks them before it writes a file.
 */
export function interactiveCommand(request: InteractiveRequest): [string, ...string[]] {
  return ['claude', '--append-system-prompt', request.systemPrompt, request.initialPrompt];
}

export const claudeCode: HarnessAdapter = {
  interactive: (request) => runInTerminal(interactiveCommand(request), request.cwd, request.env),

  id: 'claude-code',
  capabilities: () => ({ resume: true, sessionId: true, systemPrompt: true, reportsCostUsd: true, reportsTokens: true }),

  // A person's subscription token from `claude setup-token`, good for a year, handed to their
  // sessions as CLAUDE_CODE_OAUTH_TOKEN, as the earlier pipeline does (setup decision 4).
  login: {
    kind: 'token',
    how: 'They run "claude setup-token" on their own machine, signed in to their own Claude subscription. It prints a token good for a year; they send it to you over a safe channel, never in an issue or a chat others can read.',
    // A month before its year is up, the number the earlier pipeline warns at.
    renewAfterDays: 335,
    present: (folder) => existsSync(join(folder, TOKEN_FILE)),
    env: (folder) => ({ CLAUDE_CODE_OAUTH_TOKEN: readFileSync(join(folder, TOKEN_FILE), 'utf8').trim() }),
    save: (folder, token) => {
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      writeFileSync(join(folder, TOKEN_FILE), `${token.trim()}\n`, { mode: 0o600 });
    },
  },

  async check({ executor, env, cwd }) {
    const area = 'Harness';
    const claude = (...args: string[]) => executor.run({ command: { argv: ['claude', ...args] }, cwd, env, timeoutMs: CHECK_TIMEOUT_MS });

    let version;
    try {
      version = await claude('--version');
    } catch {
      version = undefined;
    }
    if (version === undefined || version.exitCode !== 0) {
      return [fail(area, 'claude-code: the claude program is not on the PATH that session_env passes on', 'Install Claude Code, and list PATH under session_env with the folder of claude in it.')];
    }
    const lines = [pass(area, `claude-code: claude ${version.stdout.trim().split('\n')[0]}, reports cost, tokens, and turns`)];

    // A session that is not logged in still ends as a success with an error text, after it was
    // started. Asking the tool itself is free, and sees what a session would see. With a token in
    // CLAUDE_CODE_OAUTH_TOKEN it says logged in without asking anyone whether the token still
    // works (tried 2026-11-25 with claude 2.1.325); only a session finds that out.
    const status = await claude('auth', 'status', '--json');
    let loggedIn = false;
    let method = '';
    try {
      const said = JSON.parse(status.stdout) as { loggedIn?: unknown; authMethod?: unknown };
      loggedIn = said.loggedIn === true;
      method = typeof said.authMethod === 'string' ? said.authMethod : '';
    } catch {
      // Not JSON: not logged in, as far as anyone can tell.
    }
    lines.push(
      loggedIn
        ? pass(area, `claude-code: logged in${method ? ` (${method})` : ''}`)
        : fail(
            area,
            'claude-code: not logged in, as seen from the environment a session gets',
            "Install the person's token: they run \"claude setup-token\" on their own machine, and the operator runs agentsatwork people add <their email> on this one.",
          ),
    );
    return lines;
  },

  async run(request: SessionRequest, signal?: AbortSignal): Promise<SessionResult> {
    const parser = new StreamParser();
    // The turn cap is the runtime's to enforce, for every harness alike: past it the session is killed.
    const overTurns = new AbortController();
    const stop = signal ? AbortSignal.any([signal, overTurns.signal]) : overTurns.signal;

    mkdirSync(dirname(request.transcriptPath), { recursive: true });
    const transcript = openSync(request.transcriptPath, request.resumeSessionId === undefined ? 'w' : 'a');
    let pending = '';
    const take = (line: string) => {
      // Every line is kept with what looks like a credential hidden (decided 2026-11-21).
      writeSync(transcript, `${redactLine(line)}\n`);
      const note = parser.line(line);
      if (note !== null) request.onProgress?.(note);
      if (!parser.hasResult && parser.turns > request.role.maxTurns) overTurns.abort();
    };

    let ended;
    try {
      ended = await request.executor.run(
        {
          command: { argv: commandLine(request) },
          cwd: request.cwd,
          env: request.env,
          stdin: request.prompt,
          timeoutMs: request.timeoutMs,
          ...(request.onProcess ? { onStarted: request.onProcess } : {}),
          onOutput(chunk, stream) {
            if (stream !== 'stdout') return;
            const lines = (pending + chunk).split('\n');
            pending = lines.pop() ?? '';
            lines.forEach(take);
          },
        },
        stop,
      );
      if (pending !== '') take(pending);
    } finally {
      closeSync(transcript);
    }

    const stderr = ended.stderr.trim().slice(0, MAX_STDERR_LENGTH);
    const result = parser.result() ?? {
      // No result envelope: the tool was killed, or died before it finished.
      sessionId: parser.sessionId ?? request.resumeSessionId ?? request.sessionId ?? '',
      isError: true,
      errorKind: 'other' as const,
      turns: parser.turns,
      resultText: stderr || `claude ended without a result (${ended.ended}, exit code ${ended.exitCode})`,
    };
    return classify(result, { timedOut: ended.ended === 'timeout', overTurns: overTurns.signal.aborted, stderr, resetAt: parser.rateLimitResetAt });
  },

  view: claudeCodeView,

  reconstruct(transcriptPath: string): SessionResult | null {
    let text: string;
    try {
      text = readFileSync(transcriptPath, 'utf8');
    } catch {
      return null;
    }
    const parser = new StreamParser();
    for (const line of text.split('\n')) parser.line(line);
    const result = parser.result();
    return result && classify(result, { timedOut: false, overTurns: false, stderr: '', resetAt: parser.rateLimitResetAt });
  },
};

/** Say why a failed session failed, in the terms the state machine routes on. */
function classify(
  result: SessionResult,
  how: { timedOut: boolean; overTurns: boolean; stderr: string; resetAt: string | undefined },
): SessionResult {
  if (!result.isError) return result;
  if (how.timedOut) return { ...result, errorKind: 'timeout' };
  if (how.overTurns) return { ...result, errorKind: 'max-turns' };
  const said = `${result.resultText} ${how.stderr}`;
  const limit = detectRateLimit(said);
  if (!limit) return result;
  // The failure's own text names the reset time first; then the window end the stream reported; then
  // a time of day in the text.
  const resetAt = limit.resetAt ?? how.resetAt ?? resetTimeOfDay(said, new Date());
  return { ...result, errorKind: 'rate-limit', ...(resetAt === undefined ? {} : { rateLimitResetAt: resetAt }) };
}
