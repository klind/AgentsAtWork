import { describe, expect, it } from 'vitest';
import { dotnetStack } from '../../../src/adapters/stack/dotnet/dotnet.js';
import { jvmStack } from '../../../src/adapters/stack/jvm/jvm.js';
import { nodeStack } from '../../../src/adapters/stack/node/node.js';

const names = (tests: { name: string }[]) => tests.map((test) => test.name);

describe('reading which tests failed from a CI log', () => {
  it('reads Vitest, with GitHub times and terminal colors taken off, and keeps what it printed', () => {
    const log = [
      '2026-11-21T10:00:00.1234567Z  ❯ src/user.test.ts (3 tests | 1 failed) 12ms',
      '2026-11-21T10:00:00.2234567Z \u001b[31m FAIL \u001b[39m src/user.test.ts > UserService > saves profile',
      '2026-11-21T10:00:00.3234567Z AssertionError: expected 1 to be 2',
      '2026-11-21T10:00:00.4234567Z  FAIL  src/order.test.ts',
      '2026-11-21T10:00:00.5234567Z  FAIL  src/order.test.ts > totals > adds tax',
      '2026-11-21T10:00:00.6234567Z Error: timeout',
    ].join('\n');
    const found = nodeStack.failedTests(log);
    expect(names(found)).toEqual(['src/user.test.ts > UserService > saves profile', 'src/order.test.ts > totals > adds tax']);
    expect(found[0]!.output).toBe(' FAIL  src/user.test.ts > UserService > saves profile\nAssertionError: expected 1 to be 2\n FAIL  src/order.test.ts');
  });

  it('reads Jest, leaving out a suite that failed to run', () => {
    const log = ['  ● UserService › saves profile', '', '    expect(received).toBe(expected)', '  ● Test suite failed to run', '  ● adds tax'].join('\n');
    expect(names(nodeStack.failedTests(log))).toEqual(['UserService › saves profile', 'adds tax']);
  });

  it("reads Mocha's list after N failing, its name over several lines", () => {
    const log = ['  2 passing (20ms)', '  1 failing', '', '  1) UserService', '       saves profile:', '     AssertionError: expected 1 to equal 2'].join('\n');
    expect(names(nodeStack.failedTests(log))).toEqual(['UserService saves profile']);
    // A numbered line before the failing list names no test.
    expect(nodeStack.failedTests('  1) step one\n')).toEqual([]);
  });

  it("reads node's own runner, in TAP and in the spec reporter, each test once", () => {
    expect(names(nodeStack.failedTests('not ok 3 - saves profile\n  ---\nok 4 - other\n'))).toEqual(['saves profile']);
    expect(names(nodeStack.failedTests('✖ saves profile (1.25ms)\n✖ failing tests:\n✖ saves profile (1.25ms)\n'))).toEqual(['saves profile']);
  });

  it('reads dotnet test, whose names hold a dot', () => {
    const log = '  Failed MyApp.Tests.UserServiceTests.Saves_profile [12 ms]\n  Error Message:\n   Assert.Equal() Failure\n  Failed! - Failed: 1, Passed: 9\n';
    expect(names(dotnetStack.failedTests(log))).toEqual(['MyApp.Tests.UserServiceTests.Saves_profile']);
  });

  it('reads Maven Surefire, old and new, and Gradle, leaving out class and task lines', () => {
    const log = [
      '[ERROR] Tests run: 3, Failures: 1, Errors: 0, Skipped: 0, Time elapsed: 0.1 s <<< FAILURE! - in com.acme.UserServiceTest',
      '[ERROR] com.acme.UserServiceTest.savesProfile -- Time elapsed: 0.012 s <<< FAILURE!',
      '[ERROR] addsTax(com.acme.OrderTest)  Time elapsed: 0.02 s  <<< ERROR!',
      '> Task :test FAILED',
      'UserServiceTest > savesProfile() FAILED',
    ].join('\n');
    expect(names(jvmStack.failedTests(log))).toEqual(['com.acme.UserServiceTest.savesProfile', 'com.acme.OrderTest.addsTax', 'UserServiceTest > savesProfile()']);
  });

  it('names no test in a log no runner it knows wrote', () => {
    expect(nodeStack.failedTests('Error: the runner machine lost its connection\n')).toEqual([]);
    expect(dotnetStack.failedTests('Failed: 0\n')).toEqual([]);
  });
});
