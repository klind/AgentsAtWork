import type { EventOf } from './events.js';

const count = (value: number, one: string) => `${value.toLocaleString('en-US')} ${value === 1 ? one : `${one}s`}`;

/**
 * Why a job past its budget parked, in words: the level that is used up, what was used, and the
 * level. A loop's cap says "cap reached" instead, so the two read differently.
 */
export function budgetReason({ cap, spent, budget }: EventOf<'BudgetExceeded'>): string {
  switch (cap) {
    case 'job_cost_usd':
      return `budget used up: cost, $${spent.costUsd.toFixed(2)} of $${budget.job_cost_usd.toFixed(2)}`;
    case 'job_hours':
      return `budget used up: time, ${spent.hours} of ${count(budget.job_hours, 'hour')}`;
    case 'job_tokens':
      return `budget used up: tokens, ${spent.tokens.toLocaleString('en-US')} of ${count(budget.job_tokens, 'token')}`;
    case 'job_turns':
      return `budget used up: turns, ${spent.turns.toLocaleString('en-US')} of ${count(budget.job_turns, 'turn')}`;
  }
}
