import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, statSync, writeSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fail, pass } from '../../../runtime/doctor/check.js';
import type { HarnessAdapter, SessionRequest, SessionResult } from '../harness.js';
import { runInTerminal, type InteractiveRequest } from '../interactive.js';
import { redactLine } from '../redact.js';
import { detectCodexRateLimit } from './rate-limit.js';
import { CodexStreamParser } from './stream.js';
import { codexView } from './view.js';

const MAX_STDERR_LENGTH = 2000;
const CHECK_TIMEOUT_MS = 30_000;

/** The permission profile every session runs under, defined on the command line. */
const PROFILE = 'agentsatwork';

/**
 * Features of Codex that reach beyond the job (DESIGN.md section 9): browsers, the computer,
 * connected apps and plugins, image generation, sub-agents, other worktrees, and the hooks a
 * repository may bring. Each is a feature flag of Codex CLI 0.160, turned off for every session.
 */
const DISABLED_FEATURES = [
  'apps',
  'browser_use',
  'browser_use_external',
  'computer_use',
  'image_generation',
  'in_app_browser',
  'in_app_local_automation',
  'plugins',
  'remote_plugin',
  'hooks',
  'multi_agent',
  'worktrees',
];

/**
 * The file access of one session, as a Codex permission profile: everything may be read and the
 * temporary folders written, a writing role writes its worktree and the git folder the worktree
 * commits into, and nobody reads the secret files, the SSH keys, the code host's login, or Codex's
 * own login. A more specific path wins, so a denied file stays denied inside a writable folder.
 * Codex runs every command the agent starts in this sandbox; the network is off in it.
 */
export function filesystem(request: Pick<SessionRequest, 'role' | 'cwd' | 'secretPaths' | 'env'>): Record<string, 'read' | 'write' | 'none'> {
  const access: Record<string, 'read' | 'write' | 'none'> = { ':root': 'read', ':tmpdir': 'write', ':slash_tmp': 'write' };
  if (!request.role.readOnly) {
    access[':workspace_roots'] = 'write';
    for (const folder of gitFolders(request.cwd)) access[folder] = 'write';
  }
  const home = request.env.HOME;
  const codexHome = request.env.CODEX_HOME ?? (home === undefined ? undefined : join(home, '.codex'));
  const denied = [
    ...request.secretPaths,
    ...(home === undefined ? [] : [join(home, '.ssh'), join(home, '.config', 'gh')]),
    ...(codexHome === undefined ? [] : [join(codexHome, 'auth.json')]),
  ];
  for (const path of denied) access[path] = 'none';
  return access;
}

/**
 * The git folders a commit in the worktree writes: for a linked worktree, its own folder under the
 * repository's `.git/worktrees`, and the shared objects, refs, and logs. Codex keeps the root of
 * any `.git` folder read-only even inside a writable folder, as the sandbox showed (2026-11-18), so
 * each is named. For a plain checkout the same three under its own `.git`.
 */
export function gitFolders(worktree: string): string[] {
  const dotGit = join(worktree, '.git');
  let own: string;
  try {
    if (statSync(dotGit).isDirectory()) own = dotGit;
    else {
      const gitdir = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, 'utf8'))?.[1]?.trim();
      if (gitdir === undefined) return [];
      own = resolve(worktree, gitdir);
    }
  } catch {
    return [];
  }
  let common = own;
  try {
    common = resolve(own, readFileSync(join(own, 'commondir'), 'utf8').trim());
  } catch {
    // No commondir file: a plain checkout, whose git folder is its own.
  }
  const real = (path: string) => {
    try {
      return realpathSync(path);
    } catch {
      return path;
    }
  };
  const shared = ['objects', 'refs', 'logs'].map((name) => join(real(common), name));
  return own === common ? shared : [real(own), ...shared];
}

/** The settings every session gets, as `-c` overrides, after the person's own config is ignored. */
function settings(request: SessionRequest): string[] {
  const overrides = [
    `developer_instructions=${tomlString(request.systemPrompt)}`,
    `default_permissions=${tomlString(PROFILE)}`,
    `permissions.${PROFILE}.filesystem=${tomlTable(filesystem(request))}`,
    'approval_policy="never"',
    // Only the park triage searches the web (decided 2026-11-21). Codex has no fetch tool of its own,
    // and the sandbox's network stays off, so the commands it runs still cannot reach out.
    `web_search="${request.web === true ? 'live' : 'disabled'}"`,
    ...(request.role.effort !== undefined ? [`model_reasoning_effort=${tomlString(request.role.effort)}`] : []),
  ];
  return [
    '--json',
    // The config and rules of whoever runs the runtime (MCP servers, profiles, allow rules) stay out of the session.
    '--ignore-user-config',
    '--ignore-rules',
    '-m',
    request.role.model,
    ...overrides.flatMap((override) => ['-c', override]),
    ...DISABLED_FEATURES.flatMap((feature) => ['--disable', feature]),
  ];
}

/**
 * The command line of one headless session. The prompt goes in on standard input (`-`); the
 * worktree is the process's working folder, for a resumed session too, which takes no `-C`. Codex
 * has no flag for a system prompt: the role prompt goes in as `developer_instructions`, which a
 * real session followed (2026-11-18), so the repository's own `AGENTS.md` is read as usual and
 * nothing is written into the worktree.
 */
export function commandLine(request: SessionRequest): [string, ...string[]] {
  if (request.resumeSessionId !== undefined) return ['codex', 'exec', 'resume', ...settings(request), request.resumeSessionId, '-'];
  return ['codex', 'exec', ...settings(request), '--skip-git-repo-check', '-'];
}

/**
 * The command line of a conversation: Codex's own interactive mode, with the script as developer
 * instructions and the opener as the first message. The person's own config applies: it is their
 * tool, and it asks them before it writes a file.
 */
export function interactiveCommand(request: InteractiveRequest): [string, ...string[]] {
  return ['codex', '-c', `developer_instructions=${tomlString(request.systemPrompt)}`, request.initialPrompt];
}

export interface CodexOptions {
  /** The clock a rate limit's "try again in" is counted from. */
  now?: () => Date;
}

export function createCodex(options: CodexOptions = {}): HarnessAdapter {
  const now = options.now ?? (() => new Date());
  return {
    id: 'codex',
    // The thread id is Codex's own, reported in the first event. Cost is not reported, tokens are.
    capabilities: () => ({ resume: true, sessionId: false, systemPrompt: true, reportsCostUsd: false, reportsTokens: true }),

    interactive: (request) => runInTerminal(interactiveCommand(request), request.cwd, request.env),

    // A person's own Codex login, made by `codex login` with the folder as CODEX_HOME (setup decision 7).
    // The device login prints a link and a code, which the person opens and enters on their own machine.
    login: {
      kind: 'tool',
      command: ['codex', 'login', '--device-auth'],
      present: (folder) => existsSync(join(folder, 'auth.json')),
      env: (folder) => ({ CODEX_HOME: folder }),
    },

    async check({ executor, env, cwd }) {
      const area = 'Harness';
      const codex = (...args: string[]) => executor.run({ command: { argv: ['codex', ...args] }, cwd, env, timeoutMs: CHECK_TIMEOUT_MS });
      let version;
      try {
        version = await codex('--version');
      } catch {
        version = undefined;
      }
      if (version === undefined || version.exitCode !== 0) {
        return [fail(area, 'codex: the codex program is not on the PATH that session_env passes on', 'Install the Codex CLI, and list PATH under session_env with the folder of codex in it.')];
      }
      const lines = [pass(area, `codex: ${version.stdout.trim().split('\n')[0]}, reports tokens and turns, not cost`)];
      // Asking the tool is free and sees what a session would see: the login is under CODEX_HOME,
      // or ~/.codex, so HOME (or CODEX_HOME) must be passed on.
      const status = await codex('login', 'status');
      const said = `${status.stdout}\n${status.stderr}`;
      lines.push(
        status.exitCode === 0 && /logged in/i.test(said)
          ? pass(area, `codex: ${said.trim().split('\n')[0]!.replace(/^Logged in/i, 'logged in')}`)
          : fail(
              area,
              'codex: not logged in, as seen from the environment a session gets',
              "Log the person in again: the operator runs agentsatwork people add <their email>, and the person approves Codex's login from their own machine.",
            ),
      );
      return lines;
    },

    async run(request: SessionRequest, signal?: AbortSignal): Promise<SessionResult> {
      const parser = new CodexStreamParser();
      // Codex has no turn cap of its own: the runtime counts the turns and kills the session past it.
      const overTurns = new AbortController();
      const stop = signal ? AbortSignal.any([signal, overTurns.signal]) : overTurns.signal;

      mkdirSync(dirname(request.transcriptPath), { recursive: true });
      const transcript = openSync(request.transcriptPath, request.resumeSessionId === undefined ? 'w' : 'a');
      let pending = '';
      let named = false;
      const take = (line: string) => {
        // Every line is kept with what looks like a credential hidden (decided 2026-11-21).
        writeSync(transcript, `${redactLine(line)}\n`);
        const note = parser.line(line);
        if (!named && parser.sessionId !== undefined) {
          named = true;
          if (parser.sessionId !== request.resumeSessionId) request.onSessionId?.(parser.sessionId);
        }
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
      const result = parser.result(request.role.model) ?? {
        // Neither completed nor failed: the tool was killed, or died before it finished.
        sessionId: parser.sessionId ?? request.resumeSessionId ?? '',
        isError: true,
        errorKind: 'other' as const,
        turns: parser.turns,
        model: request.role.model,
        resultText: stderr || `codex ended without a result (${ended.ended}, exit code ${ended.exitCode})`,
      };
      return classify(result, { timedOut: ended.ended === 'timeout', overTurns: overTurns.signal.aborted, stderr, now: now() });
    },

    view: codexView,

    reconstruct(transcriptPath: string): SessionResult | null {
      let text: string;
      try {
        text = readFileSync(transcriptPath, 'utf8');
      } catch {
        return null;
      }
      const parser = new CodexStreamParser();
      for (const line of text.split('\n')) parser.line(line);
      // The transcript does not name the model; the run as booked does.
      const result = parser.result('');
      if (result === null) return null;
      delete result.model;
      // A span from now ("try again in 2 hours") means nothing read later, so no reset time here.
      return classify(result, { timedOut: false, overTurns: false, stderr: '', now: undefined });
    },
  };
}

export const codex: HarnessAdapter = createCodex();

/** Say why a failed session failed, in the terms the state machine routes on. */
function classify(result: SessionResult, how: { timedOut: boolean; overTurns: boolean; stderr: string; now: Date | undefined }): SessionResult {
  if (!result.isError) return result;
  if (how.timedOut) return { ...result, errorKind: 'timeout' };
  if (how.overTurns) return { ...result, errorKind: 'max-turns' };
  const limit = detectCodexRateLimit(`${result.resultText} ${how.stderr}`, how.now ?? new Date(0));
  if (!limit) return result;
  const resetAt = how.now === undefined ? undefined : limit.resetAt;
  return { ...result, errorKind: 'rate-limit', ...(resetAt === undefined ? {} : { rateLimitResetAt: resetAt }) };
}

/** A TOML basic string. */
export function tomlString(value: string): string {
  const escaped = value.replace(/[\\"\u0000-\u001f\u007f]/g, (char) => {
    const named: Record<string, string> = { '\\': '\\\\', '"': '\\"', '\b': '\\b', '\t': '\\t', '\n': '\\n', '\f': '\\f', '\r': '\\r' };
    return named[char] ?? `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`;
  });
  return `"${escaped}"`;
}

/** A TOML inline table of strings. */
function tomlTable(table: Record<string, string>): string {
  return `{${Object.entries(table)
    .map(([key, value]) => `${tomlString(key)}=${tomlString(value)}`)
    .join(',')}}`;
}
