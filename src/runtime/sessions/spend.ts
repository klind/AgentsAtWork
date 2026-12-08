import type { SessionResult } from '../../adapters/harness/harness.js';
import type { BudgetCap } from '../machine/events.js';

/** What one run of a session has to say about spend. Cost and tokens are of the session so far. */
export interface SessionFigures {
  costUsd?: number;
  tokens?: number;
  turns: number;
}

/** A run as the `sessions` table holds it, as far as spend goes. */
export interface BookedRun {
  sessionId: string;
  startedAt: string;
  costUsd: number | null;
  tokens: number | null;
  turns: number;
}

export interface Spend {
  costUsd: number;
  tokens: number;
  turns: number;
}

/**
 * The spend figures of a session result. Tokens are the new work the model provider did for the
 * session: input, output, and what was written to its cache. What was read back from the cache is
 * left out (decided 2026-12-08): the whole conversation is read again on every turn, so cache reads
 * grew with the length of a session rather than with its work, and they are already in the cost.
 */
export function figuresOf(result: SessionResult): SessionFigures {
  const { usage } = result;
  return {
    turns: result.turns,
    ...(result.costUsd === undefined ? {} : { costUsd: result.costUsd }),
    ...(usage === undefined ? {} : { tokens: usage.input + usage.output + usage.cacheWrite }),
  };
}

/**
 * What a job's runs have spent. A session's cost and tokens are reported for the whole session by
 * every run of it, so per session id the largest figure counts, never the sum: a session resumed
 * three times is paid for once (DESIGN.md section 9, invariant 8). Turns are per run and add up.
 */
export function spendOf(runs: readonly BookedRun[]): Spend {
  const cost = new Map<string, number>();
  const tokens = new Map<string, number>();
  let turns = 0;
  for (const run of runs) {
    cost.set(run.sessionId, Math.max(cost.get(run.sessionId) ?? 0, run.costUsd ?? 0));
    tokens.set(run.sessionId, Math.max(tokens.get(run.sessionId) ?? 0, run.tokens ?? 0));
    turns += run.turns;
  }
  const sum = (values: Iterable<number>) => [...values].reduce((total, value) => total + value, 0);
  return { costUsd: sum(cost.values()), tokens: sum(tokens.values()), turns };
}

/**
 * What the runs started at `since` or later have spent. A session begun before `since` and resumed
 * after it reports its earlier part again, so that part is taken off.
 */
export function spendSince(runs: readonly BookedRun[], since: string): Spend {
  const all = spendOf(runs);
  const before = spendOf(runs.filter((run) => run.startedAt < since));
  return { costUsd: all.costUsd - before.costUsd, tokens: all.tokens - before.tokens, turns: all.turns - before.turns };
}

/** The first budget level that is used up, or null while every level has room. */
export function reachedCap(spend: Spend, hours: number, budget: Record<BudgetCap, number>): BudgetCap | null {
  if (hours >= budget.job_hours) return 'job_hours';
  if (spend.costUsd >= budget.job_cost_usd) return 'job_cost_usd';
  if (spend.tokens >= budget.job_tokens) return 'job_tokens';
  if (spend.turns >= budget.job_turns) return 'job_turns';
  return null;
}
