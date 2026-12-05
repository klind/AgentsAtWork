import { lineRanges } from '../coverage/coverage.js';
import type { ProofRound } from '../proof/proof.js';
import type { JobFinding } from '../sessions/findings.js';
import type { Spec } from '../spec/spec.js';
import type { EngineerAccount } from './engineer.js';

export interface PullRequestTextInput {
  /** The job's name. */
  job: string;
  spec: Spec;
  /** The engineer's summary and test plan, from its file in the worktree (decided 2026-11-22). */
  engineer: EngineerAccount;
  /** How many review rounds the job has had. */
  rounds: number;
  /** The reviewer roles of the teampack. */
  reviewers: readonly string[];
  /** Every finding the reviews raised, open or resolved, with the engineer's answers. */
  findings: readonly JobFinding[];
  /** The coverage gate's last measurement, when the gate measured. */
  coverage?: CoverageOutcome;
  /** How each round's proof ended, oldest first (decided 2026-11-23), when one has settled. */
  proof?: readonly ProofRound[];
  /** The issue the job was taken from, in the same repository. */
  issue?: number;
  /** The rounds of work since the pull request opened, with its address and its base branch. */
  afterOpening?: { work: readonly WorkAfterOpening[]; url: string; base: string };
}

/**
 * One round of work after the pull request opened, as the job's ledger has it (decided 2026-11-22):
 * failed CI checks fixed, a person's change request made, a person's questions answered, or the
 * base branch merged in, with the files that conflicted. `commit` is the head the round pushed.
 */
export type WorkAfterOpening =
  | { kind: 'ci'; checks: string[]; commit: string }
  | { kind: 'change-request'; reviewer: string; commit: string }
  | { kind: 'question'; reviewer: string; replies: number }
  | { kind: 'conflict'; files: string[]; commit: string };

/**
 * The hidden markers around the runtime's part of the description (decided 2026-11-22). Only what
 * is between them is the runtime's to rewrite; what people write outside them is never touched.
 */
export const PART_START = '<!-- agentsatwork -->';
export const PART_END = '<!-- /agentsatwork -->';

/**
 * The runtime's part of a description, between the markers, or null when either marker is gone.
 * Line ends are made `\n` and the ends trimmed, since GitHub's editor saves a description with
 * `\r\n` even when only the text around the part was edited.
 */
export function runtimePart(body: string): string | null {
  const start = body.indexOf(PART_START);
  const end = body.indexOf(PART_END, start + PART_START.length);
  if (start < 0 || end < 0) return null;
  return plain(body.slice(start + PART_START.length, end));
}

/** Whether two texts are the same part, by the same rule as `runtimePart`. */
export function samePart(a: string, b: string): boolean {
  return plain(a) === plain(b);
}

/** The description with its part between the markers replaced, and everything around it as it was. */
export function withPart(body: string, part: string): string {
  const start = body.indexOf(PART_START);
  const end = body.indexOf(PART_END, start + PART_START.length);
  if (start < 0 || end < 0) throw new Error('the description has no part of the runtime to replace');
  return `${body.slice(0, start)}${PART_START}\n${part.trim()}\n${body.slice(end)}`;
}

function plain(text: string): string {
  return text.replaceAll('\r\n', '\n').trim();
}

/** What the coverage gate measured last: the changed lines a test ran, out of those the report lists. */
export interface CoverageOutcome {
  /** Null when the report lists none of the changed lines. */
  percent: number | null;
  covered: number;
  total: number;
  target: number;
  /** How many top-ups ran before this measurement. */
  topUps: number;
  uncovered: { file: string; lines: number[] }[];
}

/**
 * The title and description of the job's pull request, built by code from the spec and the review
 * rounds (decided 2026-10-04), and the coverage gate's measurement when it ran (decided 2026-11-06). Always present and always the same shape. It says what was asked for
 * and what the review found, from the runtime's own records. The engineer's summary and test plan
 * (decided 2026-11-22) are the one part in an agent's words, and are headed as the engineer's, so a
 * reader can tell them from what the runtime vouches for.
 */
export function pullRequestText(input: PullRequestTextInput): { title: string; body: string; part: string } {
  const { spec, rounds, findings } = input;
  const lines: string[] = [];
  lines.push(`Job \`${input.job}\`${spec.trackerRef ? `, ${spec.trackerRef}` : ''}${spec.author ? `, by ${spec.author}` : ''}.`, '');
  // GitHub links the pull request on the issue, and closes the issue when it merges into the
  // default branch (decided 2026-11-07).
  if (input.issue !== undefined) lines.push(`Closes #${input.issue}.`, '');
  lines.push('## What was asked', '', spec.body, '');
  lines.push("## The engineer's summary", '', input.engineer.summary, '');
  lines.push("## The engineer's test plan", '', input.engineer.testPlan, '');
  lines.push('## Review', '', ...reviewLines(rounds, input.reviewers, findings));
  if (input.coverage) lines.push('', '## Coverage', '', ...coverageLines(input.coverage));
  if (input.proof && input.proof.length > 0) lines.push('', '## Proof', '', ...proofLines(input.proof));
  const after = input.afterOpening;
  if (after && after.work.length > 0) lines.push('', '## After the pull request opened', '', ...after.work.map((work) => afterOpeningLine(work, after.url, after.base)));
  lines.push('', '---', 'Opened by AgentsAtWork.');
  const part = lines.join('\n').trim();
  // The part is the runtime's to rewrite after each round; people may write around it.
  return { title: spec.title, body: `${PART_START}\n${part}\n${PART_END}\n`, part };
}

/** At most this many failed tests are named for one round; the rest are counted. */
const PROOF_NAMED = 5;

/**
 * What the proof found (decided 2026-11-23), one line per round: the work before the pull request
 * opened, then each round pushed after it. Only results that block nothing are kept, since a change
 * that is not proven goes back to the engineer before anything is pushed.
 */
function proofLines(rounds: readonly ProofRound[]): string[] {
  return rounds.map((round) => {
    const when = round.published ? `The round pushed at \`${round.head.slice(0, 7)}\`` : 'The work before the pull request opened';
    switch (round.result) {
      case 'proven': {
        const named = round.tests.slice(0, PROOF_NAMED).map((test) => `\`${test}\``).join(', ');
        const more = round.tests.length > PROOF_NAMED ? ` and ${round.tests.length - PROOF_NAMED} more` : '';
        return `- ${when}: its tests fail with its code undone, so they check the change: ${named}${more}.`;
      }
      case 'cannot-tell':
        return `- ${when}: the proof could not tell whether its tests check the change: ${round.why ?? 'no reason was kept'}.`;
      case 'nothing-to-check':
        return `- ${when}: nothing to prove: ${round.why ?? 'no reason was kept'}.`;
    }
  });
}

/**
 * One line of "After the pull request opened". A person is named without an @, so a rewrite does
 * not notify them again.
 */
function afterOpeningLine(work: WorkAfterOpening, url: string, base: string): string {
  const commit = (sha: string) => `[\`${sha.slice(0, 7)}\`](${url}/commits/${sha})`;
  const code = (names: readonly string[]) => names.map((name) => `\`${name}\``).join(', ');
  switch (work.kind) {
    case 'ci':
      return `- CI ${work.checks.length === 1 ? 'check' : 'checks'} ${code(work.checks)} failed and ${work.checks.length === 1 ? 'was' : 'were'} fixed in ${commit(work.commit)}.`;
    case 'change-request':
      return `- The changes ${work.reviewer} requested were made in ${commit(work.commit)}.`;
    case 'question':
      return `- The questions of ${work.reviewer} were answered${work.replies > 0 ? ` in ${work.replies} ${work.replies === 1 ? 'reply' : 'replies'}` : ' in a comment'}.`;
    case 'conflict':
      return work.files.length === 0
        ? `- \`${base}\` was merged in, with no file in conflict, in ${commit(work.commit)}.`
        : `- A merge conflict with \`${base}\` was resolved in ${code(work.files)}, in ${commit(work.commit)}.`;
  }
}

/**
 * The one comment when the runtime stops updating the description (decided 2026-11-22): its part
 * was edited or its markers removed, its last version follows, and putting it back, markers and
 * all, has the description kept current again.
 */
export function descriptionStoppedText(input: { job: string; part: string }): string {
  const block = `${PART_START}\n${input.part.trim()}\n${PART_END}`;
  const longest = Math.max(2, ...[...block.matchAll(/`+/g)].map((run) => run[0].length));
  const fence = '`'.repeat(longest + 1);
  const lines = [
    `AgentsAtWork stopped updating this description for job \`${input.job}\`: its part, between the hidden markers \`${PART_START}\` and \`${PART_END}\`, was edited or removed. What people write outside the markers is never touched.`,
    '',
    'To have the description kept current again, put this text back in the description as it is, markers included:',
    '',
    `${fence}markdown`,
    block,
    fence,
  ];
  return `${lines.join('\n')}\n`;
}

/**
 * The text of the reviewer account's approval (decided 2026-11-01): the same account of the review
 * as the pull request's description, now that the review is done, and the commit it covers.
 */
export function approvalText(input: { job: string; rounds: number; reviewers: readonly string[]; findings: readonly JobFinding[]; head: string }): string {
  const lines = [
    `AgentsAtWork approves job \`${input.job}\`: its review left nothing to fix, and every required check is green.`,
    '',
    ...reviewLines(input.rounds, input.reviewers, input.findings),
    '',
    `Reviewed up to \`${input.head.slice(0, 12)}\`, the head of this pull request.`,
  ];
  return `${lines.join('\n')}\n`;
}

/**
 * The comment on a pull request that touches a path only a person may merge (decided 2026-11-01).
 * It says so whatever the job's `auto_merge` or the label say.
 */
export function humanMergeText(input: { job: string; files: readonly string[]; label: string }): string {
  const lines = [
    `AgentsAtWork does not merge job \`${input.job}\`: it changes files that a person must merge.`,
    '',
    ...input.files.map((file) => `- \`${file}\``),
    '',
    `Neither the job's \`auto_merge\` nor the \`${input.label}\` label changes that. Please review the pull request and merge it yourself.`,
  ];
  return `${lines.join('\n')}\n`;
}

/**
 * The comment once a person's change request is fixed and pushed (decided 2026-11-01): the
 * engineer's note, and a request to look again and approve, which the merge waits for.
 */
export function reviewAddressedText(input: { job: string; reviewers: readonly string[]; note: string; pipelineMerges: boolean }): string {
  const lines = [
    `${mentions(input.reviewers)}, AgentsAtWork made the changes you requested for job \`${input.job}\`:`,
    '',
    input.note.trim(),
    '',
    `Please review again. Once you approve, ${input.pipelineMerges ? 'AgentsAtWork merges this pull request' : 'it is ready for a person to merge'}.`,
  ];
  return `${lines.join('\n')}\n`;
}

/**
 * The one comment that answers a question (decided 2026-11-01): what answers the review's own
 * text, and each answer to a line comment that could not be posted in its thread.
 */
export function questionAnswerText(input: { reviewers: readonly string[]; summary: string; unposted: readonly { path: string; line: number; answer: string }[] }): string {
  const lines = [`${mentions(input.reviewers)}, AgentsAtWork answers your questions:`];
  if (input.summary.trim() !== '') lines.push('', input.summary.trim());
  for (const one of input.unposted) lines.push('', `On \`${one.path}\` line ${one.line}:`, '', one.answer.trim());
  return `${lines.join('\n')}\n`;
}

/** Each person by their handle, so the code host tells them: `@alice`, `@alice @bob`. */
function mentions(people: readonly string[]): string {
  return people.map((person) => `@${person}`).join(' ');
}

/** The one comment past the cap on questions (decided 2026-09-19). */
export function questionLimitText(input: { job: string; cap: number }): string {
  return `AgentsAtWork has reached its limit of ${input.cap} answered questions on job \`${input.job}\` and will not answer more. Requests for changes are still acted on.\n`;
}

/**
 * The comment on reviews that came after the merge was handed over (decided 2026-11-01): the code
 * host cannot stop them, and the pipeline does not act on them.
 */
export function reviewAfterHandOverText(input: { job: string; reviewers: readonly string[] }): string {
  const to = input.reviewers.length > 0 ? `${mentions(input.reviewers)}, this` : 'This';
  return `${to} pull request for job \`${input.job}\` was already handed over to merge, so AgentsAtWork does not act on your review. Please raise it as a new change.\n`;
}

/** What the review rounds came to, finding by finding. */
/**
 * What the coverage gate found. Coverage never stops a job (decided 2026-09-19), so a shortfall is
 * stated here, with the lines no test runs, for the people who review the pull request.
 */
function coverageLines(coverage: CoverageOutcome): string[] {
  if (coverage.percent === null) return ['The coverage report lists none of the changed lines, so there was nothing to measure.'];
  const topUps = coverage.topUps === 0 ? '' : ` after ${coverage.topUps} round${coverage.topUps === 1 ? '' : 's'} of added tests`;
  const reached = `The tests run ${coverage.percent} percent of the changed lines (${coverage.covered} of ${coverage.total})${topUps}; the aim is ${coverage.target} percent.`;
  if (coverage.percent >= coverage.target) return [reached];
  return [
    `${reached} This is short of the aim. Coverage never stops a job, so these changed lines are left without a test:`,
    '',
    ...coverage.uncovered.map(({ file, lines }) => `- \`${file}\`: ${lines.length === 1 ? 'line' : 'lines'} ${lineRanges(lines)}`),
  ];
}

function reviewLines(rounds: number, reviewers: readonly string[], findings: readonly JobFinding[]): string[] {
  const lines: string[] = [];
  if (rounds === 0) {
    lines.push('This change was not reviewed by the pipeline.');
  } else {
    lines.push(`${rounds} review ${rounds === 1 ? 'round' : 'rounds'} by: ${reviewers.join(', ')}.`, '');

    const resolved = findings.filter((finding) => finding.status === 'resolved');
    const fixed = resolved.filter((finding) => finding.answer === 'fixed');
    const declined = resolved.filter((finding) => finding.answer === 'declined');
    const gone = resolved.filter((finding) => finding.answer === null);
    const open = findings.filter((finding) => finding.status === 'open' && !finding.advisory);
    // On a pull request taken over: a requirement the change may not meet, noted for its author (assumption 123 (g)).
    const advisory = findings.filter((finding) => finding.status === 'open' && finding.advisory);

    if (advisory.length > 0) lines.push('Noted for the author, and blocking nothing: requirements the change may not meet:', '', ...advisory.map(bullet), '');
    if (fixed.length > 0) lines.push('Sent back to the engineer and fixed before the last review:', '', ...fixed.map(bullet), '');
    if (declined.length > 0) {
      lines.push('Declined by the engineer, for a reason the reviewer accepted:', '', ...declined.map((finding) => `${bullet(finding)}. The engineer: ${finding.answerReason}`), '');
    }
    if (gone.length > 0) lines.push('Not sent back to the engineer, and gone by a later review:', '', ...gone.map(bullet), '');
    if (open.length > 0) lines.push('Found by the review and left as they are:', '', ...open.map(bullet));
    else lines.push('The last review left nothing open.');
  }
  return lines;
}

function bullet(finding: JobFinding): string {
  const where = finding.line === null ? finding.file : `${finding.file}:${finding.line}`;
  return `- **${finding.severity}** \`${where}\`: ${finding.title} (${finding.id})`;
}
