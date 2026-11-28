import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createScheduler, type EffectExecutor } from '../../src/runtime/effects/worker.js';
import type { PendingEffect } from '../../src/runtime/store/job-store.js';
import { Scenario } from '../support/scenario.js';

/** An effect executor a test holds open: each effect waits until the test lets it end. */
function held(): { execute: EffectExecutor; started: PendingEffect[]; finish(jobId: string): void; fail(jobId: string): void } {
  const started: PendingEffect[] = [];
  const waiting = new Map<string, { resolve: () => void; reject: (error: Error) => void }>();
  return {
    started,
    execute: (effect) =>
      new Promise((resolve, reject) => {
        started.push(effect);
        waiting.set(effect.jobId, { resolve: () => resolve({ held: true }), reject });
      }),
    finish: (jobId) => waiting.get(jobId)!.resolve(),
    fail: (jobId) => waiting.get(jobId)!.reject(new Error('the disk is full')),
  };
}

const executedKinds = async (scenario: Scenario, jobId: string) =>
  (await scenario.store.ledger(jobId)).filter((entry) => entry.kind === 'EffectExecuted').map((entry) => entry.detail.kind);

describe('the scheduler', () => {
  let scenario: Scenario;
  const create = () => scenario.store.create({ specHash: null, repo: 'acme/api', flow: 'brownfield', autoMerge: true, approvalRequired: false });

  beforeEach(async () => {
    scenario = await Scenario.start();
  });
  afterEach(() => scenario.close());

  it('runs the work of several jobs at once, up to the cap, oldest first', async () => {
    const work = held();
    const scheduler = createScheduler(scenario.store, work.execute, 2);
    const first = await create();
    scenario.advance(1000);
    const second = await create();
    scenario.advance(1000);
    const third = await create();

    expect(await scheduler.dispatch()).toBe(2);
    expect(scheduler.busy()).toEqual([first.id, second.id]);
    // No room: the third job waits, and a second pass starts nothing twice.
    expect(await scheduler.dispatch()).toBe(0);
    expect(work.started.map((effect) => effect.jobId)).toEqual([first.id, second.id]);

    work.finish(first.id);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(scheduler.busy()).toEqual([second.id]);
    expect(await scheduler.dispatch()).toBe(1);
    expect(scheduler.busy()).toEqual([second.id, third.id]);

    work.finish(second.id);
    work.finish(third.id);
    await scheduler.idle();
    expect(scheduler.busy()).toEqual([]);
    for (const job of [first, second, third]) expect(await executedKinds(scenario, job.id)).toEqual(['preflight']);
  });

  it('never runs two effects of one job at the same time', async () => {
    const work = held();
    const scheduler = createScheduler(scenario.store, work.execute, 5);
    const job = await create();
    await scheduler.dispatch();
    // The job moves on while its first effect is still running, which queues its next one.
    await scenario.store.apply(job.id, { type: 'PreflightPassed' });

    expect(await scheduler.dispatch()).toBe(0);
    expect(work.started.map((effect) => effect.spec.kind)).toEqual(['preflight']);

    work.finish(job.id);
    await scheduler.idle();
    expect(await scheduler.dispatch()).toBe(1);
    expect(work.started.map((effect) => effect.spec.kind)).toEqual(['preflight', 'prepare-worktree']);
    work.finish(job.id);
    await scheduler.idle();
  });

  it('settles a failed effect for retry, and frees the place it held', async () => {
    const work = held();
    const scheduler = createScheduler(scenario.store, work.execute, 1);
    const job = await create();
    await scheduler.dispatch();
    work.fail(job.id);
    await scheduler.idle();

    expect(scheduler.busy()).toEqual([]);
    const failed = (await scenario.store.ledger(job.id)).find((entry) => entry.kind === 'EffectFailed')!;
    expect(failed.detail).toMatchObject({ kind: 'preflight', error: 'the disk is full', attempts: 1, exhausted: false });
    // Backoff: it is not due again at once.
    expect(await scheduler.dispatch()).toBe(0);
  });
});
