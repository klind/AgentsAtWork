import type { LedgerEntry } from '../store/job-store.js';
import { executedAfter, lastPark } from './park.js';
import { triageText, type Triage, type TriageFormat } from './triage.js';

/** What the last park's triage came to: its explanation, or why there is none. */
export type ParkExplanation = { triage: Triage } | { missing: string };

/**
 * The explanation of the job's last park, as its `triage` effect kept it in the ledger. Null when no
 * triage ran for it: the park the runtime lifts by itself, or a park from before the triage was built.
 */
export function triageOfPark(ledger: readonly LedgerEntry[]): ParkExplanation | null {
  const park = lastPark(ledger);
  if (park === null) return null;
  const detail = executedAfter(ledger, park, 'triage');
  if (detail === null) return null;
  if (typeof detail.failure === 'string') return { missing: detail.failure };
  if (typeof detail.skipped === 'string') return { missing: detail.skipped };
  const triage = detail.triage as Triage | undefined;
  return triage === undefined ? null : { triage };
}

/** The explanation as the notification and the issue show it, or the line saying why there is none. */
export function explanationText(explanation: ParkExplanation, format: TriageFormat): string {
  return 'triage' in explanation ? triageText(explanation.triage, format) : `No explanation could be written: ${explanation.missing}.`;
}
