import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const SAMPLES = join(ROOT, 'teampacks', 'example', 'samples');

/**
 * A greenfield job builds to the teampack's reference sample, so a sample that does not build teaches
 * the agent to write code that does not build. Each sample of the example teampack is built and tested
 * here, with this repository's own tools.
 */
describe("the example teampack's reference samples", () => {
  it('has a sample for every stack this runtime has, and nothing else', () => {
    expect(readdirSync(SAMPLES)).toEqual(['node']);
  });

  it('the Node sample type-checks and passes its tests', () => {
    const dir = join(SAMPLES, 'node');
    execFileSync(join(ROOT, 'node_modules', '.bin', 'tsc'), ['-p', 'tsconfig.json', '--noEmit'], { cwd: dir, stdio: 'pipe' });
    const out = execFileSync(process.execPath, ['--test', 'test/**/*.test.ts'], { cwd: dir, stdio: 'pipe', encoding: 'utf8' });
    expect(out).toMatch(/^ℹ fail 0$/m);
  }, 60_000);
});
