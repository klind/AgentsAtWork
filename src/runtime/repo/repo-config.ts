import { isAbsolute, normalize } from 'node:path';
import { ConfigError, Reader, type Section } from '../config/reader.js';
import type { CoverageFormat } from '../coverage/coverage.js';

/** What a target repository says about itself in `.agentsatwork.yml` (DESIGN.md section 6), validated. */
export interface RepoConfig {
  /** Where this was read from, as shown in a problem report. */
  file: string;
  /** The stack adapter's id. Whether an adapter by that name exists is checked where adapters are known. */
  stack: string;
  /** The only place the base branch is stated (decided 2026-10-03). */
  baseBranch: string;
  /** Whether every job in this repository waits for a person before its first push. The spec may ask too. */
  approval: 'required' | 'not_required';
  /**
   * `timeoutMin` is how long any one of the repository's commands may run, the migration commands
   * included, before it is killed and its gate fails (decided 2026-10-03). `wholeSuiteInSession`
   * says whether the engineer runs the whole test suite once before it finishes a session, besides
   * the tests for what it changed (decided 2026-11-22); the build gate runs it either way.
   */
  commands: { build: string; test: string; testFiles: string; timeoutMin: number; wholeSuiteInSession: boolean };
  /**
   * Which changed files are tests, as path patterns (decided 2026-11-23): the proof undoes every
   * other changed file and runs these with `commands.testFiles`, whose `{files}` is filled with them.
   */
  testPaths: string[];
  /** The migration step's two commands, absent when the repository says the step is off. */
  migrations?: { check: string; add: string };
  /**
   * How the coverage gate measures (decided 2026-11-06): a command that runs the tests with coverage
   * and writes a report at `report`, in the format named. Absent when the repository says it cannot
   * measure, and then the gate does not run, whatever the teampack says.
   */
  coverage?: { command: string; report: string; format: CoverageFormat };
  protectedPaths: string[];
  humanMergePaths: string[];
  /**
   * Where the names of the checks a pull request must pass come from (decided 2026-10-03): the
   * branch ruleset on the code host, or the list written here. The file says which, in words.
   */
  requiredChecks: { source: 'ruleset' } | { source: 'list'; names: string[] };
  autoMergeLabel: string;
  isolation: 'host' | 'container';
  /**
   * With `isolation: container`, the image the job's sessions and commands run in (decided
   * 2026-11-18): the repository's toolchain and the agent tools. Written only then.
   */
  containerImage?: string;
  /**
   * The slow-suite check after a merge (decided 2026-11-21): the CI step that runs the tests, by its
   * name in the workflow, and the limits it is held to. Optional, unlike every other key: without it
   * the check does not run for this repository. Once written, every key in it is required.
   */
  slowTests?: SlowTests;
}

export interface SlowTests {
  /** The name of the workflow step that runs the tests, exactly as the workflow writes it. */
  step: string;
  /** Over this the step is always slow. */
  ceilingSeconds: number;
  /** Slow when this many percent over the median of the earlier runs... */
  trendPercent: number;
  /** ...and at least this many seconds over it. */
  minRiseSeconds: number;
  /** When more steps than this cross only their trend in one merge, none of those is filed. */
  maxTrendFindings: number;
}

/** The one name the file has, at the root of the repository. */
export const REPO_CONFIG_FILE = '.agentsatwork.yml';

const TOP_LEVEL = [
  'stack',
  'base_branch',
  'approval',
  'commands',
  'test_paths',
  'migrations',
  'coverage',
  'protected_paths',
  'human_merge_paths',
  'required_checks',
  'auto_merge_label',
  'isolation',
] as const;

/**
 * Validate the text of a `.agentsatwork.yml`, as strictly as the runtime config: every key must be
 * written (decided 2026-10-03), an unknown key is refused, and every problem is reported at once.
 * A list may be empty but must be present.
 */
export function parseRepoConfig(text: string, file: string): RepoConfig {
  const reader = new Reader(text);
  const root = reader.root;
  if (!root) throw new ConfigError(file, reader.problems);

  // The values after `??` are never used: a missing or wrong key is a reported problem, and any
  // problem throws below. They only let validation carry on and report everything at once.
  root.must(...TOP_LEVEL);
  const config: RepoConfig = {
    file,
    stack: filled(root, 'stack'),
    baseBranch: filled(root, 'base_branch'),
    approval: root.oneOf('approval', ['required', 'not_required']) ?? 'required',
    commands: commands(root),
    testPaths: testPaths(root),
    protectedPaths: list(root, 'protected_paths'),
    humanMergePaths: list(root, 'human_merge_paths'),
    requiredChecks: requiredChecks(root),
    autoMergeLabel: filled(root, 'auto_merge_label'),
    isolation: root.oneOf('isolation', ['host', 'container']) ?? 'host',
  };
  const migrationCommands = migrations(root);
  if (migrationCommands) config.migrations = migrationCommands;
  const measuring = coverage(root);
  if (measuring) config.coverage = measuring;
  if (config.isolation === 'container') {
    root.must('container_image');
    const image = filled(root, 'container_image');
    if (image !== '') config.containerImage = image;
  } else if (root.has('container_image')) {
    root.problem('container_image', 'is only written with isolation: container');
    root.string('container_image');
  }

  const slow = slowTests(root);
  if (slow) config.slowTests = slow;

  root.done([...TOP_LEVEL, 'container_image', 'slow_tests']);
  if (reader.problems.length > 0) throw new ConfigError(file, reader.problems);
  return config;
}

const SLOW_TESTS_KEYS = ['step', 'ceiling_seconds', 'trend_percent', 'min_rise_seconds', 'max_trend_findings'] as const;

/** The slow-suite check's block (decided 2026-11-21): optional, and complete once written. */
function slowTests(root: Section): SlowTests | undefined {
  if (!root.has('slow_tests')) return undefined;
  const section = root.section('slow_tests');
  if (!section) return undefined;
  section.must(...SLOW_TESTS_KEYS);
  const slow: SlowTests = {
    step: filled(section, 'step'),
    ceilingSeconds: section.integer('ceiling_seconds', { min: 1 }) ?? 0,
    trendPercent: section.integer('trend_percent', { min: 1 }) ?? 0,
    minRiseSeconds: section.integer('min_rise_seconds', { min: 0 }) ?? 0,
    maxTrendFindings: section.integer('max_trend_findings', { min: 0 }) ?? 0,
  };
  section.done([...SLOW_TESTS_KEYS]);
  return slow;
}

/** Text that says something: an empty value is as good as a missing one, and is refused the same way. */
function filled(section: Section, key: string): string {
  const value = section.string(key);
  if (value !== undefined && value.trim() === '') section.problem(key, 'must not be empty');
  return value ?? '';
}

/** Where the proof's command is told which test files to run (decided 2026-11-23). */
export const FILES_PLACEHOLDER = '{files}';

function commands(root: Section): RepoConfig['commands'] {
  const section = root.section('commands');
  if (!section) return { build: '', test: '', testFiles: '', timeoutMin: 1, wholeSuiteInSession: false };
  section.must('build', 'test', 'test_files', 'timeout_min', 'whole_suite_in_session');
  // The migration commands moved to their own section, which can also say the step is off.
  for (const moved of ['migration_check', 'migration_add']) {
    if (!section.has(moved)) continue;
    section.problem(moved, `belongs under migrations, as ${moved.replace('migration_', '')}`);
    section.string(moved);
  }
  const result = {
    build: filled(section, 'build'),
    test: filled(section, 'test'),
    testFiles: filled(section, 'test_files'),
    timeoutMin: section.integer('timeout_min', { min: 1 }) ?? 1,
    wholeSuiteInSession: section.boolean('whole_suite_in_session') ?? false,
  };
  if (result.testFiles.trim() !== '' && !result.testFiles.includes(FILES_PLACEHOLDER)) {
    section.problem('test_files', `must say where the test files go, with ${FILES_PLACEHOLDER}`);
  }
  section.done(['build', 'test', 'test_files', 'timeout_min', 'whole_suite_in_session']);
  return result;
}

/**
 * The patterns that tell a test file from code (decided 2026-11-23): at least one, since without
 * them every changed file would count as code and the proof would undo the new tests too.
 */
function testPaths(root: Section): string[] {
  const patterns = list(root, 'test_paths');
  if (root.has('test_paths') && patterns.length === 0) root.problem('test_paths', 'list at least one pattern');
  return patterns;
}

/**
 * The migration step is written out like an optional feature of the runtime config: the section is
 * required and says `enabled: true` or `enabled: false`. When it is on, both commands are required.
 * When it is off they may be left out, and any that are written are still checked.
 */
function migrations(root: Section): RepoConfig['migrations'] {
  const section = root.section('migrations');
  if (!section) return undefined;
  section.must('enabled');
  const enabled = section.boolean('enabled') === true;
  if (enabled) section.must('check', 'add');
  const result = { check: filled(section, 'check'), add: filled(section, 'add') };
  section.done(['enabled', 'check', 'add']);
  return enabled ? result : undefined;
}

/**
 * The coverage measurement is written like the migration step (decided 2026-11-06): `enabled: false`,
 * or `enabled: true` with the command, the report it writes, and the report's format.
 */
function coverage(root: Section): RepoConfig['coverage'] {
  const section = root.section('coverage');
  if (!section) return undefined;
  section.must('enabled');
  const enabled = section.boolean('enabled') === true;
  if (enabled) section.must('command', 'report', 'format');
  const result = {
    command: filled(section, 'command'),
    report: filled(section, 'report'),
    format: section.oneOf('format', ['lcov', 'cobertura']) ?? 'lcov',
  };
  if (section.has('report') && (isAbsolute(result.report) || normalize(result.report).startsWith('..'))) section.problem('report', 'must be a path inside the repository, relative to its root');
  section.done(['enabled', 'command', 'report', 'format']);
  return enabled ? result : undefined;
}

/**
 * The source is written, never implied: an empty list does not quietly mean "ask the code host".
 * With `source: list` the names are required, and at least one, since an empty set of required
 * checks never means merge anything (safety invariant 7). With `source: ruleset` there are none to write.
 */
function requiredChecks(root: Section): RepoConfig['requiredChecks'] {
  const section = root.section('required_checks');
  if (!section) return { source: 'ruleset' };
  section.must('source');
  const source = section.oneOf('source', ['ruleset', 'list']);
  let result: RepoConfig['requiredChecks'] = { source: 'ruleset' };
  if (source === 'list') {
    section.must('names');
    const names = list(section, 'names');
    if (section.has('names') && names.length === 0) section.problem('names', 'list at least one check');
    result = { source, names };
  } else if (section.has('names')) {
    section.problem('names', 'is only written with source: list');
    section.stringList('names');
  }
  section.done(['source', 'names']);
  return result;
}

/** A list that must be present and may be empty. An entry may not be empty, nor written twice. */
function list(section: Section, key: string): string[] {
  const entries = section.stringList(key) ?? [];
  const unique = [...new Set(entries)];
  if (entries.some((entry) => entry.trim() === '')) section.problem(key, 'an entry must not be empty');
  for (const entry of unique) {
    if (entries.indexOf(entry) !== entries.lastIndexOf(entry)) section.problem(key, `${entry} is listed twice`);
  }
  return unique;
}

/**
 * The file is read from the repository's default branch and nowhere else (decided 2026-10-03): the
 * base branch is stated in the file, so the file cannot come from the base branch. A copy on any
 * other branch is ignored.
 */
export class RepoConfigNotFoundError extends Error {
  constructor(repo: string, defaultBranch: string) {
    super(
      `no ${REPO_CONFIG_FILE} at the root of ${repo} on its default branch, ${defaultBranch}. ` +
        'Every target repository states its stack, base branch, and commands there.',
    );
  }
}
