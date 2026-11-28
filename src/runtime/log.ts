import { pino } from 'pino';

/**
 * Structured logs: one JSON object per line on stdout (DESIGN.md section 10), written by pino in its
 * own default shape (decided by Kristian on 2026-11-28): `level` as pino's number, `time` in
 * milliseconds, `pid`, `hostname`, and `msg`, so log tools and pino-pretty read it as it is, and the
 * hostname tells several runtimes' lines apart. `agentsatwork logs` shows it readably.
 */
export interface Logger {
  info(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

/** A logger writing to the given pino instance; the runtime's own writes to stdout. */
export function pinoLogger(base: pino.Logger): Logger {
  return {
    info: (message, fields = {}) => base.info(fields, message),
    error: (message, fields = {}) => base.error(fields, message),
  };
}

export const stdoutLogger: Logger = pinoLogger(pino());

export const silentLogger: Logger = { info() {}, error() {} };
