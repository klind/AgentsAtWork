import type { EffectSpec } from '../../src/runtime/machine/effects.js';
import type { JobEvent } from '../../src/runtime/machine/events.js';
import type { JobSnapshot } from '../../src/runtime/machine/job.js';
import { transition } from '../../src/runtime/machine/machine.js';
import { DEFAULT_POLICY, zeroCounters, type Policy } from '../../src/runtime/machine/policy.js';
import type { State } from '../../src/runtime/machine/states.js';

export function newJob(overrides: Partial<JobSnapshot> = {}): JobSnapshot {
  return {
    state: 'Received',
    flow: 'brownfield',
    autoMerge: true,
    approvalRequired: false,
    counters: zeroCounters(),
    published: false,
    coverageDone: false,
    rebased: false,
    resumeState: null,
    stateBeforeQuestion: null,
    awaitingReviewers: false,
    takenOver: false,
    wholeReviewed: false,
    wholeProved: false,
    reason: null,
    ...overrides,
  };
}

export interface Drive {
  job: JobSnapshot;
  /** Every state visited, starting with the initial one. */
  path: State[];
  /** Effects of the last accepted transition. */
  effects: EffectSpec[];
}

/** Feed events to the pure machine in order. An ignored event fails the test, naming the reason. */
export function drive(start: JobSnapshot, events: JobEvent[], policy: Policy = DEFAULT_POLICY): Drive {
  let job = start;
  let effects: EffectSpec[] = [];
  const path: State[] = [start.state];
  for (const event of events) {
    const result = transition(job, event, policy);
    if (!result.accepted) throw new Error(`${event.type} ignored in ${job.state}: ${result.why}`);
    job = result.job;
    effects = result.effects;
    path.push(job.state);
  }
  return { job, path, effects };
}

export function repeat<T>(times: number, items: T[]): T[] {
  return Array.from({ length: times }, () => items).flat();
}

/** Events that take a brownfield job from `Received` to `Reviewing`. */
export const TO_REVIEWING: JobEvent[] = [
  { type: 'PreflightPassed' },
  { type: 'WorktreeReady', approval: 'not_required' },
  { type: 'ImplementationCompleted' },
  { type: 'BuildPassed' },
  { type: 'MigrationNotApplicable' },
];

/** Events that take a brownfield job from `Received` to `AwaitingCi`. */
export const TO_AWAITING_CI: JobEvent[] = [
  ...TO_REVIEWING,
  { type: 'ReviewRoundCompleted', fixable: 0 },
  { type: 'ProofSettled', result: 'nothing-to-check' },
  { type: 'PullRequestOpened' },
];
