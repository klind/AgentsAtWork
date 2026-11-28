import type { Flow } from './job.js';

/** Loop counters the machine owns. Each has a cap of the same name in the teampack's `caps`. */
export const COUNTERS = [
  'build_repairs',
  'migrations',
  'review_rounds',
  'coverage_topups',
  // Sessions that make the new tests fail with the change undone (decided 2026-11-23).
  'proof_fixes',
  'ci_fixes',
  'human_review_rounds',
  'question_rounds',
  'conflict_resolutions',
  'session_recoveries',
  'merge_queue_evictions',
] as const;

export type Counter = (typeof COUNTERS)[number];

export type Counters = Record<Counter, number>;

export function zeroCounters(): Counters {
  return {
    build_repairs: 0,
    migrations: 0,
    review_rounds: 0,
    coverage_topups: 0,
    proof_fixes: 0,
    ci_fixes: 0,
    human_review_rounds: 0,
    question_rounds: 0,
    conflict_resolutions: 0,
    session_recoveries: 0,
    merge_queue_evictions: 0,
  };
}

/** What the adopter may tune. The state machine itself is never theirs to change. */
export interface Policy {
  /** How many times each loop body may run before the job parks. */
  caps: Counters;
  /** Which flows run the coverage gate after review converges. */
  coverageGate: Record<Flow, boolean>;
}

/**
 * The numbers the machine's tests run with, and the ones the example teampack ships. The runtime never
 * reads this: its policy comes from `teampack.yaml`, which must state every cap (decided 2026-10-03).
 */
export const DEFAULT_POLICY: Policy = {
  caps: {
    build_repairs: 10,
    migrations: 3,
    review_rounds: 10,
    coverage_topups: 3,
    proof_fixes: 3,
    ci_fixes: 4,
    human_review_rounds: 3,
    question_rounds: 10,
    conflict_resolutions: 2,
    session_recoveries: 1,
    merge_queue_evictions: 3,
  },
  coverageGate: { greenfield: true, brownfield: false },
};
