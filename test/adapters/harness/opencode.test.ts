import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import type { SessionRequest } from '../../../src/adapters/harness/harness.js';
import { commandLine, inlineConfig, interactiveCommand, opencode, permission, sessionEnv } from '../../../src/adapters/harness/opencode/opencode.js';
import { OpenCodeStreamParser, redact, sessionTotals } from '../../../src/adapters/harness/opencode/stream.js';
import type { ExecRequest, ExecResult, Executor } from '../../../src/runtime/executor/executor.js';

/**
 * Session output in the shape the run command of OpenCode 1.2.15 prints with `--format json`,
 * written by hand from its source (2026-11-18): no real session could be recorded, since the free
 * models' quota was used up and the stored provider key did not work. The error event is the shape
 * a real failed session printed, with its key replaced.
 */
const SESSION = 'ses_e0f0f8dadffeqrMnLq1OKQe8kF';
const event = (type: string, extra: object) => ({ type, timestamp: 1795043652240, sessionID: SESSION, ...extra });
const step = () => event('step_start', { part: { type: 'step-start', id: 'prt_1', sessionID: SESSION, messageID: 'msg_1' } });
const finish = (cost: number, input: number, output: number, reasoning = 0, read = 0, write = 0) =>
  event('step_finish', { part: { type: 'step-finish', reason: 'tool-calls', cost, tokens: { input, output, reasoning, cache: { read, write } } } });
const tool = (name: string, input: object) => event('tool_use', { part: { type: 'tool', tool: name, callID: 'call_1', state: { status: 'completed', input, output: 'ok', title: '', metadata: {}, time: { start: 1, end: 2 } } } });
const said = (text: string) => event('text', { part: { type: 'text', text, time: { start: 1, end: 2 } } });
const FAILED = event('error', { error: { name: 'UnknownError', data: { message: "TypeError: Header '14' has invalid value: 'Bearer not-a-real-key'" } } });

const lines = (...events: object[]) => `${events.map((one) => JSON.stringify(one)).join('\n')}\n`;
const RUN = lines(step(), tool('bash', { command: 'npm test' }), finish(0.25, 1000, 50, 10, 4000, 0), step(), tool('edit', { filePath: '/work/src/a.ts' }), finish(0.5, 1200, 80, 0, 5000, 100), step(), said('Implemented it.'), finish(0.125, 300, 20));

let dir: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'agentsatwork-opencode-')));
});

/**
 * An executor that plays back the session's output, and answers `opencode export` with the given
 * text, or fails it when none is given.
 */
function playback(chunks: string[], end: Partial<ExecResult> = {}, exportText?: string, errChunks: string[] = []): Executor & { requests: ExecRequest[] } {
  const requests: ExecRequest[] = [];
  return {
    id: 'host',
    endLeftover: async () => false,
    requests,
    async run(request, signal) {
      requests.push(request);
      if ('argv' in request.command && request.command.argv[1] === 'export') {
        return { exitCode: exportText === undefined ? 1 : 0, ended: 'exited', stdout: exportText ?? '', stderr: '', durationMs: 1 };
      }
      for (const chunk of errChunks) {
        request.onOutput?.(chunk, 'stderr');
        if (signal?.aborted) return { exitCode: null, ended: 'aborted', stdout: '', stderr: errChunks.join(''), durationMs: 1, ...end };
      }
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
    role: { model: 'openrouter/openai/gpt-5.1', maxTurns: 200, readOnly: false },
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

const exportOf = (...assistant: { cost: number; input: number; output: number }[]) =>
  JSON.stringify({
    info: { id: SESSION },
    messages: [
      { info: { role: 'user' }, parts: [] },
      ...assistant.map(({ cost, input, output }) => ({ info: { role: 'assistant', cost, tokens: { input, output, reasoning: 0, cache: { read: 0, write: 0 } } }, parts: [] })),
    ],
  });

describe('the OpenCode event stream', () => {
  it('reads the session id, the turns, the last text, and what the model calls cost', () => {
    const parser = new OpenCodeStreamParser();
    const notes = RUN.split('\n').map((line) => parser.line(line)).filter((note) => note !== null);
    expect(notes).toEqual(['Bash: npm test', 'Edit: /work/src/a.ts']);
    expect(parser.result('m')).toEqual({
      sessionId: SESSION,
      isError: false,
      turns: 3,
      model: 'm',
      resultText: 'Implemented it.',
      costUsd: 0.875,
      usage: { input: 2500, output: 160, cacheRead: 9000, cacheWrite: 100 },
    });
  });

  it('reports an error with any credential in it hidden', () => {
    const parser = new OpenCodeStreamParser();
    parser.line(JSON.stringify(FAILED));
    const result = parser.result('m')!;
    expect(result).toMatchObject({ sessionId: SESSION, isError: true, errorKind: 'other' });
    expect(result.resultText).toBe("TypeError: Header '14' has invalid value: 'Bearer [redacted]'");
  });

  it('has no result before a model call finished or an error came', () => {
    const parser = new OpenCodeStreamParser();
    parser.line(JSON.stringify(step()));
    parser.line('not json');
    expect(parser.result('m')).toBeNull();
  });

  it('adds up a whole session from its export', () => {
    expect(sessionTotals(exportOf({ cost: 0.1, input: 10, output: 2 }, { cost: 0.2, input: 20, output: 3 }))).toEqual({ costUsd: 0.30000000000000004, input: 30, output: 5, cacheRead: 0, cacheWrite: 0 });
    expect(sessionTotals('Session not found')).toBeNull();
  });

  it('hides bearer tokens, provider keys, and keys in URLs', () => {
    expect(redact('Authorization: Bearer abc.def-123')).toBe('Authorization: Bearer [redacted]');
    expect(redact('key sk-or-v1-0123456789abcdef and ghp_0123456789abcdefghij')).toBe('key [redacted] and [redacted]');
    expect(redact('https://x.example/v1?key=AIza123&x=1')).toBe('https://x.example/v1?key=[redacted]&x=1');
  });
});

describe('an OpenCode session', () => {
  it('returns what the stream says with the session totals from the export, and names the session at once', async () => {
    const executor = playback([RUN.slice(0, 40), RUN.slice(40)], {}, exportOf({ cost: 0.5, input: 9000, output: 400 }));
    const named: string[] = [];
    const result = await opencode.run(request(executor, { onSessionId: (id) => named.push(id) }));
    expect(result).toEqual({
      sessionId: SESSION,
      isError: false,
      turns: 3,
      model: 'openrouter/openai/gpt-5.1',
      resultText: 'Implemented it.',
      costUsd: 0.5,
      usage: { input: 9000, output: 400, cacheRead: 0, cacheWrite: 0 },
    });
    expect(named).toEqual([SESSION]);
    expect(readFileSync(join(dir, 'logs', 'implement.jsonl'), 'utf8')).toBe(RUN);
    expect(executor.requests[0]).toMatchObject({ cwd: dir, stdin: 'Implement the spec.', timeoutMs: 60_000 });
    expect(executor.requests[1]!.command).toEqual({ argv: ['opencode', 'export', SESSION] });
  });

  it("counts this run's model calls when the export fails", async () => {
    const result = await opencode.run(request(playback([RUN])));
    expect(result).toMatchObject({ costUsd: 0.875, usage: { input: 2500, output: 160, cacheRead: 9000, cacheWrite: 100 } });
  });

  it('keeps no credential in the transcript', async () => {
    await opencode.run(request(playback([lines(FAILED)])));
    expect(readFileSync(join(dir, 'logs', 'implement.jsonl'), 'utf8')).not.toContain('NOTAREALKEY');
  });

  it('appends a resumed run to the transcript and does not name the session again', async () => {
    mkdirSync(join(dir, 'logs'));
    writeFileSync(join(dir, 'logs', 'implement.jsonl'), RUN);
    const named: string[] = [];
    const executor = playback([RUN]);
    await opencode.run(request(executor, { resumeSessionId: SESSION, onSessionId: (id) => named.push(id) }));
    expect(named).toEqual([]);
    expect(readFileSync(join(dir, 'logs', 'implement.jsonl'), 'utf8')).toBe(RUN + RUN);
    expect(executor.requests[0]!.command).toEqual({ argv: expect.arrayContaining(['--session', SESSION]) });
  });

  it('kills the session past its turn cap and says so', async () => {
    const result = await opencode.run(request(playback([lines(step(), finish(0, 1, 1), step(), finish(0, 1, 1), step())]), { role: { model: 'm', maxTurns: 2, readOnly: false } }));
    expect(result).toMatchObject({ sessionId: SESSION, isError: true, errorKind: 'max-turns', turns: 3 });
  });

  it('stops at the first usage limit OpenCode logs, which it would otherwise retry without end', async () => {
    const limit = 'ERROR 2026-11-18T23:12:31 +4ms service=session.processor error=Free usage limit reached. Free models work in OpenCode\n';
    const result = await opencode.run(request(playback([RUN], {}, undefined, [limit])));
    expect(result).toMatchObject({ isError: true, errorKind: 'rate-limit' });
    expect(result.resultText).toContain('Free usage limit reached');
  });

  it('says a timed-out session timed out', async () => {
    const result = await opencode.run(request(playback([lines(step())], { ended: 'timeout', exitCode: null })));
    expect(result).toMatchObject({ sessionId: SESSION, isError: true, errorKind: 'timeout' });
  });
});

describe('reconstructing an OpenCode session from its transcript', () => {
  it("gives this run's result without a model, and null without one", () => {
    const path = join(dir, 'done.jsonl');
    writeFileSync(path, RUN);
    expect(opencode.reconstruct(path)).toEqual({ sessionId: SESSION, isError: false, turns: 3, resultText: 'Implemented it.', costUsd: 0.875, usage: { input: 2500, output: 160, cacheRead: 9000, cacheWrite: 100 } });
    writeFileSync(path, lines(step()));
    expect(opencode.reconstruct(path)).toBeNull();
    expect(opencode.reconstruct(join(dir, 'missing.jsonl'))).toBeNull();
  });
});

describe('the OpenCode command line and config', () => {
  it('runs the agentsatwork agent on the role model, prints JSON, and logs errors', () => {
    expect(commandLine(request(playback([])))).toEqual(['opencode', 'run', '--format', 'json', '--agent', 'agentsatwork', '-m', 'openrouter/openai/gpt-5.1', '--print-logs', '--log-level', 'ERROR']);
  });

  it("picks the role's effort as the model variant, and no variant when the role sets none", () => {
    const args = commandLine(request(playback([]), { role: { model: 'openrouter/openai/gpt-5.1', effort: 'high', maxTurns: 200, readOnly: false } }));
    expect(args.slice(args.indexOf('--variant'), args.indexOf('--variant') + 2)).toEqual(['--variant', 'high']);
    expect(commandLine(request(playback([])))).not.toContain('--variant');
  });

  it('hands the agent over inline, with the role prompt, and keeps .claude folders and updates out', () => {
    const env = sessionEnv(request(playback([])));
    expect(env).toMatchObject({ PATH: '/usr/bin:/bin', OPENCODE_DISABLE_CLAUDE_CODE: '1', OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DISABLE_LSP_DOWNLOAD: '1' });
    const config = JSON.parse(inlineConfig(request(playback([]))));
    expect(config).toMatchObject({ autoupdate: false, share: 'disabled', agent: { agentsatwork: { mode: 'primary', prompt: 'You are the engineer.' } } });
  });

  it('sets every permission, so none is left to a prompt nobody answers', () => {
    const writing = permission(request(playback([])));
    expect(Object.keys(writing).sort()).toEqual(['bash', 'codesearch', 'doom_loop', 'edit', 'external_directory', 'glob', 'grep', 'list', 'lsp', 'read', 'skill', 'task', 'todoread', 'todowrite', 'webfetch', 'websearch'].sort());
    expect(writing).toMatchObject({ edit: 'allow', task: 'deny', webfetch: 'deny', websearch: 'deny' });
    // Only the park triage is let onto the web.
    expect(permission({ ...request(playback([])), web: true })).toMatchObject({ webfetch: 'allow', websearch: 'allow', task: 'deny' });
    expect(writing.read).toMatchObject({ '*': 'allow', '/etc/agentsatwork/env': 'deny', '/home/runner/.ssh/**': 'deny', '/home/runner/.local/share/opencode/auth.json': 'deny' });
    expect(writing.bash).toMatchObject({ '*': 'allow', 'git push *': 'deny', 'gh *': 'deny', 'curl *': 'deny' });
    expect(writing.bash).not.toHaveProperty(['git commit *']);
    expect(writing.external_directory).toMatchObject({ '*': 'deny', '/tmp/**': 'allow' });
    // The default comes first in each list: later patterns win.
    expect(Object.keys(writing.bash as object)[0]).toBe('*');
  });

  it('lets a read-only role neither edit nor commit', () => {
    const reading = permission(request(playback([]), { role: { model: 'm', maxTurns: 1, readOnly: true } }));
    expect(reading.edit).toBe('deny');
    expect(reading.bash).toMatchObject({ 'git add *': 'deny', 'git commit *': 'deny' });
  });

  it('opens a conversation as an agent whose prompt is the script', () => {
    const { argv, env } = interactiveCommand({ cwd: dir, systemPrompt: 'Interview.', initialPrompt: 'Start.', env: { HOME: '/home/me' } });
    expect(argv).toEqual(['opencode', '--agent', 'agentsatwork-conversation', '--prompt', 'Start.']);
    expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT!)).toEqual({ agent: { 'agentsatwork-conversation': { mode: 'primary', prompt: 'Interview.' } } });
    expect(env.HOME).toBe('/home/me');
  });
});

describe('the OpenCode check', () => {
  const answering = (answers: Record<string, Partial<ExecResult>>): Executor => ({
    id: 'host',
    endLeftover: async () => false,
    async run(request) {
      const said = 'argv' in request.command ? answers[request.command.argv.slice(1).join(' ')] : undefined;
      if (said === undefined) throw new Error('not found');
      return { exitCode: 0, ended: 'exited', stdout: '', stderr: '', durationMs: 1, ...said };
    },
  });

  it('passes with a stored login or a provider key, and fails with neither', async () => {
    const stored = await opencode.check({ executor: answering({ '--version': { stdout: '1.2.15\n' }, 'auth list': { stdout: '\u001b[0m┌  Credentials\n│\n●  OpenAI api\n│\n└  1 credentials\n' } }), env: {}, cwd: dir });
    expect(stored.map((line) => [line.passed, line.found])).toEqual([
      [true, 'opencode: opencode 1.2.15, reports cost, tokens, and turns'],
      [true, 'opencode: 1 stored provider login'],
    ]);
    const keyed = await opencode.check({ executor: answering({ '--version': { stdout: '1.2.15' }, 'auth list': { stdout: '└  0 credentials' } }), env: { OPENROUTER_API_KEY: 'x' }, cwd: dir });
    expect(keyed[1]).toMatchObject({ passed: true, found: 'opencode: 0 stored provider logins, and OPENROUTER_API_KEY in session_env' });
    const none = await opencode.check({ executor: answering({ '--version': { stdout: '1.2.15' }, 'auth list': { stdout: '└  0 credentials' } }), env: {}, cwd: dir });
    expect(none[1]).toMatchObject({ passed: false });
    expect((await opencode.check({ executor: answering({}), env: {}, cwd: dir }))[0]).toMatchObject({ passed: false });
  });
});
