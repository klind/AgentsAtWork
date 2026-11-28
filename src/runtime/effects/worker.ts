import type { JobStore, PendingEffect } from '../store/job-store.js';

/** Performs one outward action. Throwing means it failed and may be retried, so it must be idempotent. */
export type EffectExecutor = (effect: PendingEffect) => Promise<Record<string, unknown> | void>;

/** Dry run: every outward write is logged, not executed (safety invariant 3). */
export const dryRunExecutor: EffectExecutor = async () => ({ dryRun: true });

/**
 * Runs the effects of several jobs at the same time (DESIGN.md section 8): at most `maxJobs` jobs
 * have work under way at any moment, and one job never has two effects running, so its steps stay
 * in order. A job that is only waiting, for CI or for a person, holds no place.
 */
export interface Scheduler {
  /** Start every due effect there is room for, oldest first. Does not wait for them. Answers how many it started. */
  dispatch(): Promise<number>;
  /** Resolves once nothing that was started is still running. */
  idle(): Promise<void>;
  /** The ids of the jobs with work under way right now. */
  busy(): string[];
}

export function createScheduler(store: JobStore, execute: EffectExecutor, maxJobs: number, onError: (error: unknown) => void = () => {}): Scheduler {
  const running = new Map<string, Promise<void>>();

  const run = async (effect: PendingEffect): Promise<void> => {
    try {
      const detail = await execute(effect);
      await store.effectSucceeded(effect, detail ?? {});
    } catch (error) {
      await store.effectFailed(effect, error);
    }
  };

  return {
    async dispatch() {
      let started = 0;
      for (const effect of await store.pendingEffects()) {
        if (running.has(effect.jobId)) continue;
        if (running.size >= maxJobs) break;
        // The store itself failing is not the effect's failure: it is reported, and the effect stays due.
        const work = run(effect)
          .catch(onError)
          .finally(() => running.delete(effect.jobId));
        running.set(effect.jobId, work);
        started += 1;
      }
      return started;
    },
    async idle() {
      while (running.size > 0) await Promise.all(running.values());
    },
    busy: () => [...running.keys()],
  };
}

/** Execute every effect that is due, once each, one after the other. Returns how many were attempted. */
export async function drainEffects(store: JobStore, execute: EffectExecutor): Promise<number> {
  const due = await store.pendingEffects();
  for (const effect of due) {
    try {
      const detail = await execute(effect);
      await store.effectSucceeded(effect, detail ?? {});
    } catch (error) {
      await store.effectFailed(effect, error);
    }
  }
  return due.length;
}
