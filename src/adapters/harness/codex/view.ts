import { isObject, jsonLines, oneLine, shownPath, toolDetail, type TranscriptStep, type TranscriptView } from '../view.js';
import { unwrapShell } from './stream.js';

/**
 * A Codex transcript as the dashboard shows it, from the `item.completed` events a real session
 * printed (Codex CLI 0.160, 2026-11-18): each agent message, command, and file change. Codex
 * reports tokens once per run, for the whole thread, which is not the context any one call read,
 * so the context is null: the page says Codex does not report it.
 */
export function codexView(transcript: string, cwd: string | null): TranscriptView {
  const steps: TranscriptStep[] = [];
  for (const event of jsonLines(transcript)) {
    if (event.type === 'turn.failed') {
      const error = isObject(event.error) && typeof event.error.message === 'string' ? event.error.message : 'the turn failed';
      steps.push({ kind: 'error', title: error, detail: '', failed: true });
      continue;
    }
    if (event.type !== 'item.completed' || !isObject(event.item)) continue;
    const item = event.item;
    const output = typeof item.aggregated_output === 'string' ? item.aggregated_output : '';
    switch (item.type) {
      case 'agent_message':
        if (typeof item.text === 'string' && item.text.trim() !== '') steps.push({ kind: 'message', title: item.text.trim(), detail: '', failed: false });
        break;
      case 'command_execution': {
        const command = typeof item.command === 'string' ? unwrapShell(item.command) : '';
        const failed = (typeof item.exit_code === 'number' && item.exit_code !== 0) || item.status === 'failed';
        steps.push({ kind: 'tool', title: `Ran ${oneLine(command)}`, detail: toolDetail({ command }, output), failed });
        break;
      }
      case 'file_change': {
        const changes = Array.isArray(item.changes) ? item.changes.filter(isObject) : [];
        const paths = changes.map((change) => (typeof change.path === 'string' ? shownPath(change.path, cwd) : '')).filter((path) => path !== '');
        const listed = changes.map((change) => `${String(change.kind ?? 'change')} ${typeof change.path === 'string' ? shownPath(change.path, cwd) : ''}`).join('\n');
        steps.push({ kind: 'tool', title: `Edited ${paths.join(', ')}`, detail: `Changes:\n${listed}`, failed: item.status === 'failed' });
        break;
      }
      case 'mcp_tool_call':
        steps.push({ kind: 'tool', title: `Called ${String(item.server ?? '')} ${String(item.tool ?? '')}`.trim(), detail: toolDetail(item.arguments ?? {}, JSON.stringify(item.result ?? '')), failed: item.status === 'failed' });
        break;
      case 'web_search':
        steps.push({ kind: 'tool', title: `Searched the web for ${oneLine(String(item.query ?? ''))}`, detail: '', failed: false });
        break;
      case 'error':
        if (typeof item.message === 'string') steps.push({ kind: 'error', title: item.message, detail: '', failed: true });
        break;
    }
  }
  return { steps, context: null };
}
