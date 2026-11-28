import { isObject, jsonLines, resultText, toolDetail, toolTitle, type TranscriptStep, type TranscriptView } from '../view.js';

/**
 * A Claude Code transcript as the dashboard shows it. Its lines, as real transcripts hold them
 * (checked 2026-11-21): `assistant` messages with text and `tool_use` parts, `user` messages with
 * the `tool_result` of each call, and a `result` at the end of each run. One model message comes as
 * several lines, one per part, each with the same id and the same usage, so the context is counted
 * once per message id: the input, the cache reads, and the cache writes of that call. The model's
 * limit is the `contextWindow` the last result reports. A sub-agent's own steps are left out.
 */
export function claudeCodeView(transcript: string, cwd: string | null): TranscriptView {
  const steps: TranscriptStep[] = [];
  const calls = new Map<string, number>();
  const pending = new Map<string, TranscriptStep & { input: unknown }>();
  let limit: number | null = null;
  let base = cwd;

  for (const event of jsonLines(transcript)) {
    if (event.parent_tool_use_id !== undefined && event.parent_tool_use_id !== null) continue;
    if (event.type === 'system' && event.subtype === 'init' && typeof event.cwd === 'string') base = cwd ?? event.cwd;
    const message = isObject(event.message) ? event.message : undefined;
    const content = Array.isArray(message?.content) ? message.content.filter(isObject) : [];

    if (event.type === 'assistant' && message) {
      const usage = isObject(message.usage) ? message.usage : undefined;
      if (typeof message.id === 'string' && usage) {
        const read = ['input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'].reduce((sum, key) => sum + (typeof usage[key] === 'number' ? usage[key] : 0), 0);
        calls.set(message.id, read);
      }
      for (const part of content) {
        if (part.type === 'text' && typeof part.text === 'string' && part.text.trim() !== '') {
          steps.push({ kind: 'message', title: part.text.trim(), detail: '', failed: false });
        } else if (part.type === 'tool_use' && typeof part.name === 'string') {
          const input = isObject(part.input) ? part.input : {};
          const step = { kind: 'tool' as const, title: toolTitle(part.name, input, base), detail: toolDetail(input, ''), failed: false, input };
          steps.push(step);
          if (typeof part.id === 'string') pending.set(part.id, step);
        }
      }
    } else if (event.type === 'user') {
      for (const part of content) {
        if (part.type !== 'tool_result' || typeof part.tool_use_id !== 'string') continue;
        const step = pending.get(part.tool_use_id);
        if (!step) continue;
        step.detail = toolDetail(step.input, resultText(part.content));
        step.failed = part.is_error === true;
      }
    } else if (event.type === 'result') {
      const windows = isObject(event.modelUsage) ? Object.values(event.modelUsage).filter(isObject).map((model) => model.contextWindow) : [];
      const known = windows.filter((window): window is number => typeof window === 'number' && window > 0);
      if (known.length > 0) limit = Math.max(...known);
      if (event.is_error === true && typeof event.result === 'string') steps.push({ kind: 'error', title: event.result, detail: '', failed: true });
    }
  }
  return { steps: steps.map(({ kind, title, detail, failed }) => ({ kind, title, detail, failed })), context: { calls: [...calls.values()], limit } };
}
