import { describe, expect, it } from 'vitest';
import { workAfterOpening } from '../../src/runtime/pull-request/after-opening.js';
import { approvalText, descriptionStoppedText, humanMergeText, pullRequestText, runtimePart, samePart, withPart } from '../../src/runtime/pull-request/text.js';
import type { LedgerEntry } from '../../src/runtime/store/job-store.js';
import { underPaths } from '../../src/runtime/repo/paths.js';
import type { JobFinding } from '../../src/runtime/sessions/findings.js';
import type { Spec } from '../../src/runtime/spec/spec.js';

const JOB = '1a2b3c4d';
const SPEC: Spec = {
  title: 'Rename a task',
  repo: 'acme/api',
  flow: 'brownfield',
  autoMerge: true,
  approval: 'not_required',
  body: 'Let a client change the title of a task.',
};
const ENGINEER = {
  summary: 'A task takes a new title through `PATCH /tasks/:id`.',
  testPlan: '`renames a task` passes, and the whole suite is green.',
};
const finding = (id: string, severity: JobFinding['severity'], title: string, changes: Partial<JobFinding> = {}): JobFinding => ({
  id,
  role: id.split('-')[0]!,
  round: 1,
  file: 'src/tasks.ts',
  line: 12,
  severity,
  title,
  detail: 'Fix it.',
  status: 'resolved',
  answer: 'fixed',
  answerReason: null,
  declines: 0,
  reply: null,
  advisory: false,
  followUp: null,
  ...changes,
});

describe('the text of a pull request', () => {
  it("takes its title from the spec, says what was asked in the spec's own words, and gives the engineer's account under the engineer's name", () => {
    const { title, body, part } = pullRequestText({ job: JOB, engineer: ENGINEER, spec: SPEC, rounds: 1, reviewers: ['reviewer'], findings: [] });
    expect(title).toBe('Rename a task');
    expect(body).toBe(`<!-- agentsatwork -->\n${part}\n<!-- /agentsatwork -->\n`);
    expect(`${part}\n`).toBe(
      [
        'Job `1a2b3c4d`.',
        '',
        '## What was asked',
        '',
        'Let a client change the title of a task.',
        '',
        "## The engineer's summary",
        '',
        'A task takes a new title through `PATCH /tasks/:id`.',
        '',
        "## The engineer's test plan",
        '',
        '`renames a task` passes, and the whole suite is green.',
        '',
        '## Review',
        '',
        '1 review round by: reviewer.',
        '',
        'The last review left nothing open.',
        '',
        '---',
        'Opened by AgentsAtWork.',
        '',
      ].join('\n'),
    );
  });

  it('says what the proof found for each round, after the coverage, naming at most five failed tests', () => {
    const tests = ['a > one', 'a > two', 'a > three', 'a > four', 'a > five', 'a > six', 'a > seven'];
    const { part } = pullRequestText({
      job: JOB,
      engineer: ENGINEER,
      spec: SPEC,
      rounds: 1,
      reviewers: ['reviewer'],
      findings: [],
      proof: [
        { head: 'f00dfeed1234', published: false, result: 'proven', tests, why: null },
        { head: 'abcdef987654', published: true, result: 'cannot-tell', tests: [], why: 'the build failed with the code undone' },
        { head: '1234567890ab', published: true, result: 'nothing-to-check', tests: [], why: 'the round changed only tests, so there is no code to undo' },
      ],
    });
    expect(part).toContain(
      [
        '## Proof',
        '',
        '- The work before the pull request opened: its tests fail with its code undone, so they check the change: `a > one`, `a > two`, `a > three`, `a > four`, `a > five` and 2 more.',
        '- The round pushed at `abcdef9`: the proof could not tell whether its tests check the change: the build failed with the code undone.',
        '- The round pushed at `1234567`: nothing to prove: the round changed only tests, so there is no code to undo.',
        '',
        '---',
      ].join('\n'),
    );
    // With no proof settled, there is no section.
    expect(pullRequestText({ job: JOB, engineer: ENGINEER, spec: SPEC, rounds: 1, reviewers: ['reviewer'], findings: [], proof: [] }).part).not.toContain('## Proof');
  });

  it('tells, after the pull request opened, each round of work since, with its commit', () => {
    const url = 'https://github.com/acme/api/pull/7';
    const { part } = pullRequestText({
      job: JOB,
      engineer: ENGINEER,
      spec: SPEC,
      rounds: 3,
      reviewers: ['reviewer'],
      findings: [],
      afterOpening: {
        url,
        base: 'main',
        work: [
          { kind: 'ci', checks: ['lint'], commit: 'aaaaaaaaaa11' },
          { kind: 'change-request', reviewer: 'ada', commit: 'bbbbbbbbbb22' },
          { kind: 'question', reviewer: 'ada', replies: 2 },
          { kind: 'conflict', files: ['src/tasks.ts'], commit: 'cccccccccc33' },
          { kind: 'conflict', files: [], commit: 'dddddddddd44' },
          { kind: 'ci', checks: ['build', 'test'], commit: 'eeeeeeeeee55' },
        ],
      },
    });
    expect(part).toContain(
      [
        '## After the pull request opened',
        '',
        `- CI check \`lint\` failed and was fixed in [\`aaaaaaa\`](${url}/commits/aaaaaaaaaa11).`,
        `- The changes ada requested were made in [\`bbbbbbb\`](${url}/commits/bbbbbbbbbb22).`,
        '- The questions of ada were answered in 2 replies.',
        `- A merge conflict with \`main\` was resolved in \`src/tasks.ts\`, in [\`ccccccc\`](${url}/commits/cccccccccc33).`,
        `- \`main\` was merged in, with no file in conflict, in [\`ddddddd\`](${url}/commits/dddddddddd44).`,
        `- CI checks \`build\`, \`test\` failed and were fixed in [\`eeeeeee\`](${url}/commits/eeeeeeeeee55).`,
        '',
        '---',
      ].join('\n'),
    );
    expect(pullRequestText({ job: JOB, engineer: ENGINEER, spec: SPEC, rounds: 1, reviewers: ['reviewer'], findings: [], afterOpening: { url, base: 'main', work: [] } }).part).not.toContain('After the pull request');
  });

  it("finds the runtime's part between its markers, whatever people wrote around it or GitHub's editor did to line ends", () => {
    const body = 'Deploy after #88.\r\n\r\n<!-- agentsatwork -->\r\nJob `x`.\r\n\r\n## Review\r\n<!-- /agentsatwork -->\r\nThanks.';
    expect(runtimePart(body)).toBe('Job `x`.\n\n## Review');
    expect(samePart(runtimePart(body)!, '\nJob `x`.\n\n## Review\n')).toBe(true);
    expect(runtimePart('Job `x`. <!-- agentsatwork --> no end')).toBeNull();
    expect(withPart(body, 'Job `x`.\n\n## Review\n\n2 rounds.')).toBe('Deploy after #88.\r\n\r\n<!-- agentsatwork -->\nJob `x`.\n\n## Review\n\n2 rounds.\n<!-- /agentsatwork -->\r\nThanks.');
  });

  it('says once that the description is no longer kept current, with its last version, markers and all, in a fence longer than any in it', () => {
    const text = descriptionStoppedText({ job: JOB, part: 'Job `x`.\n\n```ts\ncode\n```' });
    expect(text).toContain('AgentsAtWork stopped updating this description for job `1a2b3c4d`');
    expect(text).toContain('````markdown\n<!-- agentsatwork -->\nJob `x`.\n\n```ts\ncode\n```\n<!-- /agentsatwork -->\n````');
  });

  it('reads the rounds of work after the opening from the ledger, each once its push is out', () => {
    let seq = 0;
    const transition = (to: string, event: Record<string, unknown>): LedgerEntry => ({ seq: ++seq, at: '', kind: 'Transition', eventType: event.type as string, from: null, to: to as LedgerEntry['to'], detail: { event } });
    const executed = (detail: Record<string, unknown>): LedgerEntry => ({ seq: ++seq, at: '', kind: 'EffectExecuted', eventType: null, from: null, to: null, detail });
    const ledger = [
      // Before the opening: not told.
      transition('FixingCi', { type: 'BaseNotRed', checks: ['early'], why: '', alsoOnBase: [] }),
      executed({ kind: 'push', pushed: 'early' }),
      transition('AwaitingCi', { type: 'PullRequestOpened' }),
      transition('CheckingBase', { type: 'ChecksFailed', checks: ['lint'] }),
      transition('FixingCi', { type: 'BaseNotRed', checks: ['lint'], why: '', alsoOnBase: [] }),
      executed({ kind: 'session', phase: 'fix_ci' }),
      executed({ kind: 'push', pushed: 'aaa' }),
      // A red base waited out: its fix merged in and pushed by the same effect.
      transition('CheckingBase', { type: 'ChecksFailed', checks: ['test'] }),
      transition('WaitingOnBase', { type: 'BaseRed', checks: ['test'], branch: 'main', commit: 'm1', tests: ['t'], blocking: [] }),
      transition('AwaitingCi', { type: 'BaseFixed' }),
      executed({ kind: 'take-in-base', pushed: 'fff' }),
      transition('AnsweringQuestion', { type: 'QuestionAsked', reviewer: 'ada', reviewIds: [1] }),
      executed({ kind: 'session', replied: 1 }),
      transition('ResolvingConflict', { type: 'ConflictDetected' }),
      executed({ kind: 'session', conflicted: ['src/tasks.ts'] }),
      executed({ kind: 'push', wouldPush: 'bbb' }),
      // Still under way: not told yet.
      transition('AddressingReview', { type: 'ChangesRequested', reviewer: 'bo', reviewIds: [2] }),
    ];
    expect(workAfterOpening(ledger)).toEqual([
      { kind: 'ci', checks: ['lint'], commit: 'aaa' },
      { kind: 'conflict', files: [], commit: 'fff' },
      { kind: 'question', reviewer: 'ada', replies: 1 },
      { kind: 'conflict', files: ['src/tasks.ts'], commit: 'bbb' },
    ]);
  });

  it('names the tracker item and the author when the spec gives them', () => {
    const { body, part } = pullRequestText({ job: JOB, engineer: ENGINEER, spec: { ...SPEC, trackerRef: '#12', author: 'Ada' }, rounds: 0, reviewers: ['reviewer'], findings: [] });
    expect(part.startsWith('Job `1a2b3c4d`, #12, by Ada.\n')).toBe(true);
    expect(body).toContain('This change was not reviewed by the pipeline.');
  });

  it('closes the issue the job was taken from, so GitHub links them and closes it on the merge', () => {
    const { part } = pullRequestText({ job: JOB, engineer: ENGINEER, spec: { ...SPEC, trackerRef: '#12' }, rounds: 0, reviewers: ['reviewer'], findings: [], issue: 12 });
    expect(part.startsWith('Job `1a2b3c4d`, #12.\n\nCloses #12.\n\n## What was asked')).toBe(true);
  });

  it('lists what was fixed, what was declined with its reason, and what was left open', () => {
    const findings = [
      finding('reviewer-1-1', 'High', 'Unchecked input'),
      finding('reviewer-1-2', 'Low', 'Unclear name', { status: 'open', answer: null }),
      finding('security-1-1', 'Critical', 'Token in log', { line: null }),
      finding('reviewer-1-3', 'Medium', 'No changelog number', { answer: 'declined', answerReason: 'The number does not exist yet.', declines: 1 }),
    ];
    const { body } = pullRequestText({ job: JOB, engineer: ENGINEER, spec: SPEC, rounds: 2, reviewers: ['reviewer', 'security'], findings });

    expect(body).toContain('2 review rounds by: reviewer, security.');
    expect(body).toContain(
      'Sent back to the engineer and fixed before the last review:\n\n' +
        '- **High** `src/tasks.ts:12`: Unchecked input (reviewer-1-1)\n' +
        '- **Critical** `src/tasks.ts`: Token in log (security-1-1)\n',
    );
    expect(body).toContain(
      'Declined by the engineer, for a reason the reviewer accepted:\n\n' +
        '- **Medium** `src/tasks.ts:12`: No changelog number (reviewer-1-3). The engineer: The number does not exist yet.\n',
    );
    // Below the teampack's fix_severity, so it was never sent back: it is not claimed as fixed.
    expect(body).toContain('Found by the review and left as they are:\n\n- **Low** `src/tasks.ts:12`: Unclear name (reviewer-1-2)');
  });

  it('says so when a finding that was never sent back is gone by a later review', () => {
    const { body } = pullRequestText({ job: JOB, engineer: ENGINEER, spec: SPEC, rounds: 2, reviewers: ['reviewer'], findings: [finding('reviewer-1-1', 'Low', 'Unclear name', { answer: null })] });
    expect(body).toContain('Not sent back to the engineer, and gone by a later review:\n\n- **Low** `src/tasks.ts:12`: Unclear name (reviewer-1-1)');
  });
});

describe('the text of the approval', () => {
  it('gives the same account of the review as the pull request, and the commit it covers', () => {
    const text = approvalText({ job: JOB, rounds: 2, reviewers: ['reviewer'], findings: [finding('reviewer-1-1', 'High', 'Unchecked input')], head: '0123456789abcdef0123' });
    expect(text).toBe(
      [
        'AgentsAtWork approves job `1a2b3c4d`: its review left nothing to fix, and every required check is green.',
        '',
        '2 review rounds by: reviewer.',
        '',
        'Sent back to the engineer and fixed before the last review:',
        '',
        '- **High** `src/tasks.ts:12`: Unchecked input (reviewer-1-1)',
        '',
        'The last review left nothing open.',
        '',
        'Reviewed up to `0123456789ab`, the head of this pull request.',
        '',
      ].join('\n'),
    );
  });
});

describe('the comment on a pull request a person must merge', () => {
  it('names the files, and says the label does not change it', () => {
    expect(humanMergeText({ job: JOB, files: ['.github/workflows/ci.yml', 'deploy/prod.yml'], label: 'auto-merge' })).toBe(
      [
        'AgentsAtWork does not merge job `1a2b3c4d`: it changes files that a person must merge.',
        '',
        '- `.github/workflows/ci.yml`',
        '- `deploy/prod.yml`',
        '',
        "Neither the job's `auto_merge` nor the `auto-merge` label changes that. Please review the pull request and merge it yourself.",
        '',
      ].join('\n'),
    );
  });
});

describe('the files under a list of paths', () => {
  it('match by the start of the path, ignoring case, with no wildcards', () => {
    const files = ['.github/workflows/ci.yml', 'Deploy/prod.yml', 'src/deploy/x.ts', 'deployment.md', 'src/a.ts'];
    expect(underPaths(files, ['.github/workflows/', 'deploy/'])).toEqual(['.github/workflows/ci.yml', 'Deploy/prod.yml']);
    expect(underPaths(files, ['**/*.yml'])).toEqual([]);
    expect(underPaths(files, [])).toEqual([]);
  });
});
