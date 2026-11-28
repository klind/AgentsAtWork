import type { SessionResult } from '../harness.js';
import { redact } from '../redact.js';

const MAX_SUMMARY_LENGTH = 160;

type Json = Record<string, unknown>;

/** Tool calls worth a progress line, and the input that says what each did. */
const SUMMARIZED: Record<string, { tool: string; key: string }> = {
  bash: { tool: 'Bash', key: 'command' },
  edit: { tool: 'Edit', key: 'filePath' },
  write: { tool: 'Write', key: 'filePath' },
};

export interface Usage {
  costUsd: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

// OpenCode puts a failed request's headers in its error text, so every line the adapter keeps or
// passes on goes through the shared credential hiding first.
export { redact } from '../redact.js';

/**
 * Reads an `opencode run --format json` session one line at a time. What the run command of
 * OpenCode 1.2.15 prints, read from its own source: every line is `{type, timestamp, sessionID,
 * ...}`, with `step_start` and `step_finish` around each model call (the finish carries that call's
 * cost and tokens), `tool_use` when a tool call has ended, `text` when a text part has ended, and
 * `error` for a session error. The run ends when the session goes idle. Unknown event types and
 * malformed lines are skipped, so a CLI update that adds an event cannot break a job.
 */
export class OpenCodeStreamParser {
  private id: string | undefined;
  private steps = 0;
  private finished = 0;
  private lastText = '';
  private readonly errors: string[] = [];
  private readonly spent: Usage = { costUsd: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

  get sessionId(): string | undefined {
    return this.id;
  }

  /** Turns so far: one per model call, counted when it starts. */
  get turns(): number {
    return this.steps;
  }

  /** What this run's model calls cost, summed. */
  get usage(): Usage {
    return { ...this.spent };
  }

  /** Take one line. Returns a one-line note for a shell command or a file edit, otherwise null. */
  line(raw: string): string | null {
    if (raw.trim() === '') return null;
    let event: unknown;
    try {
      event = JSON.parse(raw);
    } catch {
      return null;
    }
    if (!isObject(event)) return null;
    this.id ??= text(event, 'sessionID');
    const part = isObject(event.part) ? event.part : undefined;

    switch (event.type) {
      case 'step_start':
        this.steps += 1;
        return null;
      case 'step_finish':
        this.finished += 1;
        if (part) this.add(part);
        return null;
      case 'text':
        this.lastText = text(part, 'text') ?? this.lastText;
        return null;
      case 'error':
        this.errors.push(errorText(event.error));
        return null;
      case 'tool_use':
        return part ? toolNote(part) : null;
      default:
        return null;
    }
  }

  private add(part: Json): void {
    this.spent.costUsd += number(part, 'cost') ?? 0;
    const tokens = isObject(part.tokens) ? part.tokens : undefined;
    // Reasoning is billed as output.
    this.spent.input += number(tokens, 'input') ?? 0;
    this.spent.output += (number(tokens, 'output') ?? 0) + (number(tokens, 'reasoning') ?? 0);
    const cache = isObject(tokens?.cache) ? tokens.cache : undefined;
    this.spent.cacheRead += number(cache, 'read') ?? 0;
    this.spent.cacheWrite += number(cache, 'write') ?? 0;
  }

  /**
   * What the run came to once the process has ended, or null when it ended before any model call
   * finished and without an error: killed, or never started. A run with an error is a failure; one
   * whose model calls finished is a success, with its last text as the answer.
   */
  result(model: string, totals?: Usage): SessionResult | null {
    if (this.errors.length === 0 && this.finished === 0) return null;
    const spent = totals ?? this.spent;
    const result: SessionResult = {
      sessionId: this.id ?? '',
      isError: this.errors.length > 0,
      turns: this.steps,
      resultText: redact(this.errors.length > 0 ? this.errors.join('\n') : this.lastText),
      costUsd: spent.costUsd,
      usage: { input: spent.input, output: spent.output, cacheRead: spent.cacheRead, cacheWrite: spent.cacheWrite },
    };
    if (model !== '') result.model = model;
    if (result.isError) result.errorKind = 'other';
    return result;
  }
}

/**
 * The cost and tokens of a whole session, from `opencode export <id>`: every assistant message
 * carries its own. Null when the text is not an export.
 */
export function sessionTotals(exported: string): Usage | null {
  let data: unknown;
  try {
    data = JSON.parse(exported);
  } catch {
    return null;
  }
  if (!isObject(data) || !Array.isArray(data.messages)) return null;
  const totals: Usage = { costUsd: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  for (const message of data.messages) {
    const info = isObject(message) && isObject(message.info) ? message.info : undefined;
    if (info?.role !== 'assistant') continue;
    totals.costUsd += number(info, 'cost') ?? 0;
    const tokens = isObject(info.tokens) ? info.tokens : undefined;
    totals.input += number(tokens, 'input') ?? 0;
    totals.output += (number(tokens, 'output') ?? 0) + (number(tokens, 'reasoning') ?? 0);
    const cache = isObject(tokens?.cache) ? tokens.cache : undefined;
    totals.cacheRead += number(cache, 'read') ?? 0;
    totals.cacheWrite += number(cache, 'write') ?? 0;
  }
  return totals;
}

function toolNote(part: Json): string | null {
  const summarized = SUMMARIZED[text(part, 'tool') ?? ''];
  const state = isObject(part.state) ? part.state : undefined;
  const input = isObject(state?.input) ? state.input : undefined;
  const detail = summarized === undefined ? undefined : text(input, summarized.key);
  if (summarized === undefined || detail === undefined || detail.trim() === '') return null;
  let shown = redact(detail).replace(/\s*\r?\n\s*/g, ' ').trim();
  if (shown.length > MAX_SUMMARY_LENGTH) {
    shown = summarized.tool === 'Bash' ? `${shown.slice(0, MAX_SUMMARY_LENGTH)}...` : `...${shown.slice(-MAX_SUMMARY_LENGTH)}`;
  }
  return `${summarized.tool}: ${shown}`;
}

/** An error as OpenCode names it: the message in its data when there is one, otherwise its name. */
function errorText(error: unknown): string {
  if (!isObject(error)) return 'opencode reported an error';
  const data = isObject(error.data) ? error.data : undefined;
  return text(data, 'message') ?? text(error, 'name') ?? 'opencode reported an error';
}

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(from: Json | undefined, key: string): string | undefined {
  const value = from?.[key];
  return typeof value === 'string' ? value : undefined;
}

function number(from: Json | undefined, key: string): number | undefined {
  const value = from?.[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}
