import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { nodeStack } from '../../../src/adapters/stack/node/node.js';
import type { RepoContext } from '../../../src/adapters/stack/stack.js';
import type { Executor } from '../../../src/runtime/executor/executor.js';
import { hostExecutor } from '../../../src/runtime/executor/host.js';
import type { RepoConfig } from '../../../src/runtime/repo/repo-config.js';

let worktree: string;

beforeEach(() => {
  worktree = realpathSync(mkdtempSync(join(tmpdir(), 'agentsatwork-node-')));
});

function context(changes: Partial<RepoConfig> = {}, env: Record<string, string> = { PATH: '/usr/bin:/bin' }): RepoContext {
  const repoConfig: RepoConfig = {
    file: 'acme/api@main:.agentsatwork.yml',
    stack: 'node',
    baseBranch: 'main',
    approval: 'not_required',
    commands: commands('echo built > build.out', 'echo tested'),
    testPaths: ['test/**'],
    protectedPaths: [],
    humanMergePaths: [],
    requiredChecks: { source: 'ruleset' },
    autoMergeLabel: 'llm-auto-merge',
    isolation: 'host',
    ...changes,
  };
  return { worktree, repoConfig, executor: hostExecutor, env };
}

function commands(build: string, test: string): RepoConfig['commands'] {
  return { build, test, testFiles: 'echo {files}', timeoutMin: 1, wholeSuiteInSession: true };
}

describe('the Node stack adapter', () => {
  it('recognizes a Node project by its package.json', async () => {
    expect(await nodeStack.detect(worktree)).toBe(false);
    writeFileSync(join(worktree, 'package.json'), '{}');
    expect(await nodeStack.detect(worktree)).toBe(true);
  });

  it("runs the repository's build line in the worktree, through the shell", async () => {
    const result = await nodeStack.build(context({ commands: commands('echo one && echo built > build.out', 'true') }));
    expect(result).toMatchObject({ passed: true, ended: 'exited', log: 'one\n' });
    expect(readFileSync(join(worktree, 'build.out'), 'utf8')).toBe('built\n');
  });

  it('fails the gate when the command fails, and keeps everything it printed in order', async () => {
    const result = await nodeStack.test(context({ commands: commands('true', 'echo running; echo "1 failed" >&2; exit 1') }));
    expect(result).toMatchObject({ passed: false, ended: 'exited', log: 'running\n1 failed\n' });
  });

  it("gives every command the repository's own time limit, and fails the gate when it runs out", async () => {
    const limits: number[] = [];
    const outOfTime: Executor = {
      id: 'host',
      endLeftover: async () => false,
      async run(request) {
        limits.push(request.timeoutMs);
        return { exitCode: null, ended: 'timeout', stdout: '', stderr: '', durationMs: request.timeoutMs };
      },
    };
    const ctx = { ...context({ commands: { build: 'sleep 3600', test: 'true', testFiles: 'echo {files}', timeoutMin: 30, wholeSuiteInSession: true } }), executor: outOfTime };
    expect(await nodeStack.build(ctx)).toMatchObject({ passed: false, ended: 'timeout' });
    expect(limits).toEqual([30 * 60_000]);
  });

  it('gives the command only the environment it is handed', async () => {
    const ctx = context({ commands: commands('true', 'echo "[$NPM_TOKEN][$HOME]"') }, { PATH: '/usr/bin:/bin', NPM_TOKEN: 'abc' });
    expect((await nodeStack.test(ctx)).log).toBe('[abc][]\n');
  });
});

describe('the migration step', () => {
  it('does not apply when the repository says the step is off', async () => {
    expect(await nodeStack.migrate(context())).toEqual({ applicable: false });
  });

  it('does not apply, and adds nothing, when the check finds nothing missing', async () => {
    const ctx = context({ migrations: { check: 'true', add: 'touch added' } });
    expect(await nodeStack.migrate(ctx)).toEqual({ applicable: false });
    expect(existsSync(join(worktree, 'added'))).toBe(false);
  });

  it('adds a migration when the check says one is missing', async () => {
    const ctx = context({ migrations: { check: 'exit 2', add: 'touch added && echo written' } });
    const outcome = await nodeStack.migrate(ctx);
    expect(outcome.applicable).toBe(true);
    expect(outcome.result).toMatchObject({ passed: true, log: 'written\n' });
    expect(existsSync(join(worktree, 'added'))).toBe(true);
  });

  it('reports the add command failing, for a session to take over', async () => {
    const ctx = context({ migrations: { check: 'exit 2', add: 'echo "model is wrong" >&2; exit 1' } });
    expect(await nodeStack.migrate(ctx)).toMatchObject({ applicable: true, result: { passed: false, log: 'model is wrong\n' } });
  });
});

describe('trimming a log', () => {
  const numbered = (count: number, from = 1) => Array.from({ length: count }, (_, i) => `line ${from + i}`);

  it('keeps a short log whole, without colors', () => {
    expect(nodeStack.trimLog('\u001b[31mFAIL\u001b[0m src/a.test.ts\r\ndone\n')).toBe('=== Last 2 lines ===\nFAIL src/a.test.ts\ndone\n');
    expect(nodeStack.trimLog('  \n')).toBe('');
  });

  it('keeps only the tail of a long log with no error in it', () => {
    const trimmed = nodeStack.trimLog(numbered(1000).join('\n'));
    expect(trimmed.startsWith('=== Last 400 lines ===\nline 601\n')).toBe(true);
    expect(trimmed.endsWith('line 1000\n')).toBe(true);
  });

  it('puts the first error block before the tail when the error is far above it', () => {
    const log = [...numbered(50), 'src/app.ts(3,7): error TS2322: Type mismatch', ...numbered(900, 51)].join('\n');
    const lines = nodeStack.trimLog(log).split('\n');
    expect(lines.slice(0, 3)).toEqual(['=== First error block ===', 'src/app.ts(3,7): error TS2322: Type mismatch', 'line 51']);
    expect(lines.indexOf('=== Last 400 lines ===')).toBe(102);
  });

  it('does not repeat an error that is already in the tail', () => {
    const trimmed = nodeStack.trimLog([...numbered(500), 'npm error code ELIFECYCLE', 'line 501'].join('\n'));
    expect(trimmed).not.toContain('First error block');
    expect(trimmed).toContain('npm error code ELIFECYCLE');
  });
});
