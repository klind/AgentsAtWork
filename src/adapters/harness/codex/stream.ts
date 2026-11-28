import type { SessionResult } from '../harness.js';

const MAX_SUMMARY_LENGTH = 160;

/** Items that are the agent acting: each is one turn, as a Claude Code tool call is. */
const ACTIONS = ['command_execution', 'file_change', 'mcp_tool_call', 'web_search'];

type Json = Record<string, unknown>;

/**
 * Reads a `codex exec --json` session one line at a time. The events, as a real session printed
 * them (Codex CLI 0.160, 2026-11-18): `thread.started` with the thread id, `turn.started`,
 * `item.started` and `item.completed` for each agent message, command, and file change, then
 * `turn.completed` with the token usage of the whole thread, or `turn.failed` with an error.
 * Unknown event types and malformed lines are skipped, so a CLI update that adds an event cannot
 * break a job.
 */
export class CodexStreamParser {
  private threadId: string | undefined;
  private readonly actions = new Set<string>();
  private messages = 0;
  private lastMessage = '';
  private completed: Json | undefined;
  private failure: string | undefined;

  /** The thread id, known from the first event. */
  get sessionId(): string | undefined {
    return this.threadId;
  }

  /** Whether the session has ended, well or badly. */
  get hasResult(): boolean {
    return this.completed !== undefined || this.failure !== undefined;
  }

  /**
   * Turns so far: one per command or file change the stream shows, and one per message the agent
   * wrote, its final answer included. Codex runs some commands from a script of its own ("code
   * mode") that reach the stream as no item at all, as a real session showed (2026-11-18): it wrote
   * a file and tried to commit with two messages and no other item. Counting the messages keeps
   * such a session from running uncounted; a session that shows its commands is counted a little
   * high, which only brings the cap closer.
   */
  get turns(): number {
    return this.actions.size + this.messages;
  }

  /** What the session said went wrong, when it did. */
  get error(): string | undefined {
    return this.failure;
  }

  /** Take one line. Returns a one-line note when it starts a command or a file change, otherwise null. */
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
      case 'thread.started':
        // Every run starts with this event, a resumed one too, so a transcript a resumed run was
        // appended to is read as its last run, as a live parser would have seen it.
        this.threadId = text(event, 'thread_id') ?? this.threadId;
        this.actions.clear();
        this.messages = 0;
        this.lastMessage = '';
        this.completed = undefined;
        this.failure = undefined;
        return null;
      case 'item.started':
      case 'item.completed':
        return isObject(event.item) ? this.item(event.item, event.type === 'item.completed') : null;
      case 'turn.completed':
        this.completed = event;
        return null;
      case 'turn.failed':
        this.failure = (isObject(event.error) ? text(event.error, 'message') : undefined) ?? 'the turn failed';
        return null;
      case 'error':
        // A stream-level error ends the session only when no turn completes after it.
        this.failure ??= text(event, 'message') ?? 'codex reported an error';
        return null;
      default:
        return null;
    }
  }

  private item(item: Json, done: boolean): string | null {
    const kind = text(item, 'type');
    if (kind === 'agent_message' && done) {
      this.messages += 1;
      this.lastMessage = text(item, 'text') ?? this.lastMessage;
      return null;
    }
    if (kind === undefined || !ACTIONS.includes(kind)) return null;
    const id = text(item, 'id') ?? `${kind}-${this.actions.size}`;
    if (this.actions.has(id)) return null;
    this.actions.add(id);
    if (kind === 'command_execution') {
      const command = text(item, 'command');
      return command === undefined ? null : summarize('Bash', unwrapShell(command));
    }
    if (kind === 'file_change' && Array.isArray(item.changes)) {
      const paths = item.changes.filter(isObject).map((change) => text(change, 'path')).filter((path): path is string => path !== undefined);
      return paths.length === 0 ? null : summarize('Edit', paths.join(', '));
    }
    return null;
  }

  /** What the session came to, or null while it has neither completed nor failed. */
  result(model: string): SessionResult | null {
    if (!this.hasResult) return null;
    const result: SessionResult = {
      sessionId: this.threadId ?? '',
      // A turn that completed is a success, whatever error item came before it: Codex reports
      // warnings, such as a model switch on resume, as error items too.
      isError: this.completed === undefined,
      turns: this.turns,
      model,
      resultText: this.completed === undefined ? (this.failure ?? '') : this.lastMessage,
    };
    const usage = this.completed === undefined ? undefined : this.completed.usage;
    if (isObject(usage)) {
      // `input_tokens` includes the cached part, as OpenAI counts it, and `output_tokens` the
      // reasoning. The usage is of the whole thread: a resumed session's run reports what the runs
      // before it used as well, as a resumed real session showed (2026-11-18).
      const input = number(usage, 'input_tokens') ?? 0;
      const cacheRead = number(usage, 'cached_input_tokens') ?? 0;
      result.usage = {
        input: Math.max(0, input - cacheRead),
        output: number(usage, 'output_tokens') ?? 0,
        cacheRead,
        cacheWrite: number(usage, 'cache_write_input_tokens') ?? 0,
      };
    }
    if (result.isError) result.errorKind = 'other';
    return result;
  }
}

/** `/bin/zsh -lc 'npm test'` and `/bin/zsh -lc "npm test"` are shown as `npm test`. */
export function unwrapShell(command: string): string {
  const single = /^\S*\/(?:ba|z)?sh -l?c '(.*)'$/s.exec(command);
  if (single) return single[1]!.replace(/'\\''/g, "'");
  const double = /^\S*\/(?:ba|z)?sh -l?c "(.*)"$/s.exec(command);
  return double ? double[1]!.replace(/\\(["\\$`])/g, '$1') : command;
}

/** Commands keep their start, file paths keep their end: the informative part of each. */
function summarize(tool: string, detail: string): string | null {
  let shown = detail.replace(/\s*\r?\n\s*/g, ' ').trim();
  if (shown === '') return null;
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
