import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixedSeverities, isFixable, type Finding, type Severity } from './verdict.js';

/** A finding of a review, as kept in the `findings` table: what the reviewer wrote, and what became of it. */
export interface JobFinding extends Finding {
  /** The role, the round that raised it, and a number: `reviewer-2-1`. */
  id: string;
  role: string;
  round: number;
  status: 'open' | 'resolved';
  /** The engineer's latest answer. Null for a finding it has not answered, such as one below the teampack's `fix_severity`. */
  answer: 'fixed' | 'declined' | null;
  /** Why the engineer declined it, the last time it did. */
  answerReason: string | null;
  /** How many times the engineer has declined it. */
  declines: number;
  /** What the reviewer said the last time it kept the finding open after the engineer's answer. */
  reply: string | null;
  /**
   * A requirement of a taken-over pull request's description or closed issue that it does not meet
   * (DESIGN.md section 15, assumption 123 (g)): noted on the pull request, never sent to the engineer,
   * never blocking the merge.
   */
  advisory: boolean;
  /** What a person decided about it once the job merged, if the finding was not fixed (decided 2026-11-21). */
  followUp: FollowUp | null;
}

/** A person's decision on a finding nobody fixed: being filed, filed as an issue, or dismissed. */
export type FollowUp = { decision: 'filing'; at: string } | { decision: 'filed'; at: string; issue: number; url: string } | { decision: 'dismissed'; at: string };

/**
 * A finding's id (decided 2026-10-12): the role that raised it, the review round, and its number
 * among that role's new findings of the round, from 1.
 */
export const findingId = (role: string, round: number, number: number): string => `${role}-${round}-${number}`;

/** Where the pipeline keeps the open findings of each reviewer, for the engineer to read. */
export const FINDINGS_DIR = join('.agent', 'findings');

/**
 * Write each reviewer's open findings to `.agent/findings/<role>.json` in the worktree, from what
 * the store holds. A finding the engineer declined and the reviewer kept open carries both sides:
 * the engineer's reason and the reviewer's reply.
 */
export function writeFindingsFiles(worktree: string, roles: readonly string[], findings: readonly JobFinding[]): void {
  const dir = join(worktree, FINDINGS_DIR);
  mkdirSync(dir, { recursive: true });
  for (const role of roles) {
    // An advisory finding is the author's to act on, not the engineer's (assumption 123 (g)).
    const open = findings
      .filter((finding) => finding.role === role && finding.status === 'open' && !finding.advisory)
      .map((finding) => ({
        id: finding.id,
        file: finding.file,
        line: finding.line,
        severity: finding.severity,
        title: finding.title,
        detail: finding.detail,
        ...(finding.answer === null ? {} : { your_last_answer: finding.answer }),
        ...(finding.answerReason === null ? {} : { your_reason: finding.answerReason }),
        ...(finding.reply === null ? {} : { reviewer_reply: finding.reply }),
      }));
    writeFileSync(join(dir, `${role}.json`), `${JSON.stringify({ findings: open }, null, 2)}\n`);
  }
}

/**
 * What a reviewer is told of the findings it has open from the round before (decided 2026-10-12):
 * each with its id, what the reviewer wrote, and what the engineer answered. A reviewer that is
 * not told raises a declined finding again, round after round.
 */
export function earlierFindingsText(earlier: readonly JobFinding[], fixSeverity: Severity): string {
  if (earlier.length === 0) return 'None. You have no open finding on this branch from an earlier round.';
  return earlier
    .map((finding) => {
      const where = finding.line === null ? finding.file : `${finding.file}:${finding.line}`;
      const lines = [`- \`${finding.id}\` (${finding.severity}) \`${where}\`: ${finding.title}`, `  You wrote: ${finding.detail}`];
      if (finding.reply !== null) lines.push(`  You kept it open in the last round, saying: ${finding.reply}`);
      if (finding.answer === 'fixed') lines.push('  The engineer answered: fixed.');
      else if (finding.answer === 'declined') lines.push(`  The engineer answered: declined. Its reason: ${finding.answerReason}`);
      else if (finding.advisory) lines.push('  Not sent to the engineer: a requirement the pull request does not meet is noted for its author and does not block it.');
      else if (!isFixable(finding, fixSeverity)) lines.push(`  Not sent to the engineer: only findings of these severities are sent back: ${fixedSeverities(fixSeverity).join(', ')}.`);
      else lines.push('  The engineer has not answered it.');
      return lines.join('\n');
    })
    .join('\n');
}
