import { BACK, RESUME, SPECIFIC, TABLE, entryEffects, type Rule } from './table.js';
import { PULL_REQUEST_STATES, SESSION_STATES, STATES, TERMINAL_STATES, type State } from './states.js';

/**
 * The state machine as data, for the dashboard's Architecture page (decided by Kristian,
 * 2026-11-29): the diagram draws its arrows from this, so a state or a loop added to the table shows
 * there without anyone redrawing it. Read from the transition table itself, never kept by hand.
 */
export interface MachineGraph {
  states: MachineState[];
  transitions: MachineTransition[];
}

export interface MachineState {
  name: State;
  terminal: boolean;
  /** A harness session may run in it. */
  session: boolean;
  /** The pull request may exist on the code host while the job is in it. */
  pullRequest: boolean;
  /** The kinds of work entering it asks for, as `session:implement` or `build`. */
  entry: string[];
}

export interface MachineTransition {
  from: State;
  event: string;
  /** A state, or `resume` (where the job was parked from) or `back` (where a question came from). */
  to: State | 'resume' | 'back';
  /** The names of the guards that must all hold, in order. */
  when: string[];
  /** The counter the rule spends, whose cap bounds the loop. */
  counter: string | null;
  /** Bound to a group of states (cancel, fault, a rate limit, a merge or close by hand, labels), not the state's own. */
  shared: boolean;
}

const effectName = (effect: { kind: string; phase?: string }): string => (effect.kind === 'session' && effect.phase ? `session:${effect.phase}` : effect.kind);

export function machineGraph(): MachineGraph {
  const states = STATES.map((name) => ({
    name,
    terminal: TERMINAL_STATES.has(name),
    session: SESSION_STATES.has(name),
    pullRequest: PULL_REQUEST_STATES.has(name),
    entry: entryEffects(name).map((effect) => effectName(effect as { kind: string; phase?: string })),
  }));
  const transitions: MachineTransition[] = [];
  for (const from of STATES) {
    const own = SPECIFIC[from] as Record<string, Rule[] | undefined>;
    for (const [event, rules] of Object.entries(TABLE[from] as Record<string, Rule[] | undefined>)) {
      for (const rule of rules ?? []) {
        transitions.push({
          from,
          event,
          to: rule.to === RESUME ? 'resume' : rule.to === BACK ? 'back' : rule.to,
          when: (rule.when ?? []).map((guard) => guard.name),
          counter: rule.increment ?? null,
          shared: own[event] === undefined,
        });
      }
    }
  }
  return { states, transitions };
}
