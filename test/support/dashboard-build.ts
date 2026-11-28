import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** The page every built dashboard has, as Vite writes it: a title and the root the app draws into. */
export const BUILT_PAGE = '<!doctype html><html lang="en" class="dark"><head><title>AgentsAtWork</title><script type="module" src="/dashboard/assets/index-abc123.js"></script></head><body><div id="root"></div></body></html>';

/** A folder that looks like `dashboard/dist` after `npm run build`, so tests need no real build. */
export function fakeDashboardBuild(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agentsatwork-dashboard-'));
  mkdirSync(join(dir, 'assets'));
  writeFileSync(join(dir, 'index.html'), BUILT_PAGE);
  writeFileSync(join(dir, 'assets', 'index-abc123.js'), 'console.log("dashboard");\n');
  writeFileSync(join(dir, 'assets', 'index-abc123.css'), 'body{}\n');
  return dir;
}
