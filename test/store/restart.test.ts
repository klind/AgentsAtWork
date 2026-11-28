import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_POLICY } from '../../src/runtime/machine/policy.js';
import { JobStore, RuntimeStopping } from '../../src/runtime/store/job-store.js';
import { SPEC, Scenario } from '../support/scenario.js';

/**
 * An orderly stop of the runtime (decided by Kristian on 2026-11-28): from the moment it begins, no
 * job moves, and a session that ends is kept open and marked as cut off by the stop. The next start,
 * a new store on the same database, resumes it without using the job's session recoveries.
 */
let scenario: Scenario;
let before: JobStore;
let after: JobStore;
const silent = { info: () => {}, error: () => {} };
const TRANSCRIPT = '/srv/aaw/jobs/x/logs/plan-1.jsonl';

beforeEach(async () => {
  scenario = await Scenario.start();
  before = new JobStore(scenario.db, DEFAULT_POLICY, { logger: silent });
  after = new JobStore(scenario.db, DEFAULT_POLICY, { logger: silent });
});

afterEach(async () => {
  await scenario.close();
});

/** A job in Implementing with its plan session running, as at the moment the stop begins. */
async function running() {
  const job = await before.create(SPEC);
  await before.apply(job.id, { type: 'PreflightPassed' });
  await before.apply(job.id, { type: 'WorktreeReady', approval: 'not_required' });
  await before.sessionStarted({ jobId: job.id, label: 'plan', role: 'engineer', harness: 'claude-code', sessionId: 's-1', transcriptPath: TRANSCRIPT });
  return job;
}

const killed = { isError: true, errorKind: 'other' as const, resultText: 'claude ended without a result (exited, exit code 143)', turns: 0, sessionId: 's-1' };

describe('an orderly stop', () => {
  it('moves no job once it has begun, and keeps a session that ends open, marked as stopped', async () => {
    const job = await running();
    before.beginStop();

    await before.sessionBooked(TRANSCRIPT, killed as never);
    await expect(before.apply(job.id, { type: 'Fault', reason: 'the plan session failed' })).rejects.toBeInstanceOf(RuntimeStopping);
    const [effect] = await before.pendingEffects();
    await before.effectFailed(effect!, new Error('exit code 143'));

    expect((await after.get(job.id)).state).toBe('Implementing');
    expect((await after.sessions(job.id))[0]).toMatchObject({ endedAt: null, errorKind: 'stopped' });
    expect((await after.pendingEffects())[0]).toMatchObject({ id: effect!.id, attempts: 0 });
  });

  it('is resumed at the next start without using the job\'s session recoveries', async () => {
    const job = await running();
    before.beginStop();
    await before.sessionBooked(TRANSCRIPT, killed as never);

    expect(await after.recoverInterrupted()).toEqual([job.id]);
    const resumed = await after.get(job.id);
    expect(resumed).toMatchObject({ state: 'Implementing', counters: { session_recoveries: 0 } });
    expect((await after.pendingEffects()).map((effect) => effect.spec)).toContainEqual({ kind: 'recover-session', mode: 'resume-or-restart' });
    expect((await after.sessions(job.id))[0]).toMatchObject({ errorKind: 'stopped', isError: true });
    expect((await after.ledger(job.id)).some((entry) => JSON.stringify(entry).includes('the runtime was restarted while a session was running'))).toBe(true);
  });

  it('leaves a crash as it was: a session nobody closed uses a recovery', async () => {
    const job = await running();
    // No stop began: the runtime died, and the session was never booked.
    expect(await after.recoverInterrupted()).toEqual([job.id]);
    expect(await after.get(job.id)).toMatchObject({ state: 'Implementing', counters: { session_recoveries: 1 } });
    expect((await after.sessions(job.id))[0]).toMatchObject({ errorKind: 'interrupted' });
  });
});
