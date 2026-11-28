import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import type { RepoContext } from '../../../src/adapters/stack/stack.js';
import { STACKS } from '../../../src/adapters/stack/stacks.js';
import { hostExecutor } from '../../../src/runtime/executor/host.js';
import type { RepoConfig } from '../../../src/runtime/repo/repo-config.js';

/**
 * The conformance suite every stack adapter passes (DESIGN.md section 6): what marks a project of
 * the stack, the three command gates, and the log trimmer, each against a recorded line of what the
 * stack's tools print when they fail.
 */
const FIXTURES: Record<string, { marker: string; notMarker: string; failure: string }> = {
  node: { marker: 'package.json', notMarker: 'pom.xml', failure: "src/app.ts(3,7): error TS2322: Type 'string' is not assignable to type 'number'." },
  dotnet: { marker: 'Api.sln', notMarker: 'package.json', failure: "Program.cs(12,5): error CS0103: The name 'foo' does not exist in the current context [/src/Api/Api.csproj]" },
  jvm: { marker: 'pom.xml', notMarker: 'Api.sln', failure: '[ERROR] /src/main/java/App.java:[12,5] cannot find symbol' },
};

let worktree: string;
beforeEach(() => {
  worktree = realpathSync(mkdtempSync(join(tmpdir(), 'agentsatwork-stack-')));
});

const context = (id: string, changes: Partial<RepoConfig> = {}): RepoContext => ({
  worktree,
  executor: hostExecutor,
  env: { PATH: '/usr/bin:/bin' },
  repoConfig: {
    file: 'acme/api@main:.agentsatwork.yml',
    stack: id,
    baseBranch: 'main',
    approval: 'not_required',
    commands: { build: 'echo built', test: 'echo tested', testFiles: 'echo {files}', timeoutMin: 1, wholeSuiteInSession: true },
    testPaths: ['test/**'],
    protectedPaths: [],
    humanMergePaths: [],
    requiredChecks: { source: 'ruleset' },
    autoMergeLabel: 'llm-auto-merge',
    isolation: 'host',
    ...changes,
  },
});

it('every stack adapter has a fixture here', () => {
  expect(Object.keys(STACKS).sort()).toEqual(Object.keys(FIXTURES).sort());
});

describe.each(Object.keys(STACKS))('the %s stack adapter', (id) => {
  const stack = STACKS[id]!;
  const fixture = FIXTURES[id]!;

  it('is known by the id it is registered under', () => {
    expect(stack.id).toBe(id);
  });

  it('recognizes a project of its stack, and nothing else', async () => {
    expect(await stack.detect(worktree)).toBe(false);
    writeFileSync(join(worktree, fixture.notMarker), '');
    expect(await stack.detect(worktree)).toBe(false);
    writeFileSync(join(worktree, fixture.marker), '');
    expect(await stack.detect(worktree)).toBe(true);
  });

  it("runs the repository's own build and test lines, and fails the gate on a non-zero exit", async () => {
    expect(await stack.build(context(id))).toMatchObject({ passed: true, log: 'built\n' });
    expect(await stack.test(context(id, { commands: { build: 'true', test: 'echo broke; exit 3', testFiles: 'echo {files}', timeoutMin: 1, wholeSuiteInSession: true } }))).toMatchObject({ passed: false, ended: 'exited', log: 'broke\n' });
  });

  it('answers that no migration applies when the step is off or the check passes, and adds one otherwise', async () => {
    expect(await stack.migrate(context(id))).toEqual({ applicable: false });
    expect(await stack.migrate(context(id, { migrations: { check: 'true', add: 'false' } }))).toEqual({ applicable: false });
    const added = await stack.migrate(context(id, { migrations: { check: 'false', add: 'echo added' } }));
    expect(added).toMatchObject({ applicable: true, result: { passed: true, log: 'added\n' } });
  });

  it('trims a long log to the first error block and the tail', () => {
    expect(stack.trimLog('')).toBe('');
    const log = ['restoring', fixture.failure, 'more detail', ...Array.from({ length: 600 }, (_, i) => `line ${i}`)].join('\n');
    const trimmed = stack.trimLog(log);
    expect(trimmed.startsWith(`=== First error block ===\n${fixture.failure}\nmore detail`)).toBe(true);
    expect(trimmed).toContain('=== Last 400 lines ===\nline 200\n');
    expect(trimmed.endsWith('line 599\n')).toBe(true);
    expect(trimmed).not.toContain('restoring');
  });

  it('keeps a short log whole, without colors', () => {
    expect(stack.trimLog(`\u001b[31m${fixture.failure}\u001b[0m\r\ndone`)).toBe(`=== Last 2 lines ===\n${fixture.failure}\ndone\n`);
  });
});
