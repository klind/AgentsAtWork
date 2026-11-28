import type { Check } from '../../adapters/forge/forge.js';

/** The words a code host uses for a check that ended badly. The earlier pipeline's list. */
const FAILED = ['FAILURE', 'ERROR', 'CANCELLED', 'TIMED_OUT'];

/**
 * The required checks that are red. Only these start a CI fix (decided 2026-10-04): a red check
 * nobody requires costs no session and blocks nothing. A required check that has not reported yet
 * is not red; it is waited for.
 */
export function failedRequired(required: readonly string[], checks: readonly Check[]): Check[] {
  return checks.filter((check) => required.includes(check.name) && FAILED.includes(check.status));
}

/** The words for a check that has not ended yet: waiting to start, or running. */
const UNFINISHED = ['PENDING', 'EXPECTED', 'QUEUED', 'IN_PROGRESS', 'WAITING', 'REQUESTED'];

/**
 * Whether every required check has reported and ended, passed or not. The CI fix waits for this, so
 * that one session gets every red check with its log (decided 2026-11-21). A required check that has
 * not reported yet has not ended.
 */
export function allRequiredFinished(required: readonly string[], checks: readonly Check[]): boolean {
  return required.every((name) => {
    const runs = checks.filter((check) => check.name === name);
    return runs.length > 0 && runs.every((check) => !UNFINISHED.includes(check.status));
  });
}

/** The words for a check that let a merge through: GitHub counts a skipped or neutral one as passed. */
const PASSED = ['SUCCESS', 'NEUTRAL', 'SKIPPED'];

/**
 * Whether every required check has reported and passed. A required check that has not reported yet,
 * or that ran more than once with one run not passed, is not green. An empty list is never green
 * (safety invariant 7).
 */
export function allRequiredPassed(required: readonly string[], checks: readonly Check[]): boolean {
  return (
    required.length > 0 &&
    required.every((name) => {
      const runs = checks.filter((check) => check.name === name);
      return runs.length > 0 && runs.every((check) => PASSED.includes(check.status));
    })
  );
}
