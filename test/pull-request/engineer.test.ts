import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EngineerAccountError, checkEngineerAccount, parseEngineerAccount, readEngineerAccount } from '../../src/runtime/pull-request/engineer.js';
import type { SessionRun } from '../../src/runtime/sessions/session.js';

const run = (isError = false): SessionRun => ({ label: 'implement-account', transcriptPath: '', result: { sessionId: 's', isError, resultText: '', turns: 1 } });

function refused(text: string): string {
  try {
    parseEngineerAccount(text);
  } catch (error) {
    if (error instanceof EngineerAccountError) return error.message;
    throw error;
  }
  throw new Error('expected the account to be refused');
}

describe("the engineer's account for the pull request", () => {
  it('reads the Summary and the Test plan, smaller headings inside them included, whatever the line ends', () => {
    const text = '# For the pull request\r\n\r\n## Summary\r\n\r\nRounding moved to one helper.\r\n\r\n### Why\r\n\r\nTwo copies disagreed.\r\n\r\n## Test plan\r\n\r\n`rounds half up` failed before the fix and passes after.\r\n';
    expect(parseEngineerAccount(text)).toEqual({
      summary: 'Rounding moved to one helper.\n\n### Why\n\nTwo copies disagreed.',
      testPlan: '`rounds half up` failed before the fix and passes after.',
    });
  });

  it('names every section that is missing or empty at once', () => {
    expect(refused('## Summary\n\n## Notes\n\nSome.\n')).toBe('its Summary section is empty, and it has no heading named Test plan');
  });

  it('says where the file should be when there is none', () => {
    const worktree = mkdtempSync(join(tmpdir(), 'agentsatwork-account-'));
    expect(() => readEngineerAccount(worktree)).toThrow('there is no file at .agent/pull-request.md');
    mkdirSync(join(worktree, '.agent'));
    writeFileSync(join(worktree, '.agent', 'pull-request.md'), '## Summary\n\nDone.\n');
    expect(() => readEngineerAccount(worktree)).toThrow('.agent/pull-request.md: it has no heading named Test plan');
  });

  it('asks the session once, and gives the reason to park when the file still cannot be read', async () => {
    const worktree = mkdtempSync(join(tmpdir(), 'agentsatwork-account-'));
    mkdirSync(join(worktree, '.agent'));
    const prompts: string[] = [];

    expect(await checkEngineerAccount(worktree, async (prompt) => (prompts.push(prompt), run()))).toEqual({
      ok: false,
      fault: "the engineer's account for the pull request could not be read, twice: there is no file at .agent/pull-request.md",
    });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('`## Summary`, what you did and why, and `## Test plan`, how you know it works');

    const written = await checkEngineerAccount(worktree, async () => {
      writeFileSync(join(worktree, '.agent', 'pull-request.md'), '## Summary\n\nDone.\n\n## Test plan\n\nGreen.\n');
      return run();
    });
    expect(written).toEqual({ ok: true });
    expect(await checkEngineerAccount(worktree, async () => run(true))).toEqual({ ok: true });
  });

  it('leaves the reason to the failed session when the session asked again fails', async () => {
    const worktree = mkdtempSync(join(tmpdir(), 'agentsatwork-account-'));
    expect(await checkEngineerAccount(worktree, async () => run(true))).toEqual({ ok: false });
  });
});
