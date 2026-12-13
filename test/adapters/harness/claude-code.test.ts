import { chmodSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { claudeCode, commandLine, permissions } from '../../../src/adapters/harness/claude-code/claude-code.js';
import { detectRateLimit, resetTimeOfDay } from '../../../src/adapters/harness/claude-code/rate-limit.js';
import type { SessionRequest } from '../../../src/adapters/harness/harness.js';
import type { ExecRequest, ExecResult, Executor } from '../../../src/runtime/executor/executor.js';
import { hostExecutor } from '../../../src/runtime/executor/host.js';

/**
 * Session output in Claude Code's stream-json shape. Written by hand, in the shape a real session
 * of Claude Code 2.1.288 printed on 2026-10-04: one `assistant` event per content block, several of
 * them sharing a message id when the model made several tool calls at once, with `user` events for
 * the tool results and a `rate_limit_event` in between.
 */
const INIT = { type: 'system', subtype: 'init', session_id: 'sess-1', model: 'claude-sonnet-5-5' };
const turn = (id: string, content: unknown[], extra: object = {}) => ({ type: 'assistant', message: { id, model: 'claude-sonnet-5-5', content }, ...extra });
const EDIT = turn('msg-1', [{ type: 'tool_use', name: 'Edit', input: { file_path: '/work/src/app.ts' } }]);
const BASH = turn('msg-2', [{ type: 'tool_use', name: 'Bash', input: { command: 'npm test\n  -- --run' } }]);
/** A second tool call of the same model message as BASH. It is a turn of its own. */
const READ = turn('msg-2', [{ type: 'tool_use', name: 'Read', input: { file_path: '/work/README.md' } }]);
const TEXT = turn('msg-2', [{ type: 'text', text: 'Running the tests.' }]);
const TOOL_RESULT = { type: 'user', message: { content: [{ type: 'tool_result', content: 'ok' }] } };
const SUB_AGENT = turn('msg-9', [{ type: 'tool_use', name: 'Grep', input: { pattern: 'x' } }], { parent_tool_use_id: 'toolu_1' });
const WINDOW = { type: 'rate_limit_event', rate_limit_info: { status: 'allowed', resetsAt: 1791118800, rateLimitType: 'five_hour' } };
const SUCCESS = {
  type: 'result',
  subtype: 'success',
  is_error: false,
  session_id: 'sess-1',
  num_turns: 2,
  result: 'Implemented the endpoint.',
  total_cost_usd: 0.42,
  // This run alone, as a run that resumed a session reports it. Not what the adapter reads.
  usage: { input_tokens: 200, output_tokens: 100, cache_read_input_tokens: 4000, cache_creation_input_tokens: 100 },
  // The session so far, per model: a sub-agent may run on another model.
  modelUsage: {
    'claude-sonnet-5-5': { inputTokens: 1000, outputTokens: 250, cacheReadInputTokens: 8000, cacheCreationInputTokens: 500, costUSD: 0.4 },
    'claude-haiku-4-5': { inputTokens: 200, outputTokens: 50, cacheReadInputTokens: 1000, cacheCreationInputTokens: 0, costUSD: 0.02 },
  },
};

const lines = (...events: object[]) => `${events.map((event) => JSON.stringify(event)).join('\n')}\n`;

let dir: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'agentsatwork-claude-')));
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
    role: { model: 'claude-sonnet-5-5', maxTurns: 200, readOnly: false },
    cwd: dir,
    prompt: 'Implement the spec.',
    systemPrompt: 'You are the engineer.',
    sessionId: '11111111-1111-4111-8111-111111111111',
    transcriptPath: join(dir, 'logs', 'implement.jsonl'),
    executor,
    env: { PATH: '/usr/bin:/bin' },
    secretPaths: ['/etc/agentsatwork/env'],
    timeoutMs: 60_000,
    ...changes,
  };
}

describe('a Claude Code session', () => {
  it('returns what the result envelope says, and writes every line to the transcript', async () => {
    const output = lines(INIT, EDIT, TOOL_RESULT, SUB_AGENT, WINDOW, TEXT, BASH, TOOL_RESULT, SUCCESS);
    // Split in the middle of a line, as a pipe does.
    const executor = playback([output.slice(0, 70), output.slice(70)]);
    const result = await claudeCode.run(request(executor));

    expect(result).toEqual({
      sessionId: 'sess-1',
      isError: false,
      turns: 2,
      model: 'claude-sonnet-5-5',
      resultText: 'Implemented the endpoint.',
      costUsd: 0.42,
      usage: { input: 1200, output: 300, cacheRead: 9000, cacheWrite: 500 },
    });
    expect(readFileSync(join(dir, 'logs', 'implement.jsonl'), 'utf8')).toBe(output);
  });

  it('keeps the transcript with what looks like a credential hidden, every line still JSON, and books the same result', async () => {
    const leak = { type: 'user', message: { content: [{ type: 'tool_result', content: 'GITHUB_TOKEN=ghp_0123456789abcdefghij\nAuthorization: Bearer abc.def-123' }] } };
    const result = await claudeCode.run(request(playback([lines(INIT, leak, SUCCESS)])));
    const kept = readFileSync(join(dir, 'logs', 'implement.jsonl'), 'utf8').trim().split('\n');
    expect(kept[1]).toBe(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: 'GITHUB_TOKEN=[redacted]\nAuthorization: Bearer [redacted]' }] } }));
    expect(kept[0]).toBe(JSON.stringify(INIT));
    expect(claudeCode.reconstruct(join(dir, 'logs', 'implement.jsonl'))).toEqual(result);
  });

  it('passes on what names its process, so a later start can end what a crash left running', async () => {
    const executor = playback([lines(INIT, SUCCESS)]);
    const named: unknown[] = [];
    const running = executor.run.bind(executor);
    executor.run = async (request, signal) => {
      request.onStarted?.({ pid: 4242, startedAt: 'Sun Oct  4 15:59:32 2026' });
      return running(request, signal);
    };
    await claudeCode.run(request(executor, { onProcess: (process) => named.push(process) }));
    expect(named).toEqual([{ pid: 4242, startedAt: 'Sun Oct  4 15:59:32 2026' }]);
  });

  it('hands the prompt in on standard input and the environment through unchanged', async () => {
    const executor = playback([lines(INIT, SUCCESS)]);
    await claudeCode.run(request(executor));
    expect(executor.requests[0]).toMatchObject({ cwd: dir, stdin: 'Implement the spec.', env: { PATH: '/usr/bin:/bin' }, timeoutMs: 60_000 });
  });

  it('reports each edit, write, and command as a one-line note, never transcript text', async () => {
    const notes: string[] = [];
    await claudeCode.run(request(playback([lines(INIT, EDIT, SUB_AGENT, BASH, SUCCESS)]), { onProgress: (note) => notes.push(note) }));
    expect(notes).toEqual(['Edit: /work/src/app.ts', 'Bash: npm test -- --run']);
  });

  it('kills a session that goes past the turn cap, counting its own tool calls as Claude Code does', async () => {
    // One tool call is one turn, also when a model message makes two; text and a sub-agent's calls are none.
    const output = [lines(INIT, EDIT), lines(SUB_AGENT), lines(TEXT, BASH), lines(READ), lines(SUCCESS)];
    const result = await claudeCode.run(request(playback(output), { role: { model: 'm', maxTurns: 2, readOnly: false } }));
    expect(result).toMatchObject({ isError: true, errorKind: 'max-turns', turns: 3, sessionId: 'sess-1' });

    const within = await claudeCode.run(request(playback([lines(INIT, EDIT, SUB_AGENT, TEXT, BASH, SUCCESS)]), { role: { model: 'm', maxTurns: 2, readOnly: false } }));
    expect(within.isError).toBe(false);
  });

  it("takes the tool's own word when it stops at its turn limit", async () => {
    const stopped = { ...SUCCESS, subtype: 'error_max_turns', is_error: true, result: '' };
    expect(await claudeCode.run(request(playback([lines(INIT, stopped)])))).toMatchObject({ isError: true, errorKind: 'max-turns' });
  });

  it('says timeout when the time ran out, with the session id it chose', async () => {
    const executor = playback([lines(EDIT)], { exitCode: null, ended: 'timeout' });
    const result = await claudeCode.run(request(executor));
    expect(result).toMatchObject({ isError: true, errorKind: 'timeout', sessionId: '11111111-1111-4111-8111-111111111111', turns: 1 });
  });

  it('says rate limit, and when it lifts, from the failed result or from stderr', async () => {
    const limited = { ...SUCCESS, is_error: true, subtype: 'error_during_execution', result: 'Claude AI usage limit reached|1735689600' };
    expect(await claudeCode.run(request(playback([lines(INIT, limited)])))).toMatchObject({
      errorKind: 'rate-limit',
      rateLimitResetAt: '2025-01-01T00:00:00.000Z',
    });
    const died = playback([], { exitCode: 1, stderr: 'API error: rate_limit_error' });
    const unknown = await claudeCode.run(request(died));
    expect(unknown).toMatchObject({ isError: true, errorKind: 'rate-limit', resultText: 'API error: rate_limit_error' });
    expect(unknown.rateLimitResetAt).toBeUndefined();
  });

  it('takes the end of the rate limit window from the stream when the failure itself names no time', async () => {
    const limited = { ...SUCCESS, is_error: true, result: 'You have hit your usage limit.' };
    expect(await claudeCode.run(request(playback([lines(INIT, WINDOW, limited)])))).toMatchObject({
      errorKind: 'rate-limit',
      rateLimitResetAt: '2026-10-04T13:00:00.000Z',
    });
    // The window end is only used for a rate limit: any other failure is left as it is.
    const broken = { ...SUCCESS, is_error: true, result: 'Not logged in · Please run /login' };
    const other = await claudeCode.run(request(playback([lines(INIT, WINDOW, broken)])));
    expect(other).toMatchObject({ isError: true, errorKind: 'other' });
    expect(other.rateLimitResetAt).toBeUndefined();
  });

  it('waits for the window to end when the account has hit its 5-hour limit', async () => {
    const limited = { ...SUCCESS, is_error: true, result: "You've hit your 5-hour limit \u00b7 resets 6:40pm (UTC)" };
    expect(await claudeCode.run(request(playback([lines(INIT, WINDOW, limited)])))).toMatchObject({
      errorKind: 'rate-limit',
      rateLimitResetAt: '2026-10-04T13:00:00.000Z',
    });
    // Without a window in the stream, the time of day in the text is what there is.
    const untold = await claudeCode.run(request(playback([lines(INIT, limited)])));
    expect(untold.errorKind).toBe('rate-limit');
    expect(untold.rateLimitResetAt).toMatch(/T18:40:00\.000Z$/);
    expect(Date.parse(untold.rateLimitResetAt!)).toBeGreaterThan(Date.now());
  });

  it('reports a session that died without a result as an error, with what it wrote to stderr', async () => {
    const died = playback([lines(INIT)], { exitCode: 1, stderr: 'Error: not logged in\n' });
    expect(await claudeCode.run(request(died))).toEqual({
      sessionId: 'sess-1',
      isError: true,
      errorKind: 'other',
      turns: 0,
      resultText: 'Error: not logged in',
    });
  });

  it('skips lines it does not understand', async () => {
    const output = `${lines(INIT)}not json\n${lines({ type: 'something_new', data: 1 })}[1,2]\n${lines(SUCCESS)}`;
    expect(await claudeCode.run(request(playback([output])))).toMatchObject({ isError: false, turns: 2 });
  });

  it('runs the real command through the executor: arguments, standard input, transcript', async () => {
    // A stand-in for the claude program: it records how it was called, then prints a session.
    const fake = join(dir, 'claude');
    writeFileSync(join(dir, 'session.jsonl'), lines(INIT, SUCCESS));
    writeFileSync(fake, `#!/bin/sh\nprintf '%s\\n' "$@" > "${dir}/args"\ncat > "${dir}/stdin"\ncat "${dir}/session.jsonl"\n`);
    chmodSync(fake, 0o755);

    const result = await claudeCode.run(request(hostExecutor, { env: { PATH: `${dir}:/usr/bin:/bin` } }));
    expect(result).toMatchObject({ isError: false, sessionId: 'sess-1', costUsd: 0.42 });
    expect(readFileSync(join(dir, 'stdin'), 'utf8')).toBe('Implement the spec.');
    expect(readFileSync(join(dir, 'args'), 'utf8')).toContain('--session-id\n11111111-1111-4111-8111-111111111111\n');
    expect(readFileSync(join(dir, 'logs', 'implement.jsonl'), 'utf8')).toBe(lines(INIT, SUCCESS));
  });
});

describe('the command line', () => {
  it('asks for a headless stream, the model, the role prompt, and nobody to answer prompts', () => {
    const args = commandLine(request(playback([])));
    expect(args.slice(0, 9)).toEqual([
      'claude',
      '-p',
      '--verbose',
      '--output-format',
      'stream-json',
      '--model',
      'claude-sonnet-5-5',
      '--append-system-prompt',
      'You are the engineer.',
    ]);
    expect(args).toContain('--strict-mcp-config');
    expect(args.slice(args.indexOf('--setting-sources'), args.indexOf('--setting-sources') + 2)).toEqual(['--setting-sources', 'project']);
    expect(args.slice(args.indexOf('--permission-prompts'), args.indexOf('--permission-prompts') + 2)).toEqual(['--permission-prompts', 'none']);
    expect(args).not.toContain('Implement the spec.');
  });

  it("asks for the role's effort as written, and for none when the role sets none", () => {
    const args = commandLine(request(playback([]), { role: { model: 'claude-sonnet-5-5', effort: 'low', maxTurns: 200, readOnly: false } }));
    expect(args.slice(args.indexOf('--effort'), args.indexOf('--effort') + 2)).toEqual(['--effort', 'low']);
    expect(commandLine(request(playback([])))).not.toContain('--effort');
  });

  it('chooses the session id for a new session, and resumes by id instead when asked', () => {
    expect(commandLine(request(playback([]))).slice(-2)).toEqual(['--session-id', '11111111-1111-4111-8111-111111111111']);
    expect(commandLine(request(playback([]), { resumeSessionId: 'sess-1' })).slice(-2)).toEqual(['--resume', 'sess-1']);
  });

  it('carries the permissions as settings on the command line, so nothing is written into the worktree', () => {
    const args = commandLine(request(playback([])));
    const settings = JSON.parse(args[args.indexOf('--settings') + 1]!) as { permissions: unknown };
    expect(settings.permissions).toEqual(permissions({ readOnly: false }, ['/etc/agentsatwork/env'], realpathSync(dir)));
  });
});

describe('permissions', () => {
  it('lets a writing role edit inside its worktree only, and denies every role the push, the code host, the network, and secrets', () => {
    const { allow, deny } = permissions({ readOnly: false }, ['/etc/agentsatwork/env'], '/work/worktrees/abc');
    expect(allow).toEqual(['Bash', 'Edit(//work/worktrees/abc/**)']);
    for (const rule of ['Bash(git push:*)', 'Bash(gh:*)', 'Bash(curl:*)', 'WebFetch', 'RemoteTrigger', 'CronCreate', 'SendMessage', 'Read(//home/**/.ssh/**)', 'Read(//etc/agentsatwork/env)']) {
      expect(deny).toContain(rule);
    }
    expect(deny).not.toContain('Edit');
  });

  it('lets only the session asked for the web onto it, and nothing else with it', () => {
    const { allow, deny } = permissions({ readOnly: true }, [], '/work/worktrees/abc', true);
    expect(allow).toEqual(['Bash', 'WebFetch', 'WebSearch']);
    expect(deny).not.toContain('WebFetch');
    expect(deny).not.toContain('WebSearch');
    for (const rule of ['Edit', 'Bash(curl:*)', 'Bash(gh:*)', 'Bash(git push:*)']) expect(deny).toContain(rule);
    const args = commandLine({ ...request(playback([])), web: true });
    expect(JSON.parse(args[args.indexOf('--settings') + 1]!).permissions.allow).toContain('WebSearch');
  });

  it('denies a read-only role every way of changing a file or recording a change', () => {
    const { allow, deny } = permissions({ readOnly: true }, [], '/work/worktrees/abc');
    expect(allow).toEqual(['Bash']);
    for (const rule of ['Edit', 'Write', 'NotebookEdit', 'Bash(git add:*)', 'Bash(git commit:*)', 'Bash(git push:*)']) {
      expect(deny).toContain(rule);
    }
  });
});

describe('rebuilding a result from a transcript on disk', () => {
  it('gives what the live session would have', () => {
    const path = join(dir, 'done.jsonl');
    writeFileSync(path, lines(INIT, EDIT, BASH, SUCCESS));
    expect(claudeCode.reconstruct(path)).toMatchObject({ sessionId: 'sess-1', isError: false, turns: 2, costUsd: 0.42 });
  });

  it('gives nothing for a transcript with no result, or no file', () => {
    const path = join(dir, 'killed.jsonl');
    writeFileSync(path, lines(INIT, EDIT));
    expect(claudeCode.reconstruct(path)).toBeNull();
    expect(claudeCode.reconstruct(join(dir, 'missing.jsonl'))).toBeNull();
  });
});

describe('checking that a session could start', () => {
  /** A stand-in for the claude program: `--version`, then `auth status`. */
  function claude(version: Partial<ExecResult> | Error, status: Partial<ExecResult> = {}): Executor & { requests: ExecRequest[] } {
    const requests: ExecRequest[] = [];
    return {
      id: 'host',
      endLeftover: async () => false,
      requests,
      async run(request) {
        requests.push(request);
        const reply = requests.length === 1 ? version : status;
        if (reply instanceof Error) throw reply;
        return { exitCode: 0, ended: 'exited', stdout: '', stderr: '', durationMs: 1, ...reply };
      },
    };
  }
  const context = (executor: Executor) => ({ executor, env: { PATH: '/usr/bin', HOME: '/home/op' }, cwd: dir });

  it('passes when the program is there and logged in, asking it in the environment a session gets', async () => {
    const executor = claude({ stdout: '2.1.289 (Claude Code)\n' }, { stdout: '{"loggedIn": true, "authMethod": "claude.ai", "email": "op@example.com"}' });
    const lines = await claudeCode.check(context(executor));

    expect(lines).toEqual([
      { area: 'Harness', passed: true, found: 'claude-code: claude 2.1.289 (Claude Code), reports cost, tokens, and turns' },
      { area: 'Harness', passed: true, found: 'claude-code: logged in (claude.ai)' },
    ]);
    expect(executor.requests.map((request) => request.command)).toEqual([{ argv: ['claude', '--version'] }, { argv: ['claude', 'auth', 'status', '--json'] }]);
    expect(executor.requests.every((request) => request.env.HOME === '/home/op' && Object.keys(request.env).length === 2)).toBe(true);
    // Who is logged in is nobody's business here.
    expect(JSON.stringify(lines)).not.toContain('op@example.com');
  });

  it('fails with the remedy when the program is not logged in, or says nothing readable', async () => {
    for (const status of [{ exitCode: 1, stdout: '{"loggedIn": false}' }, { exitCode: 1, stdout: 'Not logged in' }]) {
      const lines = await claudeCode.check(context(claude({ stdout: '2.1.289 (Claude Code)\n' }, status)));
      expect(lines[1]).toMatchObject({ passed: false, found: 'claude-code: not logged in, as seen from the environment a session gets' });
      expect(lines[1]!.remedy).toContain('claude setup-token');
    }
  });

  it('fails without asking further when the program is not there', async () => {
    const executor = claude(new Error('cannot start claude'));
    const lines = await claudeCode.check(context(executor));
    expect(lines).toMatchObject([{ passed: false, found: 'claude-code: the claude program is not on the PATH that session_env passes on' }]);
    expect(executor.requests).toHaveLength(1);
  });
});

describe('detecting a rate limit', () => {
  it('reads the reset time as a timestamp or as an epoch, and manages without one', () => {
    expect(detectRateLimit('Rate limit exceeded, resets at 2026-10-03T18:00:00Z')).toEqual({ resetAt: '2026-10-03T18:00:00.000Z' });
    expect(detectRateLimit('usage limit reached|1735689600000')).toEqual({ resetAt: '2025-01-01T00:00:00.000Z' });
    expect(detectRateLimit('You have hit your usage limit.')).toEqual({});
    expect(detectRateLimit('TypeError: x is not a function')).toBeNull();
  });

  it('knows the wordings for the limit of each window, and not a limit of something else', () => {
    for (const text of ["You've hit your 5-hour limit", 'You\u2019ve hit your weekly limit', "You've hit your limit"]) {
      expect(detectRateLimit(text), text).toEqual({});
    }
    expect(detectRateLimit('The file is over the size limit')).toBeNull();
  });

  it('takes the next time of day after now, and leaves any other wording alone', () => {
    const now = new Date('2026-10-03T17:42:00Z');
    expect(resetTimeOfDay('resets 6:40pm (UTC)', now)).toBe('2026-10-03T18:40:00.000Z');
    expect(resetTimeOfDay('resets 12am (UTC)', now)).toBe('2026-10-04T00:00:00.000Z');
    expect(resetTimeOfDay('resets 3am (UTC)', now)).toBe('2026-10-04T03:00:00.000Z');
    // Another zone, or a day named before the time, would be read wrong as a time of day in UTC.
    expect(resetTimeOfDay('resets 3am (Europe/Copenhagen)', now)).toBeUndefined();
    expect(resetTimeOfDay('resets Oct 7 at 6pm (UTC)', now)).toBeUndefined();
  });
});
