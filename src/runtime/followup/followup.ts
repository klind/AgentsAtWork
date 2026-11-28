/**
 * A review finding nobody fixed, filed by a person from the merged job's page as an issue that
 * becomes a job (decided 2026-11-21, DESIGN.md section 14 item 7).
 */
import type { JobFinding } from '../sessions/findings.js';
import { BLOCK, fenced, oneLine } from '../postmerge/postmerge.js';

/** The longest note a person may add to the issue. */
export const MAX_NOTE_CHARS = 4000;

/** Whether the finding's code was left as it was: left open below `fix_severity`, or declined for a reason the reviewer accepted. */
export const unfixed = (finding: Pick<JobFinding, 'status' | 'answer'>): boolean => finding.status === 'open' || finding.answer === 'declined';

export interface FollowUpSource {
  finding: JobFinding;
  repo: string;
  /** The merged pull request the finding was raised on. */
  pullRequest: string | null;
  /** The job's page on the dashboard. */
  jobPage: string;
  /** What the person wrote in the note box, if anything. */
  note: string;
}

/** The issue's text (decided 2026-11-21): the runtime's own, with the finding's facts and the person's note after them. */
export function followUpIssue(source: FollowUpSource): { title: string; body: string } {
  const { finding } = source;
  const where = finding.line === null ? `\`${finding.file}\`` : `\`${finding.file}\` line ${finding.line}`;
  const raisedOn = source.pullRequest === null ? `a job of ${source.repo}` : source.pullRequest;
  const lines = [
    ...BLOCK,
    '',
    '## The problem',
    '',
    `A review of ${raisedOn} found this in ${where}, at severity ${finding.severity}, and the change merged without fixing it. The line number is as it was then; the code may have moved since.`,
    '',
    `**${oneLine(finding.title, 300)}**`,
    '',
    fenced(finding.detail),
  ];
  if (finding.answer === 'declined' && finding.answerReason) {
    lines.push('', '## Why it was not fixed then', '', 'The engineer declined it, and the reviewer accepted the reason:', '', fenced(finding.answerReason));
  }
  const note = source.note.trim();
  if (note !== '') lines.push('', '## From the person who filed this', '', note);
  lines.push(
    '',
    '## What to change',
    '',
    note === '' ? 'Fix what the finding describes, and nothing else.' : 'Fix what the finding describes, as the person who filed this asks, and nothing else.',
    '',
    '## Rules',
    '',
    '- First check that the problem is still there in the code as it is now; if it is gone, say so and change nothing.',
    "- Follow the team's standards, and add or change tests that show the problem is fixed.",
    '',
    '## Context',
    '',
    `- Finding ${finding.id} of the job's review: ${source.jobPage}`,
    ...(source.pullRequest === null ? [] : [`- The merged pull request: ${source.pullRequest}`]),
    '',
  );
  return { title: oneLine(`Follow up: ${finding.title}`, 200), body: lines.join('\n') };
}
