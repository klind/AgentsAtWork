import type { EffectSpec } from './effects.js';
import type { JobEvent } from './events.js';
import type { JobSnapshot } from './job.js';
import { zeroCounters, type Counter, type Counters, type Policy } from './policy.js';
import { SESSION_STATES, isTerminal, type State } from './states.js';
import { BACK, RESUME, TABLE, entryEffects, resumeTarget, type Ctx, type Rule } from './table.js';

export interface Accepted {
  accepted: true;
  from: State;
  to: State;
  /** The job after the transition. */
  job: JobSnapshot;
  effects: EffectSpec[];
  /** Names of the guards that selected the rule, for the ledger. */
  guards: string[];
  /** On resume: what each loop had consumed before the caps were reset. */
  consumed?: Counters;
  /** On a park because a loop reached its cap: that loop. */
  loop?: Counter;
}

export interface Ignored {
  accepted: false;
  why: string;
}

export type TransitionResult = Accepted | Ignored;

/**
 * The state machine. Pure: the same job, event, and policy always give the same result, and nothing
 * is read or written anywhere else. No LLM output reaches this function unparsed.
 */
export function transition(job: JobSnapshot, event: JobEvent, policy: Policy): TransitionResult {
  if (isTerminal(job.state)) return { accepted: false, why: `job has ended as ${job.state}` };

  const rules = TABLE[job.state][event.type] as Rule[] | undefined;
  if (!rules) return { accepted: false, why: `${event.type} does not apply in ${job.state}` };

  const ctx: Ctx = { job, event, policy };
  const rule = rules.find((r) => (r.when ?? []).every((g) => g.test(ctx)));
  if (!rule) return { accepted: false, why: `no rule for ${event.type} in ${job.state} matched` };

  const from = job.state;
  let to: State;
  if (rule.to === RESUME) {
    if (!job.resumeState) return { accepted: false, why: 'parked job has no state to resume' };
    to = job.resumeState;
  } else if (rule.to === BACK) {
    if (!job.stateBeforeQuestion) return { accepted: false, why: 'job has no state to go back to' };
    to = job.stateBeforeQuestion;
  } else {
    to = rule.to;
  }

  const next: JobSnapshot = { ...job, state: to, counters: { ...job.counters } };
  const result: Accepted = {
    accepted: true,
    from,
    to,
    job: next,
    effects: rule.effects ? rule.effects(ctx) : entryEffects(to),
    guards: (rule.when ?? []).map((g) => g.name),
  };

  if (rule.increment) next.counters[rule.increment] += 1;
  if (rule.loop) result.loop = rule.loop;
  if (rule.coverageDone) next.coverageDone = true;
  if (rule.published) next.published = true;
  if (rule.rebased !== undefined) next.rebased = rule.rebased;
  if (rule.autoMerge !== undefined) next.autoMerge = rule.autoMerge;
  if (rule.approvalRequired) next.approvalRequired = rule.approvalRequired(ctx);
  if (rule.awaitingReviewers !== undefined) next.awaitingReviewers = rule.awaitingReviewers;
  if (rule.wholeReviewed) next.wholeReviewed = true;
  if (rule.wholeProved) next.wholeProved = true;

  // Remember where a question interrupted the job, for exactly as long as it is being answered.
  if (to === 'AnsweringQuestion' && from !== 'AnsweringQuestion') next.stateBeforeQuestion = from;
  if (to !== 'AnsweringQuestion') next.stateBeforeQuestion = null;

  if (rule.to === RESUME) {
    // Resume resets the caps and logs what was consumed.
    result.consumed = job.counters;
    next.counters = zeroCounters();
    next.resumeState = null;
    next.reason = null;
    // Before any work: a person's commits and what people wrote since the park (decided 2026-11-21).
    result.effects = [{ kind: 'take-in' }, ...result.effects];
  }
  // Only on the way in: a parked job that records a label change keeps its reason and resume state.
  if (to === 'NeedsHuman' && from !== 'NeedsHuman') {
    next.resumeState = resumeTarget(from, job);
    next.reason = rule.reason?.(ctx) ?? null;
    // The park is explained before the person is told of it, in the one message (decided 2026-11-21),
    // but for the park the runtime lifts by itself after a usage limit, which nobody needs to act on.
    const told = result.effects.findIndex((effect) => effect.kind === 'notify' && effect.about === 'parked');
    const liftsItself = result.effects.some((effect) => effect.kind === 'schedule-resume');
    if (told !== -1 && !liftsItself) result.effects = [...result.effects.slice(0, told), { kind: 'triage' }, ...result.effects.slice(told)];
    // Work that exists only on this machine goes to the code host, before anyone is told of the park.
    if (!job.published) result.effects = [{ kind: 'publish-work' }, ...result.effects];
  }
  if (to === 'Cancelled') next.reason = rule.reason?.(ctx) ?? null;
  // A job waiting on a red base says why, for as long as it waits (decided 2026-11-22).
  if (to === 'WaitingOnBase' && from !== 'WaitingOnBase') next.reason = rule.reason?.(ctx) ?? null;
  if (from === 'WaitingOnBase' && to !== 'WaitingOnBase' && to !== 'NeedsHuman' && to !== 'Cancelled') next.reason = null;
  // A job handed to a person says why a person merges, for as long as it is (decided 2026-12-10).
  // Back from answering a question, the rule gives no reason and the one from before stays.
  if (to === 'HumanDriven' && from !== 'HumanDriven' && rule.reason) next.reason = rule.reason(ctx);
  if (from === 'HumanDriven' && to !== 'HumanDriven' && to !== 'AnsweringQuestion' && to !== 'NeedsHuman' && to !== 'Cancelled') next.reason = null;

  // Leaving a session state for a parked or terminal one: whatever is still running must stop.
  const stops = to === 'NeedsHuman' || isTerminal(to);
  if (stops && SESSION_STATES.has(from)) result.effects = [{ kind: 'kill-session' }, ...result.effects];

  return result;
}
