import { existsSync, readFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Where `npm run build` writes the dashboard (decided 2026-11-28, DESIGN.md section 10): the
 * `dashboard/` workspace builds with Vite into `dashboard/dist`, at the root of this repository.
 * The same path holds from `src/runtime/dashboard` and from `dist/runtime/dashboard`.
 */
export const BUILT_DASHBOARD = fileURLToPath(new URL('../../../dashboard/dist', import.meta.url));

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
};

/** A built file of the dashboard, ready to send. */
export interface StaticFile {
  type: string;
  body: Buffer;
  /** Whether the browser may keep it: the assets carry a hash of their content in their names. */
  immutable: boolean;
}

/** Why there is nothing to serve: the build was never run here. One place says it, with the remedy. */
export function notBuilt(dir: string): string {
  return `the dashboard is not built: ${join(dir, 'index.html')} is missing. Run npm run build in the AgentsAtWork folder.`;
}

/** The page every dashboard address serves; the dashboard's own router draws the right one. */
export function dashboardPage(dir: string): StaticFile | null {
  const file = join(dir, 'index.html');
  if (!existsSync(file)) return null;
  return { type: TYPES['.html']!, body: readFileSync(file), immutable: false };
}

/**
 * One built asset by its name, as `index-9Yr9SO-X.js`. Only a plain file name directly in
 * `assets/` is served, so no path can reach outside it.
 */
export function dashboardAsset(dir: string, name: string): StaticFile | null {
  if (!/^[A-Za-z0-9][\w.-]*$/.test(name)) return null;
  const type = TYPES[extname(name)];
  const file = join(dir, 'assets', name);
  if (type === undefined || !existsSync(file)) return null;
  return { type, body: readFileSync(file), immutable: true };
}
