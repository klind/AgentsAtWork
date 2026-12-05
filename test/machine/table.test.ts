import { describe, expect, it } from 'vitest';
import type { JobEvent } from '../../src/runtime/machine/events.js';
import { transition } from '../../src/runtime/machine/machine.js';
import { DEFAULT_POLICY } from '../../src/runtime/machine/policy.js';
import { STATES, TERMINAL_STATES, type State } from '../../src/runtime/machine/states.js';
import { BACK, RESUME, TABLE, type Rule } from '../../src/runtime/machine/table.js';
import { newJob } from '../support/drive.js';

const nonTerminal = STATES.filter((s) => !TERMINAL_STATES.has(s));

/** Static targets only: resume and back lead to states that are already reachable another way. */
function targets(state: State): State[] {
  return Object.values(TABLE[state])
    .flatMap((rules) => (rules as Rule[]).map((r) => r.to))
    .filter((to): to is State => to !== RESUME && to !== BACK);
}

describe('the transition table', () => {
  it('only names states that exist', () => {
    for (const state of STATES) {
      for (const to of targets(state)) {
        expect(STATES).toContain(to);
      }
    }
  });

  it('reaches every state from Received', () => {
    const seen = new Set<State>(['Received']);
    const queue: State[] = ['Received'];
    while (queue.length > 0) {
      const state = queue.shift()!;
      for (const to of targets(state)) {
        if (!seen.has(to)) {
          seen.add(to);
          queue.push(to);
        }
      }
    }
    expect([...seen].sort()).toEqual([...STATES].sort());
  });

  it('gives every non-terminal state a way forward besides cancel and fault', () => {
    const housekeeping = new Set(['CancelRequested', 'Fault', 'BudgetExceeded']);
    for (const state of nonTerminal) {
      const forward = Object.keys(TABLE[state]).filter((e) => !housekeeping.has(e));
      expect(forward, state).not.toEqual([]);
    }
  });

  it('ends every rule list with a rule that always applies, or is happy to ignore the event', () => {
    // A guarded last rule means some events are ignored on purpose. Keep that list explicit.
    const guardedOnPurpose = new Set([
      // The build gate and the proof only hear about the pull request once it exists.
      'BuildGate:PullRequestMerged',
      'BuildGate:PullRequestClosed',
      'ProvingTests:PullRequestMerged',
      'ProvingTests:PullRequestClosed',
      // There is no label before there is a pull request.
      'BuildGate:AutoMergeLabelAdded',
      'BuildGate:AutoMergeLabelRemoved',
      'ProvingTests:AutoMergeLabelAdded',
      'ProvingTests:AutoMergeLabelRemoved',
      'NeedsHuman:AutoMergeLabelAdded',
      'NeedsHuman:AutoMergeLabelRemoved',
    ]);
    for (const state of STATES) {
      for (const [eventType, rules] of Object.entries(TABLE[state])) {
        const last = (rules as Rule[]).at(-1)!;
        // A removed label cancels a job that took over its pull request (assumption 123 (j)); any
        // other job hears of the label only in the states that track it.
        if (eventType === 'AutoMergeLabelRemoved' && rules.length === 1 && last.when?.map((guard) => guard.name).join() === 'took over a pull request') continue;
        if (last.when?.length) expect(guardedOnPurpose, `${state}:${eventType}`).toContain(`${state}:${eventType}`);
      }
    }
  });
});

describe('bound to every non-terminal state', () => {
  it.each(nonTerminal)('cancel ends %s as Cancelled', (state) => {
    const result = transition(newJob({ state }), { type: 'CancelRequested', by: 'kristian' }, DEFAULT_POLICY);
    expect(result.accepted && result.to).toBe('Cancelled');
  });

  it.each(nonTerminal.filter((s) => s !== 'NeedsHuman'))('a fault parks %s and remembers where it was', (state) => {
    const result = transition(newJob({ state }), { type: 'Fault', reason: 'disk full' }, DEFAULT_POLICY);
    if (!result.accepted) throw new Error(result.why);
    expect(result.to).toBe('NeedsHuman');
    expect(result.job.reason).toBe('disk full');
    expect(result.job.resumeState).not.toBeNull();
  });
});

describe('terminal states', () => {
  const everything: JobEvent[] = [
    { type: 'CancelRequested', by: 'kristian' },
    { type: 'Fault', reason: 'late' },
    { type: 'ResumeRequested', by: 'kristian' },
    { type: 'PullRequestMerged' },
    { type: 'PullRequestClosed' },
    { type: 'BuildPassed' },
  ];

  it.each([...TERMINAL_STATES])('%s is never left', (state) => {
    for (const event of everything) {
      expect(transition(newJob({ state }), event, DEFAULT_POLICY).accepted).toBe(false);
    }
  });
});

describe('purity', () => {
  it('does not modify the job it is given', () => {
    const job = newJob({ state: 'BuildGate' });
    const before = structuredClone(job);
    transition(job, { type: 'BuildFailed' }, DEFAULT_POLICY);
    expect(job).toEqual(before);
  });
});
