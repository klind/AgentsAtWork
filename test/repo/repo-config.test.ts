import { describe, expect, it } from 'vitest';
import { ConfigError } from '../../src/runtime/config/reader.js';
import { parseRepoConfig } from '../../src/runtime/repo/repo-config.js';

const FILE = 'acme/api@main:.agentsatwork.yml';

const TEXT = `stack: node
base_branch: main
approval: not_required
commands:
  build: npm run build
  test: npm test -- --coverage
  test_files: npx vitest run {files}
  timeout_min: 30
  whole_suite_in_session: false
test_paths: ["**/*.test.ts", "test/**"]
migrations:
  enabled: true
  check: npx prisma migrate diff --exit-code
  add: npx prisma migrate dev --create-only
coverage:
  enabled: true
  command: npm test -- --coverage
  report: coverage/lcov.info
  format: lcov
protected_paths: [".github/workflows/", "CODEOWNERS"]
human_merge_paths: ["deploy/"]
required_checks: { source: ruleset }
auto_merge_label: llm-auto-merge
isolation: host
`;

/** The text above with one line replaced, or removed when \`to\` is null. */
function edited(from: string, to: string | null): string {
  const lines = TEXT.split('\n');
  const at = lines.findIndex((line) => line.includes(from));
  if (at < 0) throw new Error(`the repo config has no line containing "${from}"`);
  if (to === null) lines.splice(at, 1);
  else lines[at] = to;
  return lines.join('\n');
}

function problems(text: string): string[] {
  try {
    parseRepoConfig(text, FILE);
  } catch (error) {
    if (error instanceof ConfigError) return error.problems.map((p) => `${p.path}: ${p.message}`);
    throw error;
  }
  throw new Error('expected the repo config to be rejected');
}

describe('a complete repo config', () => {
  it('loads every key as written', () => {
    expect(parseRepoConfig(TEXT, FILE)).toEqual({
      file: FILE,
      stack: 'node',
      baseBranch: 'main',
      approval: 'not_required',
      commands: { build: 'npm run build', test: 'npm test -- --coverage', testFiles: 'npx vitest run {files}', timeoutMin: 30, wholeSuiteInSession: false },
      testPaths: ['**/*.test.ts', 'test/**'],
      migrations: { check: 'npx prisma migrate diff --exit-code', add: 'npx prisma migrate dev --create-only' },
      coverage: { command: 'npm test -- --coverage', report: 'coverage/lcov.info', format: 'lcov' },
      protectedPaths: ['.github/workflows/', 'CODEOWNERS'],
      humanMergePaths: ['deploy/'],
      requiredChecks: { source: 'ruleset' },
      autoMergeLabel: 'llm-auto-merge',
      isolation: 'host',
    });
  });

  it('has no migration commands when the repository says the step is off', () => {
    const off = TEXT.replace(/migrations:\n(  .*\n){3}/, 'migrations: { enabled: false }\n');
    expect(parseRepoConfig(off, FILE).migrations).toBeUndefined();
  });

  it('has no coverage measurement when the repository says it cannot measure', () => {
    const off = TEXT.replace(/coverage:\n(  .*\n){4}/, 'coverage: { enabled: false }\n');
    expect(parseRepoConfig(off, FILE).coverage).toBeUndefined();
  });

  it('takes a Cobertura report as well', () => {
    expect(parseRepoConfig(edited('  format:', '  format: cobertura'), FILE).coverage?.format).toBe('cobertura');
  });

  it('has no slow-suite check without slow_tests, and takes its step and limits when written', () => {
    expect(parseRepoConfig(TEXT, FILE).slowTests).toBeUndefined();
    const slow = `${TEXT}slow_tests:\n  step: Run tests\n  ceiling_seconds: 480\n  trend_percent: 25\n  min_rise_seconds: 45\n  max_trend_findings: 3\n`;
    expect(parseRepoConfig(slow, FILE).slowTests).toEqual({ step: 'Run tests', ceilingSeconds: 480, trendPercent: 25, minRiseSeconds: 45, maxTrendFindings: 3 });
  });
});

describe('a wrong repo config refuses to load', () => {
  it('has no defaults: every key left out is named', () => {
    expect(problems('stack: node\n')).toEqual([
      'base_branch: is required',
      'approval: is required',
      'commands: is required',
      'test_paths: is required',
      'migrations: is required',
      'coverage: is required',
      'protected_paths: is required',
      'human_merge_paths: is required',
      'required_checks: is required',
      'auto_merge_label: is required',
      'isolation: is required',
    ]);
  });

  it('wants both commands, and neither empty', () => {
    expect(problems(edited('  build:', null))).toEqual(['commands.build: is required']);
    expect(problems(edited('  test:', '  test: ""'))).toEqual(['commands.test: must not be empty']);
  });

  it('wants the time limit of a command written, in whole minutes, at least one', () => {
    expect(problems(edited('  timeout_min:', null))).toEqual(['commands.timeout_min: is required']);
    expect(problems(edited('  timeout_min:', '  timeout_min: 0'))).toEqual(['commands.timeout_min: must be at least 1']);
    expect(problems(edited('  timeout_min:', '  timeout_min: 1.5'))).toEqual(['commands.timeout_min: expected a whole number']);
  });

  it('wants it said whether the engineer runs the whole suite in its session, since that depends on how fast the suite is', () => {
    expect(problems(edited('  whole_suite_in_session:', null))).toEqual(['commands.whole_suite_in_session: is required']);
    expect(problems(edited('  whole_suite_in_session:', '  whole_suite_in_session: sometimes'))).toEqual(['commands.whole_suite_in_session: expected true or false']);
    expect(parseRepoConfig(edited('  whole_suite_in_session:', '  whole_suite_in_session: true'), FILE).commands.wholeSuiteInSession).toBe(true);
  });

  it('wants the command that runs given test files, with the place they go, and the patterns of the test files, for the proof', () => {
    const config = parseRepoConfig(TEXT, FILE);
    expect(config.commands.testFiles).toBe('npx vitest run {files}');
    expect(config.testPaths).toEqual(['**/*.test.ts', 'test/**']);
    expect(problems(edited('  test_files:', null))).toEqual(['commands.test_files: is required']);
    expect(problems(edited('  test_files:', '  test_files: npx vitest run'))).toEqual(['commands.test_files: must say where the test files go, with {files}']);
    expect(problems(edited('test_paths:', null))).toEqual(['test_paths: is required']);
    expect(problems(edited('test_paths:', 'test_paths: []'))).toEqual(['test_paths: list at least one pattern']);
  });

  it('wants both migration commands when the step is on', () => {
    expect(problems(edited('  add:', null))).toEqual(['migrations.add: is required']);
    expect(problems(edited('  enabled:', null))).toEqual(['migrations.enabled: is required']);
  });

  it('still checks a migration command that is written while the step is off', () => {
    expect(problems(edited('  enabled:', '  enabled: false').replace('  add: npx prisma migrate dev --create-only', '  add: 3'))).toEqual([
      'migrations.add: expected text',
    ]);
  });

  it('wants the command, the report, and its format when coverage is measured', () => {
    expect(problems(edited('  report:', null))).toEqual(['coverage.report: is required']);
    expect(problems(edited('  command: npm test -- --coverage', '  command: ""'))).toEqual(['coverage.command: must not be empty']);
    expect(problems(edited('  format:', '  format: jacoco'))).toEqual(['coverage.format: expected one of: lcov, cobertura']);
  });

  it('wants the report inside the repository', () => {
    expect(problems(edited('  report:', '  report: /tmp/lcov.info'))).toEqual(['coverage.report: must be a path inside the repository, relative to its root']);
    expect(problems(edited('  report:', '  report: ../lcov.info'))).toEqual(['coverage.report: must be a path inside the repository, relative to its root']);
  });

  it('says where a migration command belongs when it is written under commands', () => {
    expect(problems(edited('  build:', '  build: npm run build\n  migration_check: npx prisma migrate diff'))).toEqual([
      'commands.migration_check: belongs under migrations, as check',
    ]);
  });

  it('accepts only the two words for approval, and the two for isolation', () => {
    expect(problems(edited('approval:', 'approval: true'))).toEqual(['approval: expected one of: required, not_required']);
    expect(problems(edited('isolation:', 'isolation: docker'))).toEqual(['isolation: expected one of: host, container']);
  });

  it('wants the image with isolation: container, and only then', () => {
    expect(problems(edited('isolation:', 'isolation: container'))).toEqual(['container_image: is required']);
    expect(parseRepoConfig(edited('isolation:', 'isolation: container\ncontainer_image: ghcr.io/acme/node-agent:24'), FILE)).toMatchObject({
      isolation: 'container',
      containerImage: 'ghcr.io/acme/node-agent:24',
    });
    expect(problems(edited('isolation:', 'isolation: host\ncontainer_image: node:24'))).toEqual(['container_image: is only written with isolation: container']);
  });

  it('rejects an empty base branch, stack, or label', () => {
    expect(problems(edited('base_branch:', 'base_branch: ""'))).toEqual(['base_branch: must not be empty']);
    expect(problems(edited('stack:', 'stack: ""'))).toEqual(['stack: must not be empty']);
    expect(problems(edited('auto_merge_label:', 'auto_merge_label: " "'))).toEqual(['auto_merge_label: must not be empty']);
  });

  it('rejects a list that is not a list of text, an empty entry, and a repeated one', () => {
    expect(problems(edited('protected_paths:', 'protected_paths: deploy'))).toEqual(['protected_paths: expected a list of text values']);
    expect(problems(edited('human_merge_paths:', 'human_merge_paths: [""]'))).toEqual(['human_merge_paths: an entry must not be empty']);
    expect(problems(edited('human_merge_paths:', 'human_merge_paths: ["deploy/", "deploy/"]'))).toEqual([
      'human_merge_paths: deploy/ is listed twice',
    ]);
  });

  it('takes the required checks from the list when the file says so', () => {
    const listed = edited('required_checks:', 'required_checks: { source: list, names: [build, test] }');
    expect(parseRepoConfig(listed, FILE).requiredChecks).toEqual({ source: 'list', names: ['build', 'test'] });
  });

  it('wants the source of the required checks in words: an empty list means nothing', () => {
    expect(problems(edited('required_checks:', 'required_checks: []'))).toEqual(['required_checks: expected a mapping']);
    expect(problems(edited('required_checks:', 'required_checks: {}'))).toEqual(['required_checks.source: is required']);
    expect(problems(edited('required_checks:', 'required_checks: { source: github }'))).toEqual([
      'required_checks.source: expected one of: ruleset, list',
    ]);
  });

  it('wants at least one name with source list, and none with source ruleset', () => {
    expect(problems(edited('required_checks:', 'required_checks: { source: list }'))).toEqual(['required_checks.names: is required']);
    expect(problems(edited('required_checks:', 'required_checks: { source: list, names: [] }'))).toEqual([
      'required_checks.names: list at least one check',
    ]);
    expect(problems(edited('required_checks:', 'required_checks: { source: ruleset, names: [build] }'))).toEqual([
      'required_checks.names: is only written with source: list',
    ]);
  });

  it('wants every key of slow_tests once the block is written, with an empty step and a ceiling of zero refused', () => {
    expect(problems(`${TEXT}slow_tests:\n  step: Test\n`)).toEqual([
      'slow_tests.ceiling_seconds: is required',
      'slow_tests.trend_percent: is required',
      'slow_tests.min_rise_seconds: is required',
      'slow_tests.max_trend_findings: is required',
    ]);
    expect(problems(`${TEXT}slow_tests: { step: "", ceiling_seconds: 0, trend_percent: 25, min_rise_seconds: 45, max_trend_findings: 3, trend: 2 }\n`)).toEqual([
      'slow_tests.step: must not be empty',
      'slow_tests.ceiling_seconds: must be at least 1',
      expect.stringMatching(/^slow_tests\.trend: unknown setting/),
    ]);
  });

  it('rejects a misspelled key and says what was probably meant', () => {
    expect(problems(edited('base_branch:', 'base_branh: main'))).toEqual([
      'base_branch: is required',
      'base_branh: unknown setting. Did you mean "base_branch"?',
    ]);
  });
});
