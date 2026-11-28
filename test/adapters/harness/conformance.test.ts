import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import type { SessionRequest } from '../../../src/adapters/harness/harness.js';
import { HARNESSES } from '../../../src/adapters/harness/harnesses.js';
import type { ExecRequest, ExecResult, Executor } from '../../../src/runtime/executor/executor.js';

/**
 * The conformance suite every harness adapter passes (DESIGN.md section 6), each against output
 * in its tool's own shape: a finished session, and one that keeps taking turns. Codex's is a
 * recorded real session; Claude Code's and OpenCode's are written in the shapes their own tests
 * describe.
 */
const json = (...events: object[]) => `${events.map((event) => JSON.stringify(event)).join('\n')}\n`;
const codexSession = readFileSync(new URL('./fixtures/codex-session.jsonl', import.meta.url), 'utf8');

const FIXTURES: Record<string, { finished: string; endless: (turns: number) => string; sessionId: string; answer: string }> = {
  'claude-code': {
    sessionId: 'sess-1',
    answer: 'Done.',
    finished: json(
      { type: 'system', subtype: 'init', session_id: 'sess-1', model: 'claude-sonnet-5-5' },
      { type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', name: 'Bash', input: { command: 'npm test' } }] } },
      { type: 'result', subtype: 'success', is_error: false, session_id: 'sess-1', num_turns: 2, result: 'Done.', total_cost_usd: 0.1, modelUsage: { 'claude-sonnet-5-5': { inputTokens: 10, outputTokens: 2, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } } },
    ),
    endless: (turns) =>
      json(
        { type: 'system', subtype: 'init', session_id: 'sess-1', model: 'claude-sonnet-5-5' },
        ...Array.from({ length: turns }, (_, i) => ({ type: 'assistant', message: { id: `m${i}`, content: [{ type: 'tool_use', name: 'Bash', input: { command: 'ls' } }] } })),
      ),
  },
  codex: {
    sessionId: '01a1f0e4-5f1b-7961-a1da-914cf1ceefe6',
    answer: codexSession.split('\n').map((line) => (line ? JSON.parse(line) : {})).filter((event) => event.item?.type === 'agent_message').at(-1).item.text,
    finished: codexSession,
    endless: (turns) =>
      json({ type: 'thread.started', thread_id: 't-1' }, ...Array.from({ length: turns }, (_, i) => ({ type: 'item.started', item: { id: `item_${i}`, type: 'command_execution', command: 'ls' } }))),
  },
  opencode: {
    sessionId: 'ses_1',
    answer: 'Done.',
    finished: json(
      { type: 'step_start', sessionID: 'ses_1', part: { type: 'step-start' } },
      { type: 'text', sessionID: 'ses_1', part: { type: 'text', text: 'Done.' } },
      { type: 'step_finish', sessionID: 'ses_1', part: { type: 'step-finish', cost: 0.1, tokens: { input: 10, output: 2, reasoning: 0, cache: { read: 0, write: 0 } } } },
    ),
    endless: (turns) => json(...Array.from({ length: turns }, () => ({ type: 'step_start', sessionID: 'ses_1', part: { type: 'step-start' } }))),
  },
};

let dir: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'agentsatwork-harness-')));
});

/** Plays the output back; any second command (such as an export) fails, as an unknown command would. */
function playback(output: string, end: Partial<ExecResult> = {}): Executor & { requests: ExecRequest[] } {
  const requests: ExecRequest[] = [];
  return {
    id: 'host',
    endLeftover: async () => false,
    requests,
    async run(request, signal) {
      requests.push(request);
      if (requests.length > 1) return { exitCode: 1, ended: 'exited', stdout: '', stderr: '', durationMs: 1 };
      for (const line of output.split(/(?<=\n)/)) {
        if (signal?.aborted) return { exitCode: null, ended: 'aborted', stdout: '', stderr: '', durationMs: 1, ...end };
        request.onOutput?.(line, 'stdout');
      }
      return { exitCode: 0, ended: 'exited', stdout: output, stderr: '', durationMs: 1, ...end };
    },
  };
}

const request = (executor: Executor, changes: Partial<SessionRequest> = {}): SessionRequest => ({
  role: { model: 'some-model', maxTurns: 50, readOnly: false },
  cwd: dir,
  prompt: 'Implement the spec.',
  systemPrompt: 'You are the engineer.',
  sessionId: '11111111-1111-4111-8111-111111111111',
  transcriptPath: join(dir, 'logs', 'run.jsonl'),
  executor,
  env: { PATH: '/usr/bin:/bin', HOME: dir },
  secretPaths: [join(dir, 'secrets.env')],
  timeoutMs: 60_000,
  ...changes,
});

it('every harness adapter has a fixture here', () => {
  expect(Object.keys(HARNESSES).sort()).toEqual(Object.keys(FIXTURES).sort());
});

describe.each(Object.keys(HARNESSES))('the %s harness adapter', (id) => {
  const harness = HARNESSES[id]!;
  const fixture = FIXTURES[id]!;

  it('is known by the id it is registered under, and can resume', () => {
    expect(harness.id).toBe(id);
    // Session recovery and the retry of a malformed answer resume a session (DESIGN.md section 5).
    expect(harness.capabilities().resume).toBe(true);
  });

  it('runs a session to its answer, hands the prompt in, and keeps every line in the transcript', async () => {
    const executor = playback(fixture.finished);
    const named: string[] = [];
    const result = await harness.run(request(executor, { onSessionId: (sessionId) => named.push(sessionId) }));
    expect(result).toMatchObject({ isError: false, sessionId: fixture.sessionId, resultText: fixture.answer });
    expect(result.turns).toBeGreaterThan(0);
    expect(executor.requests[0]).toMatchObject({ cwd: dir, stdin: 'Implement the spec.', timeoutMs: 60_000 });
    expect(readFileSync(join(dir, 'logs', 'run.jsonl'), 'utf8')).toBe(fixture.finished);
    // A tool that assigns its own session id names it; one whose id the runtime chose has no need.
    expect(named).toEqual(harness.capabilities().sessionId ? [] : [fixture.sessionId]);
  });

  it('gives the same answer again from the transcript on disk, and null for a missing one', async () => {
    const path = join(dir, 'done.jsonl');
    writeFileSync(path, fixture.finished);
    expect(harness.reconstruct(path)).toMatchObject({ isError: false, sessionId: fixture.sessionId, resultText: fixture.answer });
    expect(harness.reconstruct(join(dir, 'missing.jsonl'))).toBeNull();
  });

  it('kills a session past its turn cap and says it ran out of turns', async () => {
    const result = await harness.run(request(playback(fixture.endless(10)), { role: { model: 'some-model', maxTurns: 3, readOnly: false } }));
    expect(result).toMatchObject({ isError: true, errorKind: 'max-turns' });
  });

  it('says a session that ran out of time timed out', async () => {
    const result = await harness.run(request(playback(fixture.endless(1), { ended: 'timeout', exitCode: null })));
    expect(result).toMatchObject({ isError: true, errorKind: 'timeout' });
  });

  it('reports what it can say about spend, as its capabilities promise', async () => {
    const result = await harness.run(request(playback(fixture.finished)));
    const { reportsCostUsd, reportsTokens } = harness.capabilities();
    expect(result.costUsd !== undefined).toBe(reportsCostUsd);
    expect(result.usage !== undefined).toBe(reportsTokens);
  });
});
