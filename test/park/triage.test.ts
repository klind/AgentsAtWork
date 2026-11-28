import { describe, expect, it } from 'vitest';
import { TriageError, parseTriage, triageText, type Triage } from '../../src/runtime/park/triage.js';
import { explanationText, triageOfPark } from '../../src/runtime/park/told.js';
import type { LedgerEntry } from '../../src/runtime/store/job-store.js';

const ANSWER: Triage = {
  headline: 'Bring main into the job\'s branch, then resume.',
  summary: 'GitHub sees a conflict with main, though the job had merged main. Main most likely moved again.',
  steps: [
    { kind: 'check', title: 'Look at the conflict', text: 'Open the pull request and look at the box at the bottom.', links: [{ label: 'PR #10', url: 'https://github.com/acme/api/pull/10' }] },
    { kind: 'option', title: 'Let the engineer merge again', text: 'Nothing to do here; Resume does it.', recommended: true },
    { kind: 'option', title: 'Resolve it yourself', text: 'Merge main into the branch and push it.', commands: ['git fetch origin', 'git checkout -B agentsatwork/x origin/agentsatwork/x'] },
    { kind: 'resume', title: 'Resume', text: 'Press Resume on the job page. The engineer merges main again (about $2).' },
  ],
};

const reason = (answer: unknown): string => {
  try {
    parseTriage(typeof answer === 'string' ? answer : JSON.stringify(answer));
  } catch (error) {
    if (error instanceof TriageError) return error.message;
    throw error;
  }
  throw new Error('expected the answer to be refused');
};

describe('the triage answer', () => {
  it('is read as it was given, in a json fence or not', () => {
    expect(parseTriage(JSON.stringify(ANSWER))).toEqual(ANSWER);
    expect(parseTriage(`Here it is:\n\n\`\`\`json\n${JSON.stringify(ANSWER)}\n\`\`\``)).toEqual(ANSWER);
  });

  it('must end with the one step that says what Resume does', () => {
    expect(reason({ ...ANSWER, steps: ANSWER.steps.slice(0, 3) })).toBe('the last step, and only the last, must be of kind "resume": what Resume does next and what it costs');
    expect(reason({ ...ANSWER, steps: [ANSWER.steps[3], ...ANSWER.steps] })).toBe('the last step, and only the last, must be of kind "resume": what Resume does next and what it costs');
    expect(reason({ ...ANSWER, steps: [] })).toBe('"steps" must be a list of at least one step');
  });

  it('recommends exactly one of several ways out, and only a way out', () => {
    const steps = ANSWER.steps.map((one) => ({ ...one, recommended: one.kind === 'option' ? true : undefined }));
    expect(reason({ ...ANSWER, steps })).toBe('of the "option" steps, exactly one must have "recommended": true');
    expect(reason({ ...ANSWER, steps: [{ ...ANSWER.steps[0], recommended: true }, ANSWER.steps[3]] })).toBe('step 1: only an "option" can be recommended');
    expect(reason({ ...ANSWER, steps: [ANSWER.steps[1], ANSWER.steps[3]] })).toBe('a single "option" is no choice: make it a "step", or give the other ways out');
  });

  it('wants a headline of one short line, words in every step, and real addresses', () => {
    expect(reason({ ...ANSWER, headline: 'x'.repeat(161) })).toBe('the answer: "headline" is 161 characters long; at most 160');
    expect(reason({ ...ANSWER, headline: 'one\ntwo' })).toBe('"headline" must be one line');
    expect(reason({ ...ANSWER, summary: '' })).toBe('the answer has no "summary" text');
    expect(reason({ ...ANSWER, steps: [{ kind: 'resume', title: 'Resume' }] })).toBe('step 1 has no "text" text');
    expect(reason({ ...ANSWER, steps: [{ kind: 'later', title: 'x', text: 'y' }] })).toBe('step 1 has "kind" "later"; it must be one of check, option, step, resume');
    expect(reason({ ...ANSWER, steps: [{ ...ANSWER.steps[3], links: [{ label: 'page', url: 'the dashboard' }] }] })).toBe('step 1, link 1: "url" must be an http or https address');
    expect(reason({ ...ANSWER, steps: [{ ...ANSWER.steps[3], commands: ['git fetch origin\ngit merge'] }] })).toBe('step 1: "commands" must be a list of one-line commands');
    expect(reason('I could not find out why.')).toBe('the answer is not one JSON object');
  });

  it('is laid out the same way on GitHub and in Slack', () => {
    const markdown = triageText(ANSWER, 'markdown');
    expect(markdown).toBe(
      [
        '**Bring main into the job\'s branch, then resume.**',
        '',
        'GitHub sees a conflict with main, though the job had merged main. Main most likely moved again.',
        '',
        '1. Check: **Look at the conflict**. Open the pull request and look at the box at the bottom.',
        '   [PR #10](https://github.com/acme/api/pull/10)',
        '2. Recommended: **Let the engineer merge again**. Nothing to do here; Resume does it.',
        '3. Or: **Resolve it yourself**. Merge main into the branch and push it.',
        '',
        '```',
        'git fetch origin',
        'git checkout -B agentsatwork/x origin/agentsatwork/x',
        '```',
        '4. **Resume**. Press Resume on the job page. The engineer merges main again (about $2).',
      ].join('\n'),
    );
    const slack = triageText(ANSWER, 'slack');
    expect(slack).toContain('*Bring main into the job\'s branch, then resume.*');
    expect(slack).toContain('<https://github.com/acme/api/pull/10|PR #10>');
  });
});

describe('the explanation of a park', () => {
  const entry = (seq: number, kind: LedgerEntry['kind'], detail: Record<string, unknown>, to: LedgerEntry['to'] = null, from: LedgerEntry['from'] = null): LedgerEntry => ({
    seq,
    at: `2026-11-21T10:0${seq}:00.000Z`,
    kind,
    eventType: kind === 'Transition' ? 'Fault' : null,
    from,
    to,
    detail,
  });

  it('is the triage of the last park, or why it could not be written, or nothing when none ran', () => {
    const first = [entry(1, 'Transition', {}, 'NeedsHuman', 'Reviewing'), entry(2, 'EffectExecuted', { kind: 'triage', triage: ANSWER })];
    expect(triageOfPark(first)).toEqual({ triage: ANSWER });
    const again = [...first, entry(3, 'Transition', {}, 'Reviewing', 'NeedsHuman'), entry(4, 'Transition', {}, 'NeedsHuman', 'Reviewing')];
    expect(triageOfPark(again)).toBeNull();
    const failed = [...again, entry(5, 'EffectExecuted', { kind: 'triage', failure: 'the triage session failed (rate-limit)' })];
    expect(triageOfPark(failed)).toEqual({ missing: 'the triage session failed (rate-limit)' });
    expect(explanationText({ missing: 'the triage session failed (rate-limit)' }, 'markdown')).toBe('No explanation could be written: the triage session failed (rate-limit).');
  });
});
