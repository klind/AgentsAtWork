import { describe, expect, it } from 'vitest';
import { figuresOf, reachedCap, spendOf, spendSince, type BookedRun } from '../../src/runtime/sessions/spend.js';

const run = (sessionId: string, startedAt: string, costUsd: number | null, tokens: number | null, turns: number): BookedRun => ({
  sessionId,
  startedAt,
  costUsd,
  tokens,
  turns,
});

const BUDGET = { job_hours: 6, job_cost_usd: 25, job_tokens: 8_000_000, job_turns: 1500 };

describe('spend', () => {
  it('counts a session once however often it was resumed, and adds up turns', () => {
    const runs = [
      run('engineer', '2026-10-04T10:00:00Z', 0.22, 80_000, 12),
      // The same session resumed: it reports the whole session so far.
      run('engineer', '2026-10-04T10:05:00Z', 0.33, 170_000, 9),
      run('reviewer', '2026-10-04T10:10:00Z', 0.24, 50_000, 4),
      // A run that was killed reported no cost.
      run('fix', '2026-10-04T10:15:00Z', null, null, 3),
    ];
    const spend = spendOf(runs);
    expect(spend.costUsd).toBeCloseTo(0.57);
    expect(spend).toMatchObject({ tokens: 220_000, turns: 28 });
    expect(spendOf([])).toEqual({ costUsd: 0, tokens: 0, turns: 0 });
  });

  it('counts from a point in time, taking off what a resumed session had already spent before it', () => {
    const runs = [
      run('engineer', '2026-10-04T10:00:00Z', 0.22, 80_000, 12),
      run('reviewer', '2026-10-04T10:10:00Z', 0.24, 50_000, 4),
      run('engineer', '2026-10-04T11:05:00Z', 0.33, 170_000, 9),
    ];
    const spend = spendSince(runs, '2026-10-04T11:00:00Z');
    expect(spend.costUsd).toBeCloseTo(0.11);
    expect(spend).toMatchObject({ tokens: 90_000, turns: 9 });
  });

  it('takes tokens as input, output, and cache writes, without cache reads, and leaves out what the tool did not report', () => {
    const result = { sessionId: 's', isError: false, turns: 3, resultText: '' };
    expect(figuresOf(result)).toEqual({ turns: 3 });
    expect(figuresOf({ ...result, costUsd: 0.5, usage: { input: 10, output: 20, cacheRead: 300, cacheWrite: 40 } })).toEqual({
      turns: 3,
      costUsd: 0.5,
      tokens: 70,
    });
  });

  it('names the first budget level that is used up', () => {
    const under = { costUsd: 24.99, tokens: 7_999_999, turns: 1499 };
    expect(reachedCap(under, 5.9, BUDGET)).toBeNull();
    expect(reachedCap(under, 6, BUDGET)).toBe('job_hours');
    expect(reachedCap({ ...under, costUsd: 25 }, 1, BUDGET)).toBe('job_cost_usd');
    expect(reachedCap({ ...under, tokens: 8_000_000 }, 1, BUDGET)).toBe('job_tokens');
    expect(reachedCap({ ...under, turns: 1500 }, 1, BUDGET)).toBe('job_turns');
  });
});
