import { describe, expect, it } from 'vitest';
import { VerdictError, fixedSeverities, isFixable, parseVerdict } from '../../src/runtime/sessions/verdict.js';

const FINDING = { file: 'src/app.ts', line: 12, severity: 'High', title: 'Unchecked input', detail: 'Validate the id before the query.' };
const answer = (findings: unknown, earlier: unknown = [], requirements: unknown = []) => JSON.stringify({ earlier, findings, requirements });
const found = (text: string) => parseVerdict(text, [], []).findings;

describe('reading a reviewer verdict', () => {
  it('takes the findings as written', () => {
    expect(found(answer([FINDING, { ...FINDING, line: null, severity: 'Low' }]))).toEqual([FINDING, { ...FINDING, line: null, severity: 'Low' }]);
    expect(parseVerdict('{"earlier": [], "findings": [], "requirements": []}', [], [])).toEqual({ earlier: [], findings: [], requirements: [] });
  });

  it('finds the object inside a code fence, after other text, and takes the last one', () => {
    expect(found(`I checked everything.\n\`\`\`json\n${answer([FINDING])}\n\`\`\`\n`)).toEqual([FINDING]);
    expect(found(`First draft: ${answer([FINDING])}\nFinal: ${answer([])}`)).toEqual([]);
    expect(found(answer([{ ...FINDING, detail: 'Braces in text: if (x) { return; }' }]))[0]!.detail).toContain('{ return; }');
  });

  it('refuses an answer without a verdict', () => {
    expect(() => found('Looks good to me!')).toThrow(VerdictError);
    expect(() => found('Looks good to me!')).toThrow('the answer holds no JSON object');
    expect(() => found('{"verdict": "APPROVE"}')).toThrow('the JSON object has no "findings" list');
    expect(() => found('{"findings": []}')).toThrow('the JSON object has no "earlier" list');
    expect(() => found('{"findings": [], "earlier": []}')).toThrow('the JSON object has no "requirements" list');
  });

  it('refuses a finding it cannot place or grade, naming it', () => {
    expect(() => found(answer([FINDING, { ...FINDING, severity: 'Blocker' }]))).toThrow('findings[1].severity must be one of: Critical, High, Medium, Low');
    expect(() => found(answer([{ ...FINDING, line: 0 }]))).toThrow('findings[0].line must be a line number, or null for the whole file');
    expect(() => found(answer([{ ...FINDING, file: '' }]))).toThrow('findings[0].file must be text');
    expect(() => found(answer(['broken']))).toThrow('findings[0] is not an object');
  });

  it('takes its word on each earlier finding, with the reason for one it keeps open', () => {
    const earlier = [
      { id: 'reviewer-1-1', status: 'resolved' },
      { id: 'reviewer-1-2', status: 'still_open', detail: 'The number is known: it is in the branch name.' },
    ];
    expect(parseVerdict(answer([], earlier), ['reviewer-1-1', 'reviewer-1-2'], []).earlier).toEqual(earlier);
  });

  it('refuses a verdict that leaves an earlier finding out, names one it was not given, or keeps one open without saying why', () => {
    const ids = ['reviewer-1-1', 'reviewer-1-2'];
    const resolved = (id: string) => ({ id, status: 'resolved' });
    expect(() => parseVerdict(answer([], [resolved('reviewer-1-1')]), ids, [])).toThrow('"earlier" says nothing of reviewer-1-2');
    expect(() => parseVerdict(answer([], [resolved('reviewer-1-1'), resolved('reviewer-1-1'), resolved('reviewer-1-2')]), ids, [])).toThrow(
      '"earlier" speaks of reviewer-1-1 2 times',
    );
    expect(() => parseVerdict(answer([], [resolved('reviewer-9-9')]), ids, [])).toThrow('earlier[0].id is reviewer-9-9, which is not an earlier finding you were given');
    expect(() => parseVerdict(answer([], [{ id: 'reviewer-1-1', status: 'still_open' }, resolved('reviewer-1-2')]), ids, [])).toThrow('earlier[0].detail must be text');
    expect(() => parseVerdict(answer([], [{ id: 'reviewer-1-1', status: 'wontfix' }, resolved('reviewer-1-2')]), ids, [])).toThrow(
      'earlier[0].status must be one of: resolved, still_open',
    );
  });

  it('sends back the severity the teampack names and everything more severe', () => {
    const sent = (least: 'Critical' | 'High' | 'Medium' | 'Low') =>
      ['Critical', 'High', 'Medium', 'Low'].map((severity) => isFixable(found(answer([{ ...FINDING, severity }]))[0]!, least));
    expect(sent('Low')).toEqual([true, true, true, true]);
    expect(sent('Medium')).toEqual([true, true, true, false]);
    expect(sent('High')).toEqual([true, true, false, false]);
    expect(sent('Critical')).toEqual([true, false, false, false]);
    expect(fixedSeverities('Medium')).toEqual(['Critical', 'High', 'Medium']);
  });
});

describe('the requirements a reviewer ticks off', () => {
  const plan = ['1', '2', '3'];
  const done = (id: string) => ({ id, status: 'done', note: `in health.ts, for ${id}` });

  it("takes its word on each of the plan's requirements, and on those of the spec the plan leaves out", () => {
    const requirements = [
      done('1'),
      { id: '2', status: 'deferred', note: 'The spec says: "Metrics come in a later change."' },
      { id: '3', status: 'missing', note: 'No 503 when the database is down.' },
      { id: 'S1', text: 'The endpoint needs no login.', status: 'missing' },
    ];
    const findings = [
      { ...FINDING, title: 'No 503', requirement: '3' },
      { ...FINDING, title: 'Login required', requirement: 'S1' },
    ];
    expect(parseVerdict(answer(findings, [], requirements), [], plan)).toEqual({
      earlier: [],
      findings,
      requirements: [
        { id: '1', status: 'done', note: 'in health.ts, for 1', text: null },
        { id: '2', status: 'deferred', note: 'The spec says: "Metrics come in a later change."', text: null },
        { id: '3', status: 'missing', note: 'No 503 when the database is down.', text: null },
        { id: 'S1', status: 'missing', note: null, text: 'The endpoint needs no login.' },
      ],
    });
  });

  it('takes a missing requirement named on an earlier finding the reviewer keeps open', () => {
    const earlier = [{ id: 'reviewer-1-1', status: 'still_open', detail: 'Still no 503.', requirement: '3' }];
    const verdict = parseVerdict(answer([], earlier, [done('1'), done('2'), { id: '3', status: 'missing' }]), ['reviewer-1-1'], plan);
    expect(verdict.earlier).toEqual(earlier);
  });

  it('refuses a missing requirement no finding names', () => {
    expect(() => parseVerdict(answer([FINDING], [], [done('1'), done('2'), { id: '3', status: 'missing' }]), [], plan)).toThrow(
      'requirement 3 is missing, but no finding names it: add a finding with "requirement": "3", or name it on an earlier finding you keep still_open',
    );
  });

  it('refuses a list that leaves out a plan item, names one twice, or names one that is not there', () => {
    expect(() => parseVerdict(answer([], [], [done('1'), done('2')]), [], plan)).toThrow(`"requirements" says nothing of the plan's requirement 3`);
    expect(() => parseVerdict(answer([], [], [done('1'), done('1'), done('2'), done('3')]), [], plan)).toThrow('"requirements" speaks of 1 2 times');
    expect(() => parseVerdict(answer([], [], [done('1'), done('2'), done('3'), done('4')]), [], plan)).toThrow(
      "requirements[3].id is 4, which is neither a number of the plan's Requirements nor an id S1, S2, ... for one the list leaves out",
    );
  });

  it('refuses a deferred requirement without the spec words, a spec item without its text, and an unknown status', () => {
    expect(() => parseVerdict(answer([], [], [done('1'), done('2'), { id: '3', status: 'deferred' }]), [], plan)).toThrow('requirements[2].note must be text');
    expect(() => parseVerdict(answer([], [], [done('1'), done('2'), done('3'), { id: 'S1', status: 'done' }]), [], plan)).toThrow('requirements[3].text must be text');
    expect(() => parseVerdict(answer([], [], [done('1'), done('2'), { id: '3', status: 'partial' }]), [], plan)).toThrow(
      'requirements[2].status must be one of: done, missing, deferred',
    );
  });

  it('refuses a finding that names a requirement the list does not have', () => {
    expect(() => parseVerdict(answer([{ ...FINDING, requirement: 'S7' }], [], [done('1'), done('2'), done('3')]), [], plan)).toThrow(
      'findings[0].requirement is S7, which is not in your "requirements" list',
    );
  });
});
