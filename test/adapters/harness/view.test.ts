import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { claudeCodeView } from '../../../src/adapters/harness/claude-code/view.js';
import { codexView } from '../../../src/adapters/harness/codex/view.js';
import { openCodeView } from '../../../src/adapters/harness/opencode/view.js';

const lines = (...events: object[]) => `${events.map((event) => JSON.stringify(event)).join('\n')}\n`;
const usage = (read: number) => ({ input_tokens: 2, cache_read_input_tokens: read, cache_creation_input_tokens: 10, output_tokens: 5 });

describe('a Claude Code transcript on the dashboard', () => {
  // As real transcripts hold it (checked 2026-11-21): one model message comes as one line per
  // part, each with the same id and the same usage.
  const transcript = lines(
    { type: 'system', subtype: 'init', cwd: '/work/job', model: 'claude-opus-5-5' },
    { type: 'assistant', message: { id: 'msg_1', content: [{ type: 'text', text: 'Reading the code first.' }], usage: usage(1000) } },
    { type: 'assistant', message: { id: 'msg_1', content: [{ type: 'tool_use', id: 'tu_1', name: 'Read', input: { file_path: '/work/job/src/health.ts' } }], usage: usage(1000) } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'export {};' }] } },
    { type: 'assistant', message: { id: 'msg_2', content: [{ type: 'tool_use', id: 'tu_2', name: 'Bash', input: { command: 'npm test' } }], usage: usage(2000) } },
    { type: 'assistant', message: { id: 'msg_9', content: [{ type: 'tool_use', id: 'tu_9', name: 'Grep', input: { pattern: 'x' } }], usage: usage(50) }, parent_tool_use_id: 'tu_8' },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu_2', is_error: true, content: [{ type: 'text', text: '1 failed' }] }] } },
    { type: 'assistant', message: { id: 'msg_3', content: [{ type: 'tool_use', id: 'tu_3', name: 'Edit', input: { file_path: '/work/job/src/health.ts', old_string: 'a', new_string: 'b' } }], usage: usage(3000) } },
    { type: 'result', subtype: 'success', is_error: false, result: 'Done.', modelUsage: { 'claude-opus-5-5': { contextWindow: 1000000 } } },
  );

  it('shows one line per step, the messages in full, and the whole input and output behind each tool call', () => {
    const view = claudeCodeView(transcript, null);
    expect(view.steps.map(({ kind, title, failed }) => ({ kind, title, failed }))).toEqual([
      { kind: 'message', title: 'Reading the code first.', failed: false },
      { kind: 'tool', title: 'Read src/health.ts', failed: false },
      { kind: 'tool', title: 'Ran npm test', failed: true },
      { kind: 'tool', title: 'Edited src/health.ts', failed: false },
    ]);
    expect(view.steps[1]!.detail).toBe('Input:\n{\n  "file_path": "/work/job/src/health.ts"\n}\n\nOutput:\nexport {};');
    expect(view.steps[2]!.detail).toBe('Input:\nnpm test\n\nOutput:\n1 failed');
  });

  it('counts the context once per model message, leaves a sub-agent out, and takes the limit from the result', () => {
    expect(claudeCodeView(transcript, null).context).toEqual({ calls: [1012, 2012, 3012], limit: 1000000 });
    // A session killed before its result has no limit to show.
    expect(claudeCodeView(transcript.split('\n').slice(0, 5).join('\n'), null).context).toEqual({ calls: [1012, 2012], limit: null });
  });
});

describe('a Codex transcript on the dashboard', () => {
  it('shows the commands and messages of a real session, and no context, which Codex does not report per call', () => {
    const transcript = readFileSync(fileURLToPath(new URL('fixtures/codex-session.jsonl', import.meta.url)), 'utf8');
    const view = codexView(transcript, null);
    expect(view.context).toBeNull();
    expect(view.steps.map((step) => step.kind)).toEqual(['message', 'tool', 'message']);
    expect(view.steps[0]!.title).toMatch(/^The environment blocks access to the requested file\./);
    expect(view.steps[1]).toMatchObject({ title: "Ran printf 'hi\\n' > hello.txt && git add hello.txt && git -c user.name=p -c user.email=p@example.invalid commit -m hello", failed: false });
    expect(view.steps[1]!.detail).toContain('Output:\n[job 9168a7e] hello');
  });
});

describe('an OpenCode transcript on the dashboard', () => {
  it('shows text and tool calls, a failed call as failed, and the context of each model call', () => {
    const transcript = lines(
      { type: 'step_start', part: {} },
      { type: 'text', part: { text: 'Looking.' } },
      { type: 'tool_use', part: { tool: 'bash', state: { status: 'completed', input: { command: 'ls' }, output: 'a.ts' } } },
      { type: 'tool_use', part: { tool: 'edit', state: { status: 'error', input: { filePath: '/w/a.ts' }, error: 'no match' } } },
      { type: 'step_finish', part: { tokens: { input: 100, output: 5, reasoning: 0, cache: { read: 900, write: 20 } } } },
    );
    const view = openCodeView(transcript, '/w');
    expect(view.steps.map(({ kind, title, failed }) => ({ kind, title, failed }))).toEqual([
      { kind: 'message', title: 'Looking.', failed: false },
      { kind: 'tool', title: 'Ran ls', failed: false },
      { kind: 'tool', title: 'Edited a.ts', failed: true },
    ]);
    expect(view.steps[2]!.detail).toContain('Output:\nno match');
    expect(view.context).toEqual({ calls: [1020], limit: null });
  });
});
