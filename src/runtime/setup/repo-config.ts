import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StackAdapter } from '../../adapters/stack/stack.js';
import type { Executor } from '../executor/executor.js';
import type { AddIo } from '../people/add.js';
import { FILES_PLACEHOLDER, REPO_CONFIG_FILE, parseRepoConfig } from '../repo/repo-config.js';

/** The proposal cannot be made; the message says why. */
export class ProposalError extends Error {}

/** The commands proposed for a stack, for the person to confirm or replace. */
interface Proposal {
  build: string;
  test: string;
  /** Null when the stack's usual runner takes no list of files; the person writes the line. */
  testFiles: string | null;
  testPaths: string[];
}

/** The usual commands of each stack. A node project's test runner is read from its package.json. */
function proposalFor(stack: string, root: string): Proposal | null {
  if (stack === 'node') {
    let runner = 'node --test';
    try {
      const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
      const uses = (name: string) => name in { ...manifest.dependencies, ...manifest.devDependencies };
      if (uses('vitest')) runner = 'npx vitest run';
      else if (uses('jest')) runner = 'npx jest';
    } catch {
      // No readable package.json: the default runner is proposed.
    }
    return { build: 'npm ci && npm run build', test: 'npm test', testFiles: `${runner} ${FILES_PLACEHOLDER}`, testPaths: ['test/**'] };
  }
  if (stack === 'dotnet') return { build: 'dotnet build', test: 'dotnet test', testFiles: null, testPaths: ['tests/**', '**/*Tests/**'] };
  if (stack === 'jvm') {
    const gradle = existsSync(join(root, 'gradlew'));
    return gradle
      ? { build: './gradlew assemble', test: './gradlew test', testFiles: null, testPaths: ['src/test/**'] }
      : { build: 'mvn -q -DskipTests package', test: 'mvn -q test', testFiles: null, testPaths: ['src/test/**'] };
  }
  return null;
}

export interface ProposeRequest {
  repo: string;
  defaultBranch: string;
  /** Where the proposal is written. */
  out: string;
  /** The clone address with the coder's token in it, never printed. */
  remoteUrl: string;
  io: AddIo;
  executor: Executor;
  stacks: Record<string, StackAdapter>;
  environment: Record<string, string | undefined>;
}

/**
 * Propose the repository's `.agentsatwork.yml` (DESIGN.md section 13, setup decision 9): a shallow
 * clone of the default branch, the stack each adapter detects, and the build and test commands for
 * the person to confirm, each with Enter or replaced by typing. Every other key gets the careful
 * value: a person approves each job before its first push, migrations and coverage are off, and the
 * workflows are protected. The proposal is checked by the strict reader before it is written.
 */
export async function proposeRepoConfig(request: ProposeRequest): Promise<void> {
  const { io } = request;
  const clone = mkdtempSync(join(tmpdir(), 'agentsatwork-setup-'));
  try {
    const cloned = await request.executor.run({
      command: { argv: ['git', 'clone', '--quiet', '--depth', '1', '--branch', request.defaultBranch, request.remoteUrl, join(clone, 'repo')] },
      cwd: clone,
      env: { PATH: request.environment.PATH ?? '', GIT_TERMINAL_PROMPT: '0' },
      timeoutMs: 300_000,
    });
    // What git printed may hold the address with the token, so it is not shown.
    if (cloned.exitCode !== 0) throw new ProposalError(`git could not clone ${request.repo} with the coder's token (exit code ${cloned.exitCode})`);
    const root = join(clone, 'repo');

    const found: string[] = [];
    for (const [id, stack] of Object.entries(request.stacks)) if (await stack.detect(root)) found.push(id);
    io.out(`\n${request.repo} has no ${REPO_CONFIG_FILE} on ${request.defaultBranch}; here is one to propose. Press Enter to take a value, or type another.\n`);
    const stack = await choose(io, `Stack, found: ${found.length === 0 ? 'none' : found.join(', ')}`, found[0] ?? null, Object.keys(request.stacks));
    const proposal = proposalFor(stack, root) ?? { build: '', test: '', testFiles: null, testPaths: ['test/**'] };
    const build = await line(io, 'Build command (installs the dependencies too)', proposal.build);
    const test = await line(io, 'Test command (the whole suite)', proposal.test);
    const testFiles = await line(io, `Command that runs only the given test files, with ${FILES_PLACEHOLDER} where they go`, proposal.testFiles);
    const testPaths = (await line(io, 'Where the tests are, as globs separated by commas', proposal.testPaths.join(', '))).split(',').map((glob) => glob.trim()).filter(Boolean);

    const text = [
      '# What this repository tells AgentsAtWork about itself, proposed by agentsatwork setup.',
      '# Every key must be written. It is read from the default branch, and nowhere else.',
      '',
      `stack: ${stack}`,
      `base_branch: ${request.defaultBranch}`,
      '',
      '# required: every job waits for a person to approve it before its first push.',
      'approval: required',
      '',
      'commands:',
      `  build: ${JSON.stringify(build)}`,
      `  test: ${JSON.stringify(test)}`,
      `  test_files: ${JSON.stringify(testFiles)}`,
      '  timeout_min: 30',
      '  whole_suite_in_session: true',
      '',
      `test_paths: ${JSON.stringify(testPaths)}`,
      'migrations: { enabled: false }',
      'coverage: { enabled: false }',
      '',
      '# Changes here are refused before review.',
      'protected_paths: [".github/workflows/"]',
      '# Changes here are reviewed and approved, and a person merges them.',
      'human_merge_paths: []',
      '',
      '# The required checks come from the branch ruleset on GitHub.',
      'required_checks: { source: ruleset }',
      // Quoted: YAML reads an unquoted `aaw: auto-merge` as a map.
      'auto_merge_label: "aaw: auto-merge"',
      'isolation: host',
      '',
    ].join('\n');
    parseRepoConfig(text, request.out);
    writeFileSync(request.out, text);
  } finally {
    rmSync(clone, { recursive: true, force: true });
  }
}

async function line(io: AddIo, question: string, proposed: string | null): Promise<string> {
  const answer = (await io.ask(`${question}${proposed ? ` [${proposed}]` : ''}: `)).trim();
  const value = answer || proposed || '';
  if (value === '') throw new ProposalError(`${question}: nothing was given, and setup has nothing to propose for it`);
  return value;
}

async function choose(io: AddIo, question: string, proposed: string | null, allowed: string[]): Promise<string> {
  const value = await line(io, `${question}; one of ${allowed.join(', ')}`, proposed);
  if (!allowed.includes(value)) throw new ProposalError(`${value} is not a stack this version has: ${allowed.join(', ')}`);
  return value;
}
