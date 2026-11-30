import type { LedgerEntry, Loop } from './api';

/** What the Loops card of a job says. `stopped` when a loop's limit is why the job waits for a person. */
export interface LoopCard {
  value: string;
  note: string;
  stopped: boolean;
}

const NAMES: Record<string, string> = {
  build_repairs: 'build repairs',
  migrations: 'migrations',
  review_rounds: 'review rounds',
  proof_fixes: 'proof fixes',
  ci_fixes: 'CI fixes',
  human_review_rounds: "people's change requests",
  conflict_resolutions: 'merge conflicts',
  session_recoveries: 'session recoveries',
  merge_queue_evictions: 'merge retries',
};

const nameOf = (loop: Loop) => NAMES[loop.name] ?? loop.name;
const usedOf = (loop: Loop) => (loop.limit === null ? String(loop.used) : `${loop.used} of ${loop.limit}`);
/** How near its limit a loop is. Loops without one compare by how often they ran. */
const nearness = (loop: Loop) => (loop.limit === null ? loop.used : loop.used / loop.limit);

/**
 * The loop that stopped the job, when one did; else the loop nearest its limit (decided by Kristian,
 * 2026-11-30). Every loop counts from zero again after a resume.
 */
export function loopCard(job: { state: string }, loops: readonly Loop[], ledger: readonly LedgerEntry[]): LoopCard {
  if (job.state === 'NeedsHuman') {
    const park = ledger.findLast((entry) => entry.kind === 'Transition' && entry.to === 'NeedsHuman' && entry.from !== 'NeedsHuman');
    const loop = loops.find((one) => one.name === park?.detail.loop);
    if (loop) return { value: usedOf(loop), note: `Stopped: ${usedOf(loop)} ${nameOf(loop)} used. Resume counts from zero again.`, stopped: true };
  }
  const ran = loops.filter((loop) => loop.used > 0).sort((a, b) => nearness(b) - nearness(a))[0];
  if (!ran) return { value: '0', note: 'no repeats yet', stopped: false };
  return { value: usedOf(ran), note: nameOf(ran), stopped: false };
}
