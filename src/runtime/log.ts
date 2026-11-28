/** Structured logs: one JSON object per line on stdout (DESIGN.md section 10). */
export interface Logger {
  info(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

function write(level: 'info' | 'error', message: string, fields: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), level, message, ...fields })}\n`);
}

export const stdoutLogger: Logger = {
  info: (message, fields = {}) => write('info', message, fields),
  error: (message, fields = {}) => write('error', message, fields),
};

export const silentLogger: Logger = { info() {}, error() {} };
