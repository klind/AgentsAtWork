/**
 * What the job page reads out of a job's ledger, in words: the state changes with the work each
 * one queued, the park's explanation, and what each piece of work did. Ported from the page the
 * runtime embedded before (decided 2026-11-21 and 2026-11-22).
 */
import type { BudgetCap, Finding, LedgerEntry } from './api';
import { money, plural, tokens } from './format';

export interface TimelineGroup {
  change: LedgerEntry;
  work: LedgerEntry[];
}

/**
 * The state changes as the main line. Each piece of work belongs to the state change that queued
 * it, which its effect id names: <job>:<version>:<index>, the version counting the job's arrival
 * and every state change.
 */
export function timeline(ledger: readonly LedgerEntry[]): TimelineGroup[] {
  const changes = ledger.filter((entry) => entry.kind === 'JobReceived' || entry.kind === 'Transition');
  const groups: TimelineGroup[] = changes.map((change) => ({ change, work: [] }));
  for (const entry of ledger) {
    if (!entry.kind.startsWith('Effect')) continue;
    const version = Number(String(entry.detail.effect ?? '').split(':')[1]);
    const index = Number.isInteger(version) && version >= 1 && version <= changes.length ? version : changes.length;
    groups[index - 1]?.work.push(entry);
  }
  return groups;
}

export interface TriageStep {
  kind?: string;
  recommended?: boolean;
  title: string;
  text: string;
  commands?: string[];
  links?: { label: string; url: string }[];
}

export interface Triage {
  headline: string;
  summary: string;
  steps?: TriageStep[];
}

/** A triage effect's detail: its explanation, or why none was written. */
export interface TriageDetail {
  triage?: Triage;
  failure?: string;
  skipped?: string;
}

/** While a job waits, the explanation the triage after its last park wrote, if any. */
export function lastExplanation(ledger: readonly LedgerEntry[]): TriageDetail | null {
  let park = -1;
  for (let i = ledger.length - 1; i >= 0; i -= 1) {
    const entry = ledger[i]!;
    if (entry.kind === 'Transition' && entry.to === 'NeedsHuman' && entry.from !== 'NeedsHuman') {
      park = i;
      break;
    }
  }
  if (park < 0) return null;
  for (let i = ledger.length - 1; i > park; i -= 1) {
    const entry = ledger[i]!;
    if (entry.kind === 'EffectExecuted' && entry.detail.kind === 'triage') return entry.detail as TriageDetail;
  }
  return null;
}

/**
 * While a job waits because the engineer and the reviewer disagree, the findings they disagree on,
 * in the order the runtime named them. The park's event says it was a disagreement, and the fix
 * that parked it names the findings (`declinedAgain`). Null for any other park.
 */
export function disagreementOf(ledger: readonly LedgerEntry[], findings: readonly Finding[]): Finding[] | null {
  let park = -1;
  for (let i = ledger.length - 1; i >= 0; i -= 1) {
    const entry = ledger[i]!;
    if (entry.kind === 'Transition' && entry.to === 'NeedsHuman' && entry.from !== 'NeedsHuman') {
      park = i;
      break;
    }
  }
  if (park < 0) return null;
  const event = ledger[park]!.detail.event as Record<string, unknown> | undefined;
  if (event?.about !== 'disagreement') return null;
  const fix = ledger.slice(park + 1).find((entry) => entry.kind === 'EffectExecuted' && Array.isArray(entry.detail.declinedAgain));
  if (!fix) return null;
  const ids = (fix.detail.declinedAgain as unknown[]).map(String);
  const named = ids.flatMap((id) => findings.filter((finding) => finding.id === id));
  return named.length > 0 ? named : null;
}

/** Why a state change parked the job, as the runtime recorded it with the change. */
export function parkReason(change: LedgerEntry): string | null {
  if (change.to !== 'NeedsHuman' || change.from === 'NeedsHuman') return null;
  return typeof change.detail.reason === 'string' ? change.detail.reason : null;
}

/** Why a state change handed the merge to a person, as the runtime recorded it with the change. */
export function handOverReason(change: LedgerEntry): string | null {
  if (change.to !== 'HumanDriven' || change.from === 'HumanDriven') return null;
  return typeof change.detail.reason === 'string' ? change.detail.reason : null;
}

type Budget = Record<BudgetCap, number>;

/**
 * While a job is parked on its budget, what the Cost card says: the level that is used up and that
 * Resume gives a new budget. Null for any other park. A park from before the event kept the budget
 * (2026-11-30) says it without the figure.
 */
export function budgetNote(ledger: readonly LedgerEntry[]): string | null {
  const park = ledger.findLast((entry) => entry.kind === 'Transition' && entry.to === 'NeedsHuman' && entry.from !== 'NeedsHuman');
  if (park?.eventType !== 'BudgetExceeded') return null;
  const { cap, budget } = park.detail.event as { cap: BudgetCap; budget?: Budget };
  const of = budget ? ` of ${level(cap, budget[cap])}` : '';
  return `Stopped: budget${of} used up. Resume gives a full new budget.`;
}

function level(cap: BudgetCap, value: number): string {
  if (cap === 'job_cost_usd') return money(value);
  if (cap === 'job_hours') return plural(value, 'hour', 'hours');
  if (cap === 'job_tokens') return tokens(value);
  return `${value.toLocaleString('en-US')} turns`;
}

export interface WorkLink {
  label: string;
  url?: string;
}

export interface WorkSaid {
  words: string;
  bad: boolean;
  links: WorkLink[];
}

interface SessionRef {
  label: string;
  transcriptPath: string;
  costUsd?: number;
}

/** The sessions a piece of work ran, as its detail names them. */
export function workSessions(entry: LedgerEntry): SessionRef[] {
  return Array.isArray(entry.detail.sessions) ? (entry.detail.sessions as SessionRef[]) : [];
}

const CHECKS = new Set(['follow-base-ci', 'flaky-tests', 'slow-tests']);

/** One line for a piece of work, whether it went wrong, and the links it carries. */
export function workSaid(entry: LedgerEntry): WorkSaid {
  const detail = entry.detail;
  const failed = entry.kind === 'EffectFailed';
  const words: string[] = [String(detail.kind ?? entry.kind)];
  if (detail.phase) words.push(String(detail.phase));
  if (detail.kind === 'review' && typeof detail.round === 'number') {
    const count = Object.values((detail.findings ?? {}) as Record<string, unknown[]>).reduce((sum, list) => sum + list.length, 0);
    words.push(`round ${detail.round}: ${count}${count === 1 ? ' finding' : ' findings'}`);
  }
  if (detail.kind === 'build' && 'passed' in detail) words.push(detail.passed ? 'passed' : 'failed');
  // The description kept current (decided 2026-11-22): a stop for a person's edit shows as bad.
  const described = detail.kind === 'describe-pull-request' && entry.kind === 'EffectExecuted' ? describedSaid(detail) : null;
  if (described) words.push(described.words);
  const sessions = workSessions(entry);
  if (sessions.length > 0) {
    const cost = sessions.reduce((sum, run) => sum + (run.costUsd ?? 0), 0);
    words.push(sessions.map((run) => run.label).join(', ') + (cost > 0 ? `, $${cost.toFixed(2)}` : ''));
  }
  if (failed) words.push(`failed: ${String(detail.error ?? '')}`);
  if (entry.kind === 'EffectDeferred') words.push('deferred');
  // The checks after a merge (decided 2026-11-21): one that could not run shows as failed, with why.
  const checked = CHECKS.has(String(detail.kind)) && entry.kind === 'EffectExecuted' ? checkSaid(detail) : null;
  if (checked) words.push(checked.words);
  return { words: words.join(' '), bad: failed || (checked?.failed ?? false) || (described?.failed ?? false), links: checked?.links ?? [] };
}

/** What became of the pull request's description after a round, in words. */
export function describedSaid(detail: Record<string, unknown>): { failed: boolean; words: string } {
  if (detail.failed) return { failed: true, words: `not updated: ${String(detail.failed)}` };
  if (detail.stopped) return { failed: true, words: `no longer updated: ${String(detail.stopped)}` };
  if (detail.skipped) return { failed: false, words: `left as it is: ${String(detail.skipped)}` };
  if (detail.dryRun) return { failed: false, words: 'dry run, not updated' };
  const back = detail.resumed ? ', updated again since its part was put back' : '';
  if (detail.unchanged) return { failed: false, words: `unchanged${back}` };
  return { failed: false, words: (detail.described ? 'updated' : 'title updated') + back };
}

interface Issue {
  scope: string;
  failure?: string;
  dryRun?: string;
  toldAgain?: number;
  filed?: number;
  url?: string;
}

/** What a check after the merge found, in words, with links to the CI jobs and the issues. */
export function checkSaid(detail: Record<string, unknown>): { failed: boolean; words: string; links: WorkLink[] } {
  const links: WorkLink[] = [];
  const issues = ((detail.issues ?? []) as Issue[]).map((one): WorkLink & { failed?: boolean } => {
    if (one.failure) return { label: `${one.scope}: not filed: ${one.failure}`, failed: true };
    if (one.dryRun) return { label: `${one.scope}: dry run, would file "${one.dryRun}"` };
    if (one.toldAgain) return { label: `${one.scope}: said again on issue #${one.toldAgain}`, ...(one.url ? { url: one.url } : {}) };
    return { label: `${one.scope}: filed issue #${one.filed}`, ...(one.url ? { url: one.url } : {}) };
  });
  const why = detail.failure ?? detail.gaveUp;
  if (why) return { failed: true, words: `could not run: ${String(why)}`, links };
  if (detail.skipped) return { failed: false, words: `skipped: ${String(detail.skipped)}`, links };
  if (detail.none) return { failed: false, words: `nothing to check: ${String(detail.none)}`, links };
  if (detail.kind === 'follow-base-ci') {
    for (const one of (detail.failed ?? []) as { workflow: string; job: string; url?: string }[]) links.push({ label: `failed: ${one.workflow} / ${one.job}`, ...(one.url ? { url: one.url } : {}) });
    for (const run of (detail.runs ?? []) as { workflow: string; conclusion?: string; url?: string }[]) links.push({ label: `run ${run.workflow}: ${run.conclusion ?? 'not ended'}`, ...(run.url ? { url: run.url } : {}) });
    const told = detail.notified ? ', the team was told' : detail.notifyFailed ? `, telling the team failed: ${String(detail.notifyFailed)}` : detail.notify ? `, not told (${String(detail.notify)})` : '';
    return { failed: false, words: `${String(detail.branch)} at ${String(detail.commit ?? '').slice(0, 12)} is ${String(detail.outcome)}${told}`, links };
  }
  for (const one of (detail.machine ?? []) as string[]) links.push({ label: `taken for the runner machine: ${one}` });
  for (const one of (detail.unread ?? []) as string[]) links.push({ label: `could not be read: ${one}` });
  links.unshift(...issues.map(({ failed: _failed, ...link }) => link));
  const notFiled = issues.some((one) => one.failed);
  if (detail.kind === 'flaky-tests') {
    const count = ((detail.flaky ?? []) as unknown[]).length;
    return { failed: notFiled, words: count === 0 ? 'no flaky test found' : `${count}${count === 1 ? ' flaky test' : ' flaky tests'}`, links };
  }
  const count = ((detail.slow ?? []) as unknown[]).length;
  const timed = ((detail.timed ?? []) as unknown[]).length;
  return { failed: notFiled, words: count === 0 ? `${timed} timed, none over its limit` : `${count} of ${timed} timed over the limit`, links };
}
