import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { commandLine, createCodex, filesystem, gitFolders, interactiveCommand, tomlString } from '../../../src/adapters/harness/codex/codex.js';
import { detectCodexRateLimit } from '../../../src/adapters/harness/codex/rate-limit.js';
import { CodexStreamParser } from '../../../src/adapters/harness/codex/stream.js';
import type { SessionRequest } from '../../../src/adapters/harness/harness.js';
import type { ExecRequest, ExecResult, Executor } from '../../../src/runtime/executor/executor.js';

/**
 * Recorded with Codex CLI 0.160 on 2026-11-18, through this adapter: a session that wrote a file
 * and committed it in a linked worktree, and a run that resumed it.
 */
const SESSION = readFileSync(new URL('./fixtures/codex-session.jsonl', import.meta.url), 'utf8');
const RESUMED = readFileSync(new URL('./fixtures/codex-resumed.jsonl', import.meta.url), 'utf8');
const THREAD = '01a1f0e4-5f1b-7961-a1da-914cf1ceefe6';
const NOW = new Date('2026-11-18T12:00:00Z');

const codex = createCodex({ now: () => NOW });
const lines = (...events: object[]) => `${events.map((event) => JSON.stringify(event)).join('\n')}\n`;

let dir: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'agentsatwork-codex-')));
});

/** An executor that plays back output in the chunks given, instead of starting a process. */
function playback(chunks: string[], end: Partial<ExecResult> = {}): Executor & { requests: ExecRequest[] } {
  const requests: ExecRequest[] = [];
  return {
    id: 'host',
    endLeftover: async () => false,
    requests,
    async run(request, signal) {
      requests.push(request);
      for (const chunk of chunks) {
        if (signal?.aborted) return { exitCode: null, ended: 'aborted', stdout: '', stderr: '', durationMs: 1, ...end };
        request.onOutput?.(chunk, 'stdout');
      }
      return { exitCode: 0, ended: 'exited', stdout: chunks.join(''), stderr: '', durationMs: 1, ...end };
    },
  };
}

function request(executor: Executor, changes: Partial<SessionRequest> = {}): SessionRequest {
  return {
    role: { model: 'gpt-6.1-terra', maxTurns: 200, readOnly: false },
    cwd: dir,
    prompt: 'Implement the spec.',
    systemPrompt: 'You are the engineer.',
    sessionId: '11111111-1111-4111-8111-111111111111',
    transcriptPath: join(dir, 'logs', 'implement.jsonl'),
    executor,
    env: { PATH: '/usr/bin:/bin', HOME: '/home/runner' },
    secretPaths: ['/etc/agentsatwork/env'],
    timeoutMs: 60_000,
    ...changes,
  };
}

describe('the Codex event stream', () => {
  it('reads the thread id, the turns, the final message, and the usage of a recorded session', () => {
    const parser = new CodexStreamParser();
    const notes = SESSION.split('\n').map((line) => parser.line(line)).filter((note) => note !== null);
    expect(notes).toEqual(["Bash: printf 'hi\\n' > hello.txt && git add hello.txt && git -c user.name=p -c user.email=p@example.invalid commit -m hello"]);
    expect(parser.result('gpt-6.1-terra')).toEqual({
      sessionId: THREAD,
      isError: false,
      // Two messages and one command.
      turns: 3,
      model: 'gpt-6.1-terra',
      resultText: expect.stringContaining('Committed it as `9168a7e`'),
      usage: { input: 11830, output: 174, cacheRead: 27904, cacheWrite: 0 },
    });
  });

  it('reports the usage of the whole thread for a resumed run', () => {
    const parser = new CodexStreamParser();
    for (const line of RESUMED.split('\n')) parser.line(line);
    expect(parser.result('m')).toMatchObject({ sessionId: THREAD, resultText: 'DONE', turns: 3, usage: { input: 12225, output: 270, cacheRead: 67712, cacheWrite: 0 } });
  });

  it('counts a command once, across its start and its end', () => {
    const parser = new CodexStreamParser();
    const item = { id: 'item_1', type: 'command_execution', command: "/bin/zsh -lc 'npm test'" };
    expect(parser.line(JSON.stringify({ type: 'item.started', item }))).toBe('Bash: npm test');
    expect(parser.line(JSON.stringify({ type: 'item.completed', item }))).toBeNull();
    expect(parser.turns).toBe(1);
  });

  it('names the files of a file change', () => {
    const parser = new CodexStreamParser();
    const note = parser.line(JSON.stringify({ type: 'item.completed', item: { id: 'item_2', type: 'file_change', changes: [{ path: 'src/a.ts', kind: 'update' }] } }));
    expect(note).toBe('Edit: src/a.ts');
  });

  it('treats a warning item before a completed turn as no error, and a failed turn as one', () => {
    const warned = new CodexStreamParser();
    for (const line of lines({ type: 'thread.started', thread_id: 't' }, { type: 'item.completed', item: { id: 'item_0', type: 'error', message: 'model switched' } }, { type: 'turn.completed', usage: {} }).split('\n')) warned.line(line);
    expect(warned.result('m')).toMatchObject({ isError: false });

    const failed = new CodexStreamParser();
    for (const line of lines({ type: 'thread.started', thread_id: 't' }, { type: 'error', message: 'Reconnecting... 1/5' }, { type: 'turn.failed', error: { message: 'stream disconnected' } }).split('\n')) failed.line(line);
    expect(failed.result('m')).toEqual({ sessionId: 't', isError: true, errorKind: 'other', turns: 0, model: 'm', resultText: 'stream disconnected' });
  });

  it('skips malformed lines and unknown events', () => {
    const parser = new CodexStreamParser();
    expect(parser.line('not json')).toBeNull();
    expect(parser.line(JSON.stringify({ type: 'something.new' }))).toBeNull();
    expect(parser.result('m')).toBeNull();
  });
});

describe('a Codex session', () => {
  it('returns what the stream says, writes every line to the transcript, and names the thread at once', async () => {
    const executor = playback([SESSION.slice(0, 50), SESSION.slice(50)]);
    const named: string[] = [];
    const result = await codex.run(request(executor, { onSessionId: (id) => named.push(id) }));
    expect(result).toMatchObject({ sessionId: THREAD, isError: false, turns: 3, model: 'gpt-6.1-terra' });
    expect(named).toEqual([THREAD]);
    expect(readFileSync(join(dir, 'logs', 'implement.jsonl'), 'utf8')).toBe(SESSION);
    expect(executor.requests[0]).toMatchObject({ cwd: dir, stdin: 'Implement the spec.', env: { PATH: '/usr/bin:/bin', HOME: '/home/runner' }, timeoutMs: 60_000 });
  });

  it('keeps the transcript with what looks like a credential hidden', async () => {
    const leak = `${JSON.stringify({ type: 'item.completed', item: { id: 'item_9', type: 'command_execution', command: 'env', aggregated_output: 'OPENAI_API_KEY=sk-proj-0123456789abcdef', exit_code: 0, status: 'completed' } })}\n`;
    await codex.run(request(playback([SESSION + leak])));
    const kept = readFileSync(join(dir, 'logs', 'implement.jsonl'), 'utf8');
    expect(kept).not.toContain('sk-proj-0123456789abcdef');
    expect(kept.trim().split('\n').at(-1)).toContain('OPENAI_API_KEY=[redacted]');
  });

  it('appends a resumed run to the transcript and does not name the thread again', async () => {
    mkdirSync(join(dir, 'logs'));
    writeFileSync(join(dir, 'logs', 'implement.jsonl'), SESSION);
    const named: string[] = [];
    const result = await codex.run(request(playback([RESUMED]), { resumeSessionId: THREAD, onSessionId: (id) => named.push(id) }));
    expect(result).toMatchObject({ sessionId: THREAD, resultText: 'DONE' });
    expect(named).toEqual([]);
    expect(readFileSync(join(dir, 'logs', 'implement.jsonl'), 'utf8')).toBe(SESSION + RESUMED);
  });

  it('kills the session past its turn cap and says so', async () => {
    const commands = Array.from({ length: 5 }, (_, i) => lines({ type: 'item.started', item: { id: `item_${i}`, type: 'command_execution', command: 'ls' } }));
    const result = await codex.run(request(playback([lines({ type: 'thread.started', thread_id: 't' }), ...commands]), { role: { model: 'm', maxTurns: 2, readOnly: false } }));
    expect(result).toMatchObject({ sessionId: 't', isError: true, errorKind: 'max-turns', turns: 3 });
  });

  it('says a timed-out session timed out, and keeps the thread id it had', async () => {
    const result = await codex.run(request(playback([lines({ type: 'thread.started', thread_id: 't' })], { ended: 'timeout', exitCode: null })));
    expect(result).toMatchObject({ sessionId: 't', isError: true, errorKind: 'timeout' });
  });

  it('reads a usage limit and when it lifts from a failed turn', async () => {
    const failed = lines({ type: 'thread.started', thread_id: 't' }, { type: 'turn.failed', error: { message: "You've hit your usage limit. Try again in 2 hours 30 minutes." } });
    const result = await codex.run(request(playback([failed], { exitCode: 1 })));
    expect(result).toMatchObject({ isError: true, errorKind: 'rate-limit', rateLimitResetAt: '2026-11-18T14:30:00.000Z' });
  });

  it('falls back to what it printed on standard error when the stream holds no result', async () => {
    const result = await codex.run(request(playback([], { exitCode: 1, stderr: 'Error loading configuration' })));
    expect(result).toMatchObject({ sessionId: '', isError: true, errorKind: 'other', resultText: 'Error loading configuration' });
  });
});

describe('reconstructing a Codex session from its transcript', () => {
  it('gives the result a live run would have given, without a model, and null without a result', () => {
    const path = join(dir, 'done.jsonl');
    writeFileSync(path, SESSION + RESUMED);
    // A transcript a resumed run was appended to reads as its last run.
    expect(codex.reconstruct(path)).toEqual({ sessionId: THREAD, isError: false, turns: 3, resultText: 'DONE', usage: { input: 12225, output: 270, cacheRead: 67712, cacheWrite: 0 } });
    writeFileSync(path, lines({ type: 'thread.started', thread_id: 't' }));
    expect(codex.reconstruct(path)).toBeNull();
    expect(codex.reconstruct(join(dir, 'missing.jsonl'))).toBeNull();
  });
});

describe('the Codex command line', () => {
  it('ignores the person own config, sets the model, the instructions, and the permission profile, and reads the prompt from standard input', () => {
    const argv = commandLine(request(playback([])));
    expect(argv.slice(0, 2)).toEqual(['codex', 'exec']);
    expect(argv.at(-1)).toBe('-');
    expect(argv).toEqual(expect.arrayContaining(['--json', '--ignore-user-config', '--ignore-rules', '-m', 'gpt-6.1-terra']));
    expect(argv).toContain('developer_instructions="You are the engineer."');
    expect(argv).toContain('default_permissions="agentsatwork"');
    expect(argv).toContain('approval_policy="never"');
    expect(argv).toContain('web_search="disabled"');
    // Only the park triage searches the web.
    expect(commandLine({ ...request(playback([])), web: true })).toContain('web_search="live"');
    for (const feature of ['browser_use', 'computer_use', 'apps', 'plugins', 'multi_agent']) expect(argv.join(' ')).toContain(`--disable ${feature}`);
    // The permission profile replaces the sandbox mode; Codex refuses both at once.
    expect(argv).not.toContain('-s');
  });

  it('resumes a thread by its id, with the same settings', () => {
    const argv = commandLine(request(playback([]), { resumeSessionId: THREAD }));
    expect(argv.slice(0, 3)).toEqual(['codex', 'exec', 'resume']);
    expect(argv.slice(-2)).toEqual([THREAD, '-']);
    expect(argv).toContain('default_permissions="agentsatwork"');
  });

  it("sets the role's effort as a TOML string among the overrides, new or resumed, and none when the role sets none", () => {
    const role = { model: 'gpt-6.1-terra', effort: 'medium', maxTurns: 200, readOnly: false };
    for (const argv of [commandLine(request(playback([]), { role })), commandLine(request(playback([]), { role, resumeSessionId: THREAD }))]) {
      expect(argv.slice(argv.indexOf('model_reasoning_effort="medium"') - 1, argv.indexOf('model_reasoning_effort="medium"') + 1)).toEqual(['-c', 'model_reasoning_effort="medium"']);
    }
    expect(commandLine(request(playback([]), { role: { ...role, effort: 'very "high"' } }))).toContain('model_reasoning_effort="very \\"high\\""');
    expect(commandLine(request(playback([]))).join(' ')).not.toContain('model_reasoning_effort');
  });

  it('opens a conversation with the script as developer instructions', () => {
    expect(interactiveCommand({ cwd: dir, systemPrompt: 'Interview "them".', initialPrompt: 'Start.', env: {} })).toEqual(['codex', '-c', 'developer_instructions="Interview \\"them\\"."', 'Start.']);
  });

  it('writes TOML strings with every character that needs it escaped', () => {
    expect(tomlString('a "b" \\ c\nd\te\u0001\u007f')).toBe('"a \\"b\\" \\\\ c\\nd\\te\\u0001\\u007f"');
  });
});

describe('the file access of a Codex session', () => {
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' });

  it('lets a writing role write its worktree and the git folders a commit writes, and denies the secrets', () => {
    const main = join(dir, 'main');
    mkdirSync(main);
    git(main, 'init', '-q', '-b', 'main');
    git(main, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'init');
    git(main, 'worktree', 'add', '-q', '-b', 'job', join(dir, 'wt'));

    expect(gitFolders(join(dir, 'wt'))).toEqual([join(main, '.git', 'worktrees', 'wt'), join(main, '.git', 'objects'), join(main, '.git', 'refs'), join(main, '.git', 'logs')]);
    expect(gitFolders(main)).toEqual([join(main, '.git', 'objects'), join(main, '.git', 'refs'), join(main, '.git', 'logs')]);
    expect(gitFolders(dir)).toEqual([]);

    const access = filesystem({ role: { model: 'm', maxTurns: 1, readOnly: false }, cwd: join(dir, 'wt'), secretPaths: ['/etc/agentsatwork/env'], env: { HOME: '/home/runner' } });
    expect(access).toEqual({
      ':root': 'read',
      ':tmpdir': 'write',
      ':slash_tmp': 'write',
      ':workspace_roots': 'write',
      [join(main, '.git', 'worktrees', 'wt')]: 'write',
      [join(main, '.git', 'objects')]: 'write',
      [join(main, '.git', 'refs')]: 'write',
      [join(main, '.git', 'logs')]: 'write',
      '/etc/agentsatwork/env': 'none',
      '/home/runner/.ssh': 'none',
      '/home/runner/.config/gh': 'none',
      '/home/runner/.codex/auth.json': 'none',
    });
  });

  it('gives a read-only role no folder to write but the temporary ones', () => {
    const access = filesystem({ role: { model: 'm', maxTurns: 1, readOnly: true }, cwd: dir, secretPaths: [], env: { CODEX_HOME: '/srv/codex' } });
    expect(access).toEqual({ ':root': 'read', ':tmpdir': 'write', ':slash_tmp': 'write', '/srv/codex/auth.json': 'none' });
  });
});

describe('the Codex rate limit wordings', () => {
  it('reads "try again in" as a span from now, and "try again at" as a local time', () => {
    expect(detectCodexRateLimit('usage limit reached, try again in 1 day 2 hours', NOW)).toEqual({ resetAt: '2026-11-19T14:00:00.000Z' });
    const at = detectCodexRateLimit("You've hit your usage limit. Try again at 3:05 PM.", NOW)!;
    const when = new Date(at.resetAt!);
    expect([when.getHours(), when.getMinutes()]).toEqual([15, 5]);
    expect(when.getTime()).toBeGreaterThan(NOW.getTime());
    const dated = new Date(detectCodexRateLimit('usage limit: try again at Nov 21st, 2026 9:30 AM', NOW)!.resetAt!);
    expect([dated.getMonth(), dated.getDate(), dated.getHours(), dated.getMinutes()]).toEqual([10, 21, 9, 30]);
  });

  it('knows a 429 as a rate limit, and anything else as none', () => {
    expect(detectCodexRateLimit('exceeded retry limit, last status: 429 Too Many Requests', NOW)).toEqual({});
    expect(detectCodexRateLimit('stream disconnected before completion', NOW)).toBeNull();
  });
});

describe('the Codex check', () => {
  const answering = (answers: Record<string, Partial<ExecResult>>): Executor => ({
    id: 'host',
    endLeftover: async () => false,
    async run(request) {
      const said = 'argv' in request.command ? answers[request.command.argv.slice(1).join(' ')] : undefined;
      if (said === undefined) throw new Error('not found');
      return { exitCode: 0, ended: 'exited', stdout: '', stderr: '', durationMs: 1, ...said };
    },
  });

  it('passes with the version and the login method', async () => {
    const lines = await codex.check({ executor: answering({ '--version': { stdout: 'codex-cli 0.160.0\n' }, 'login status': { stdout: 'Logged in using ChatGPT\n' } }), env: {}, cwd: dir });
    expect(lines.map((line) => [line.passed, line.found])).toEqual([
      [true, 'codex: codex-cli 0.160.0, reports tokens and turns, not cost'],
      [true, 'codex: logged in using ChatGPT'],
    ]);
  });

  it('fails when the program is missing, and when it is not logged in', async () => {
    expect((await codex.check({ executor: answering({}), env: {}, cwd: dir }))[0]).toMatchObject({ passed: false });
    const lines = await codex.check({ executor: answering({ '--version': { stdout: 'codex-cli 0.160.0' }, 'login status': { exitCode: 1, stderr: 'Not logged in' } }), env: {}, cwd: dir });
    expect(lines[1]).toMatchObject({ passed: false, found: 'codex: not logged in, as seen from the environment a session gets' });
  });
});
