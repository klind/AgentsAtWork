import { COUNTERS, type Counter, type Counters } from './policy.js';

/** One loop of a job: how often it ran since the job's creation or latest resume, and how often it may. */
export interface Loop {
  name: Counter;
  used: number;
  /** Null when the teampack the job runs under is not loaded here, as for a job that has ended. */
  limit: number | null;
}

/** The loops that never park a job: past their cap the job carries on. */
const NEVER_PARK: readonly Counter[] = ['coverage_topups', 'question_rounds'];

/**
 * The loops that can park a job, for the Loops card of its page. A session cut off past its cap gets
 * one more, fresh session before the job parks, so that loop may run once more than its cap says.
 */
export function loopsOf(counters: Counters, caps: Counters | null): Loop[] {
  return COUNTERS.filter((name) => !NEVER_PARK.includes(name)).map((name) => ({
    name,
    used: counters[name],
    limit: caps === null ? null : caps[name] + (name === 'session_recoveries' ? 1 : 0),
  }));
}
