import { describe, expect, it } from 'vitest';
import type { CiJob, CiRun } from '../../src/adapters/forge/forge.js';
import type { FailedTest } from '../../src/adapters/stack/failed-tests.js';
import { baseFixed, judge, lookAtBase, waitedOnBase, type FailedOnBase } from '../../src/runtime/pull-request/red-base.js';
import type { LedgerEntry } from '../../src/runtime/store/job-store.js';
import { fakeCi, type CiState } from '../support/ci.js';

let ids = 1;
const run = (fields: Partial<CiRun> = {}): CiRun => {
  const id = ids++;
  return { id, workflow: 'ci', event: 'push', headBranch: 'main', headSha: 'm1', attempt: 1, status: 'completed', conclusion: 'failure', createdAt: '2026-11-22T10:00:00Z', url: `https://ci/runs/${id}`, ...fields };
};
const job = (name: string, conclusion: string | null, fields: Partial<CiJob> = {}): CiJob => {
  const id = ids++;
  return { id, name, status: 'completed', conclusion, url: `https://ci/jobs/${id}`, steps: [], ...fields };
};
/** Reads one failed test from each `FAIL <name>` line, as a stack adapter would. */
const read = (log: string): FailedTest[] => [...log.matchAll(/^FAIL (.+)$/gm)].map((match) => ({ name: match[1]!, output: '' }));

describe('looking at the base branch', () => {
  it("says so when the base has no run of the commit, or one still going", async () => {
    const state: CiState = { runs: [run({ headSha: 'other' })], jobs: {} };
    expect(await lookAtBase(fakeCi(state), 'acme/api', 'main', 'm1aaaaaaaaaaaaaa', read)).toEqual({ kind: 'none', why: 'main has no CI run of m1aaaaaaaaaa, the commit of main the branch contains' });

    state.runs.push(run({ headSha: 'm1', status: 'in_progress', conclusion: null }), run({ headSha: 'm1', workflow: 'lint' }));
    expect(await lookAtBase(fakeCi(state), 'acme/api', 'main', 'm1', read)).toMatchObject({ kind: 'pending', why: 'ci on main for m1 has not ended' });
  });

  it('names each failed or timed-out job with its tests, and passes over runs that succeeded or were cancelled', async () => {
    const red = run({ workflow: 'ci' });
    const green = run({ workflow: 'lint', conclusion: 'success' });
    const cancelled = run({ workflow: 'e2e', conclusion: 'cancelled' });
    const test = job('test', 'failure');
    const slow = job('slow', 'timed_out', { url: '' });
    const state: CiState = {
      runs: [red, green, cancelled, run({ headBranch: 'feature', headSha: 'm1' }), run({ event: 'pull_request', headSha: 'm1' })],
      jobs: { [`${red.id}:1`]: [test, slow, job('build', 'success')], [`${green.id}:1`]: [job('lint', 'failure')], [`${cancelled.id}:1`]: [job('e2e', 'failure')] },
      logs: { [test.id]: 'FAIL a > one\nFAIL a > two\n' },
    };
    expect(await lookAtBase(fakeCi(state), 'acme/api', 'main', 'm1', read)).toEqual({
      kind: 'ran',
      failed: [
        { workflow: 'ci', job: 'test', url: test.url, tests: ['a > one', 'a > two'] },
        // A job with no address of its own is shown by its run's.
        { workflow: 'ci', job: 'slow', url: red.url, tests: [] },
      ],
    });
  });
});

describe('judging whether the base is to blame', () => {
  const base: FailedOnBase[] = [
    { workflow: 'ci', job: 'test', url: 'u1', tests: ['a > one', 'a > two'] },
    { workflow: 'ci', job: 'e2e', url: 'u2', tests: ['e > flow'] },
  ];

  it('blames the base only when every failed test fails there too, and names the base jobs that failed them', () => {
    expect(judge('main', [{ check: 'test', tests: ['a > one'] }, { check: 'unit', tests: ['a > two', 'a > one'] }], base)).toEqual({
      red: true,
      tests: ['a > one', 'a > two'],
      blocking: [{ workflow: 'ci', job: 'test', url: 'u1' }],
    });
  });

  it("runs the job's own fix when one test passes on the base, naming the ones that do not", () => {
    expect(judge('main', [{ check: 'test', tests: ['a > one', 'b > mine'] }], base)).toEqual({ red: false, why: '1 of the 2 failed tests pass on main', alsoOnBase: ['a > one'] });
    expect(judge('main', [{ check: 'test', tests: ['b > mine'] }], base)).toEqual({ red: false, why: '1 of the 1 failed test passes on main', alsoOnBase: [] });
  });

  it('cannot compare a check whose log names no test, or that has no log', () => {
    expect(judge('main', [{ check: 'test', tests: ['a > one'] }, { check: 'lint', tests: [] }, { check: 'build', tests: null }], base)).toEqual({
      red: false,
      why: 'the log of lint, build names no failed test, so it cannot be compared with main',
      alsoOnBase: ['a > one'],
    });
  });

  it('cannot blame a base that failed no test', () => {
    expect(judge('main', [{ check: 'test', tests: ['a > one'] }], [])).toMatchObject({ red: false, alsoOnBase: [] });
  });
});

describe('telling when the base is fixed', () => {
  const blocking = [{ workflow: 'ci', job: 'test', url: 'u1' }];
  /** Commits on main in order: m1 is the red one the job's branch contains. */
  const order = ['m0', 'm1', 'm2', 'm3'];
  const contains = (ancestor: string, commit: string) => order.indexOf(commit) >= order.indexOf(ancestor);

  it('waits for a newer ended run of the workflow, and a run again of the red commit is no fix', async () => {
    const again = run({ headSha: 'm1', conclusion: 'success', createdAt: '2026-11-22T11:00:00Z' });
    const going = run({ headSha: 'm2', status: 'in_progress', conclusion: null, createdAt: '2026-11-22T12:00:00Z' });
    const older = run({ headSha: 'm0', conclusion: 'success', createdAt: '2026-11-22T09:00:00Z' });
    const state: CiState = { runs: [again, going, older], jobs: { [`${again.id}:1`]: [job('test', 'success')], [`${older.id}:1`]: [job('test', 'success')] }, contains };
    expect(await baseFixed(fakeCi(state), 'acme/api', 'main', 'm1', blocking)).toEqual({ fixed: false, why: 'no run of ci on main after m1 has ended' });
  });

  it('waits while the newest run after it still fails that job, whatever its other jobs do', async () => {
    const red = run({ headSha: 'm2', createdAt: '2026-11-22T12:00:00Z' });
    const state: CiState = { runs: [red], jobs: { [`${red.id}:1`]: [job('test', 'failure'), job('build', 'success')] }, contains };
    expect(await baseFixed(fakeCi(state), 'acme/api', 'main', 'm1', blocking)).toEqual({ fixed: false, why: 'ci / test has not passed on main since m1' });
  });

  it('is fixed once the newest ended run after it passes that job, even with another job red', async () => {
    const red = run({ headSha: 'm2', createdAt: '2026-11-22T12:00:00Z' });
    const fixedRun = run({ headSha: 'm3', conclusion: 'failure', createdAt: '2026-11-22T13:00:00Z' });
    const passedJob = job('test', 'success');
    const cancelled = run({ headSha: 'm3', conclusion: 'cancelled', createdAt: '2026-11-22T14:00:00Z' });
    const state: CiState = { runs: [red, fixedRun, cancelled], jobs: { [`${red.id}:1`]: [job('test', 'failure')], [`${fixedRun.id}:1`]: [passedJob, job('e2e', 'failure')] }, contains };
    expect(await baseFixed(fakeCi(state), 'acme/api', 'main', 'm1', blocking)).toEqual({ fixed: true, passed: [{ ...blocking[0], passedUrl: passedJob.url }] });
  });
});

describe('the time spent waiting on the base', () => {
  let seq = 0;
  const entry = (at: string, to: LedgerEntry['to'], kind: LedgerEntry['kind'] = 'Transition'): LedgerEntry => ({ seq: ++seq, at, kind, eventType: null, from: null, to, detail: {} });
  const minutes = (count: number) => count * 60_000;

  it('adds up the time in CheckingBase and WaitingOnBase, from the budget start on, and up to now while it still waits', () => {
    const ledger = [
      entry('2026-11-22T10:00:00Z', 'Received', 'JobReceived'),
      entry('2026-11-22T10:10:00Z', 'CheckingBase'),
      entry('2026-11-22T10:12:00Z', 'WaitingOnBase'),
      entry('2026-11-22T10:40:00Z', 'AwaitingCi'),
      // Not a change of state.
      entry('2026-11-22T10:45:00Z', null, 'EffectExecuted'),
      entry('2026-11-22T11:00:00Z', 'CheckingBase'),
      entry('2026-11-22T11:05:00Z', 'WaitingOnBase'),
    ];
    const now = new Date('2026-11-22T11:20:00Z');
    expect(waitedOnBase(ledger, '2026-11-22T10:00:00Z', now)).toBe(minutes(30 + 20));
    // A wait that began before the budget start counts only from it.
    expect(waitedOnBase(ledger, '2026-11-22T10:30:00Z', now)).toBe(minutes(10 + 20));
    expect(waitedOnBase(ledger, '2026-11-22T12:00:00Z', now)).toBe(0);
  });
});
