/**
 * The one seam every agent session and every stack command goes through (DESIGN.md section 9,
 * Isolation). The host implementation runs the process directly on the machine; the container
 * implementation lands by M4 behind the same interface.
 */
export interface Executor {
  readonly id: 'host' | 'container';
  /**
   * Run one process to its end. Resolves however the process ended; a non-zero exit, a timeout, and
   * an abort are results, not errors. Rejects only when the process could not be started.
   */
  run(request: ExecRequest, signal?: AbortSignal): Promise<ExecResult>;
  /**
   * End a process an earlier run of the runtime started and did not see end, with everything it
   * started. Only when it is still that same process: a number alone proves nothing, since the
   * system hands a number out again. Answers whether there was anything to end.
   */
  endLeftover(process: ProcessHandle): Promise<boolean>;
}

/** What tells one process from every other, also after the runtime that started it is gone. */
export interface ProcessHandle {
  pid: number;
  /** When the process started, in the system's own words. With `pid` it names one process. */
  startedAt: string;
}

export interface ExecRequest {
  /**
   * What to run. `shell` is one line of text handed to `/bin/sh -c`, as a repository's commands are
   * (decided 2026-10-03). `argv` is a program and its arguments with no shell in between, as a
   * harness CLI is started.
   */
  command: { shell: string } | { argv: readonly [string, ...string[]] };
  cwd: string;
  /** The whole environment of the process. Nothing is inherited from the runtime's own. */
  env: Record<string, string>;
  /** Text handed to the process on its standard input, which is then closed. Omitted means it has none. */
  stdin?: string;
  /** The process and everything it started are killed when this runs out. */
  timeoutMs: number;
  /** Called with each chunk as it arrives, so a transcript can be streamed to disk line by line. */
  onOutput?: (chunk: string, stream: 'stdout' | 'stderr') => void;
  /** Called once the process runs, with what names it. Not called for a process that ended at once. */
  onStarted?: (process: ProcessHandle) => void;
}

export interface ExecResult {
  /** Null when the process was ended by a signal. */
  exitCode: number | null;
  /** How the run ended: by itself, at the timeout, or because the caller aborted it. */
  ended: 'exited' | 'timeout' | 'aborted';
  stdout: string;
  stderr: string;
  durationMs: number;
}

export class ExecStartError extends Error {
  constructor(program: string, cwd: string, cause: unknown) {
    super(`cannot start ${program} in ${cwd}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }
}
