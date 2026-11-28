import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';
import { prettyFactory } from 'pino-pretty';

/** The service setup installs (decision 10); its journal is the runtime's log. */
export const UNIT = 'agentsatwork';

/** The groups whose members may read every service's journal on a systemd machine. */
const JOURNAL_GROUPS = ['systemd-journal', 'adm'];

/** The line a person with root runs so the runtime's account may read its own log (decided by Kristian on 2026-11-28). */
export function journalLine(account: string): string {
  return `sudo usermod -aG systemd-journal ${account}`;
}

/** Whether an account in these groups, or root, may read the service's journal. */
export function mayReadJournal(uid: number, groups: readonly string[]): boolean {
  return uid === 0 || groups.some((group) => JOURNAL_GROUPS.includes(group));
}

/**
 * One line of the log, readable: the time, the level, the message, and the fields on one line.
 * A line that is not the runtime's JSON (systemd's own, a crash's stack) is kept as it is.
 */
export function readableLines(colorize: boolean): (line: string) => string {
  return prettyFactory({ colorize, translateTime: 'SYS:yyyy-mm-dd HH:MM:ss', ignore: 'pid,hostname', singleLine: true });
}

export interface LogsOptions {
  /** journalctl's own `--since`, such as "1 hour ago" or "2026-11-28 14:00". Without it, the last 50 lines. */
  since?: string;
  follow: boolean;
  colorize: boolean;
}

/** journalctl's arguments for the runtime's log. */
export function journalArgs(options: Pick<LogsOptions, 'since' | 'follow'>): string[] {
  return ['-u', UNIT, '-o', 'cat', '--no-pager', ...(options.since === undefined ? ['-n', '50'] : ['--since', options.since]), ...(options.follow ? ['-f'] : [])];
}

/** Write every line of `input` readably until it ends. */
export async function writeReadable(input: Readable, write: (text: string) => void, colorize: boolean): Promise<void> {
  const readable = readableLines(colorize);
  for await (const line of createInterface({ input, crlfDelay: Infinity })) write(readable(line));
}

/**
 * `agentsatwork logs`: follows the service's journal and prints it readably, until the person stops
 * it or, without following, the lines run out. Answers journalctl's exit code.
 */
export async function showLogs(options: LogsOptions, write: (text: string) => void, signal: AbortSignal): Promise<number> {
  const child = spawn('journalctl', journalArgs(options), { stdio: ['ignore', 'pipe', 'inherit'] });
  const stop = () => child.kill('SIGTERM');
  signal.addEventListener('abort', stop, { once: true });
  const ended = new Promise<number>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => resolve(code ?? 0));
  });
  await writeReadable(child.stdout, write, options.colorize);
  signal.removeEventListener('abort', stop);
  return signal.aborted ? 0 : ended;
}
