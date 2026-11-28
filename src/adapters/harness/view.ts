/**
 * A transcript as the dashboard shows it (decided 2026-11-21): one line per step, the agent's
 * messages in full, and each tool call's whole input and output behind its line, so nothing is
 * left out, only folded. Each harness adapter reads its own transcript format into this.
 */
export interface TranscriptView {
  steps: TranscriptStep[];
  /**
   * The context each model call read, in tokens, oldest first, and the model's limit when the tool
   * says it. Null when the tool does not report the context per call, as Codex does not.
   */
  context: { calls: number[]; limit: number | null } | null;
}

export interface TranscriptStep {
  /** `message`: what the agent wrote. `tool`: one tool call. `error`: what the session said went wrong. */
  kind: 'message' | 'tool' | 'error';
  /** For a message, the whole message. For a tool call, what it did in one line: "Ran npm test". */
  title: string;
  /** For a tool call, its whole input and output. Empty for a message. */
  detail: string;
  /** A tool call that failed, or a command that exited with an error. */
  failed: boolean;
}

const MAX_TITLE_LENGTH = 120;

/** One line of at most a set length: the first line of the text, cut with "..." when longer. */
export function oneLine(text: string): string {
  const first = text.trim().split('\n')[0]!.trim();
  const more = text.trim().includes('\n');
  if (first.length > MAX_TITLE_LENGTH) return `${first.slice(0, MAX_TITLE_LENGTH)}...`;
  return more ? `${first} ...` : first;
}

/** A path as the person knows it: relative to the worktree when it lies inside it. */
export function shownPath(path: string, cwd: string | null): string {
  if (cwd !== null && path.startsWith(`${cwd}/`)) return path.slice(cwd.length + 1);
  return path;
}

/** The line for a tool call, from its name and input, in words a person reads at a glance. */
export function toolTitle(name: string, input: Record<string, unknown>, cwd: string | null): string {
  const field = (...keys: string[]): string | undefined => {
    for (const key of keys) if (typeof input[key] === 'string' && input[key] !== '') return input[key];
    return undefined;
  };
  const path = field('file_path', 'filePath', 'path', 'notebook_path');
  const where = path === undefined ? '' : ` ${shownPath(path, cwd)}`;
  switch (name.toLowerCase()) {
    case 'read':
      return `Read${where}`;
    case 'write':
      return `Wrote${where}`;
    case 'edit':
    case 'multiedit':
    case 'notebookedit':
      return `Edited${where}`;
    case 'bash':
      return `Ran ${oneLine(field('command') ?? '')}`;
    case 'grep':
      return `Searched for ${oneLine(field('pattern') ?? '')}${where}`;
    case 'glob':
    case 'list':
    case 'ls':
      return `Listed ${oneLine(field('pattern') ?? path ?? '')}`;
    case 'todowrite':
      return 'Updated its to-do list';
    case 'task':
    case 'agent':
      return `Started a sub-agent: ${oneLine(field('description', 'prompt') ?? '')}`;
    default:
      return `${name}${where}`;
  }
}

/** A tool call's whole input and output, as the dashboard opens it. */
export function toolDetail(input: unknown, output: string): string {
  const shown = typeof input === 'object' && input !== null && 'command' in input && typeof input.command === 'string' ? input.command : JSON.stringify(input, null, 2);
  return `Input:\n${shown}\n\nOutput:\n${output === '' ? '(none)' : output}`;
}

/** The text of a tool result, which may be a string or a list of text parts. */
export function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'object' && part !== null && 'text' in part && typeof part.text === 'string' ? part.text : JSON.stringify(part)))
      .join('\n');
  }
  return content === undefined || content === null ? '' : JSON.stringify(content);
}

/** Each line of a JSON lines transcript that parses as an object; others are skipped. */
export function jsonLines(text: string): Record<string, unknown>[] {
  const events: Record<string, unknown>[] = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    try {
      const event: unknown = JSON.parse(line);
      if (typeof event === 'object' && event !== null && !Array.isArray(event)) events.push(event as Record<string, unknown>);
    } catch {
      // A line cut off by a killed session, or not JSON: skipped.
    }
  }
  return events;
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
