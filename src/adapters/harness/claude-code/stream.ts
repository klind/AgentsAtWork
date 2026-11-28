import type { SessionResult } from '../harness.js';

/** Tool calls worth a progress line. */
const SUMMARIZED_TOOLS = ['Edit', 'Write', 'Bash'];
const MAX_SUMMARY_LENGTH = 160;

type Json = Record<string, unknown>;

/**
 * Reads a Claude Code `stream-json` session one line at a time: the session id and model from the
 * init event, the turns as they happen, and the final result envelope. Ported from
 * the earlier pipeline's parser. Unknown event types and malformed lines are skipped, so a CLI update
 * that adds an event cannot break a job.
 */
export class StreamParser {
  private initSessionId: string | undefined;
  private initModel: string | undefined;
  private assistantModel: string | undefined;
  private toolCalls = 0;
  private limitResetsAt: number | undefined;
  private envelope: Json | undefined;

  /** Known as soon as the stream starts. */
  get sessionId(): string | undefined {
    return this.initSessionId ?? text(this.envelope, 'session_id');
  }

  get hasResult(): boolean {
    return this.envelope !== undefined;
  }

  /**
   * Turns so far: the tool's own count once it has reported one, and until then the session's own
   * tool calls. That is how Claude Code itself counts, as a real session showed (2026-10-04): one
   * turn per tool call plus one for the final answer, not one per model message, since a single
   * message can carry several tool calls.
   */
  get turns(): number {
    return number(this.envelope, 'num_turns') ?? this.toolCalls;
  }

  /** When the account's current rate limit window ends, in ISO 8601, once the tool has said. */
  get rateLimitResetAt(): string | undefined {
    return this.limitResetsAt === undefined ? undefined : new Date(this.limitResetsAt * 1000).toISOString();
  }

  /** Take one line. Returns a one-line note when it holds an Edit, Write, or Bash call, otherwise null. */
  line(raw: string): string | null {
    if (raw.trim() === '') return null;
    let event: unknown;
    try {
      event = JSON.parse(raw);
    } catch {
      return null;
    }
    if (!isObject(event)) return null;

    switch (event.type) {
      case 'system':
        if (event.subtype === 'init') {
          this.initSessionId = text(event, 'session_id');
          this.initModel = text(event, 'model');
        }
        return null;
      case 'result':
        this.envelope = event;
        return null;
      case 'rate_limit_event':
        if (isObject(event.rate_limit_info)) this.limitResetsAt = number(event.rate_limit_info, 'resetsAt') ?? this.limitResetsAt;
        return null;
      case 'assistant':
        return this.assistant(event);
      default:
        return null;
    }
  }

  private assistant(event: Json): string | null {
    const message = event.message;
    if (!isObject(message)) return null;
    this.assistantModel ??= text(message, 'model');

    // A sub-agent's messages carry the id of the tool call that started it. They are not turns of this session.
    const own = typeof event.parent_tool_use_id !== 'string';

    if (!Array.isArray(message.content)) return null;
    let note: string | null = null;
    for (const block of message.content) {
      if (!isObject(block) || block.type !== 'tool_use') continue;
      if (own) this.toolCalls += 1;
      const tool = text(block, 'name');
      if (note !== null || tool === undefined || !SUMMARIZED_TOOLS.includes(tool) || !isObject(block.input)) continue;
      const detail = text(block.input, tool === 'Bash' ? 'command' : 'file_path');
      if (detail !== undefined && detail.trim() !== '') note = summarize(tool, detail);
    }
    return note;
  }

  /** What the session came to, or null while it has no result envelope. */
  result(): SessionResult | null {
    const envelope = this.envelope;
    if (!envelope) return null;

    const result: SessionResult = {
      sessionId: this.sessionId ?? '',
      isError: envelope.is_error === true,
      turns: this.turns,
      resultText: text(envelope, 'result') ?? '',
    };
    const model = this.initModel ?? this.assistantModel;
    if (model !== undefined) result.model = model;
    const cost = number(envelope, 'total_cost_usd');
    if (cost !== undefined) result.costUsd = cost;
    // `total_cost_usd` covers the whole session, earlier runs of a resumed session included, and
    // so does `modelUsage`, per model. The envelope's `usage` covers this run only, so it is not
    // what goes with the cost. Real transcripts showed both (2026-10-04).
    if (isObject(envelope.modelUsage)) {
      const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
      for (const model of Object.values(envelope.modelUsage)) {
        if (!isObject(model)) continue;
        usage.input += number(model, 'inputTokens') ?? 0;
        usage.output += number(model, 'outputTokens') ?? 0;
        usage.cacheRead += number(model, 'cacheReadInputTokens') ?? 0;
        usage.cacheWrite += number(model, 'cacheCreationInputTokens') ?? 0;
      }
      result.usage = usage;
    }
    if (result.isError) result.errorKind = envelope.subtype === 'error_max_turns' ? 'max-turns' : 'other';
    return result;
  }
}

/** Commands keep their start, file paths keep their end: the informative part of each. */
function summarize(tool: string, detail: string): string {
  let shown = detail.replace(/\s*\r?\n\s*/g, ' ').trim();
  if (shown.length > MAX_SUMMARY_LENGTH) {
    shown = tool === 'Bash' ? `${shown.slice(0, MAX_SUMMARY_LENGTH)}...` : `...${shown.slice(-MAX_SUMMARY_LENGTH)}`;
  }
  return `${tool}: ${shown}`;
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
