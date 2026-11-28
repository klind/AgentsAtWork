import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

/** Expand a leading `~` to the user's home directory. Anything else is returned unchanged. */
export function expandHome(path: string): string {
  if (path === '~') return homedir();
  if (path.startsWith('~/')) return join(homedir(), path.slice(2));
  return path;
}

/**
 * One rule for every path in a config file: `~` is the home directory, an absolute path is itself,
 * and a relative path is relative to the directory of the file that names it, never to wherever
 * the process happened to be started.
 */
export function resolveFrom(baseDir: string, path: string): string {
  const expanded = expandHome(path);
  return isAbsolute(expanded) ? resolve(expanded) : resolve(baseDir, expanded);
}
