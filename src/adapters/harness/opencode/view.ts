import { isObject, jsonLines, resultText, toolDetail, toolTitle, type TranscriptStep, type TranscriptView } from '../view.js';

/**
 * An OpenCode transcript as the dashboard shows it, from the event shape read in OpenCode 1.2.15's
 * own source (no real session was recorded, see DESIGN.md assumption 90): `text` parts, `tool_use`
 * parts with the call's state, `error` events, and a `step_finish` after each model call carrying
 * its tokens, from which the context of each call is taken: its input, cache reads, and cache
 * writes. OpenCode does not say the model's limit.
 */
export function openCodeView(transcript: string, cwd: string | null): TranscriptView {
  const steps: TranscriptStep[] = [];
  const calls: number[] = [];
  for (const event of jsonLines(transcript)) {
    const part = isObject(event.part) ? event.part : undefined;
    switch (event.type) {
      case 'text':
        if (typeof part?.text === 'string' && part.text.trim() !== '') steps.push({ kind: 'message', title: part.text.trim(), detail: '', failed: false });
        break;
      case 'tool_use': {
        if (!part || typeof part.tool !== 'string') break;
        const state = isObject(part.state) ? part.state : {};
        const input = isObject(state.input) ? state.input : {};
        const failed = state.status === 'error';
        const output = failed ? resultText(state.error) : resultText(state.output);
        steps.push({ kind: 'tool', title: toolTitle(part.tool, input, cwd), detail: toolDetail(input, output), failed });
        break;
      }
      case 'step_finish': {
        const tokens = isObject(part?.tokens) ? part.tokens : undefined;
        const cache = isObject(tokens?.cache) ? tokens.cache : undefined;
        const count = (from: Record<string, unknown> | undefined, key: string) => (typeof from?.[key] === 'number' ? (from[key] as number) : 0);
        if (tokens) calls.push(count(tokens, 'input') + count(cache, 'read') + count(cache, 'write'));
        break;
      }
      case 'error': {
        const error = isObject(event.error) ? event.error : undefined;
        const data = isObject(error?.data) ? error.data : undefined;
        const said = typeof data?.message === 'string' ? data.message : typeof error?.name === 'string' ? error.name : 'opencode reported an error';
        steps.push({ kind: 'error', title: said, detail: '', failed: true });
        break;
      }
    }
  }
  return { steps, context: { calls, limit: null } };
}
