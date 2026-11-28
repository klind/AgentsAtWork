import { readFileSync, statSync } from 'node:fs';

export class EnvFileError extends Error {}

/**
 * Secrets live in a `KEY=VALUE` file outside the repository and outside the config file, so they
 * never reach a worktree, a log, or a committed file (DESIGN.md section 12). A missing file is not
 * an error: a first dry run needs no secrets.
 *
 * Format: one `KEY=VALUE` per line, split at the first `=`, both sides trimmed. Blank lines and
 * lines starting with `#` are skipped. No quoting, no escapes, no `export` prefix.
 *
 * Synchronous on purpose: it runs once, at startup, in the middle of validating the config that
 * names the file.
 */
export function readEnvFile(path: string): Record<string, string> {
  let mode: number;
  try {
    mode = statSync(path).mode;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
  // Enforced, not just documented (decided 2026-09-20), the way SSH treats a private key.
  if ((mode & 0o077) !== 0) {
    const shown = (mode & 0o777).toString(8);
    throw new EnvFileError(`${path} is readable by other users (mode ${shown}). Run: chmod 600 ${path}`);
  }
  return parseEnv(readFileSync(path, 'utf8'));
}

export function parseEnv(text: string): Record<string, string> {
  const pairs: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    const separator = trimmed.indexOf('=');
    if (separator <= 0) continue;
    pairs[trimmed.slice(0, separator).trim()] = trimmed.slice(separator + 1).trim();
  }
  return pairs;
}
