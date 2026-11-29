import { describe, expect, it } from 'vitest';
import { SpecVerdictError, parseSpecVerdict, refusalProblems } from '../../src/runtime/sessions/spec-review.js';

describe("the spec reviewer's answer", () => {
  it('reads ok, and a refusal with each missing thing, from the last JSON object of the answer', () => {
    expect(parseSpecVerdict('Everything is in the repository.\n\n{"verdict": "ok"}')).toEqual({ verdict: 'ok' });
    const refused = parseSpecVerdict(
      'The fixtures must be downloaded.\n{"verdict": "refuse", "missing": [{"what": "Four real filings", "why": "the tests run the parser on them", "how": "Attach them to the issue."}]}',
    );
    expect(refused).toEqual({ verdict: 'refuse', missing: [{ what: 'Four real filings', why: 'the tests run the parser on them', how: 'Attach them to the issue.' }] });
  });

  it('refuses an answer it cannot read, and says what is wrong', () => {
    expect(() => parseSpecVerdict('It looks fine to me.')).toThrow(new SpecVerdictError('the answer holds no JSON object'));
    expect(() => parseSpecVerdict('{"verdict": "maybe"}')).toThrow('"verdict" must be one of: ok, refuse');
    expect(() => parseSpecVerdict('{"verdict": "refuse", "missing": []}')).toThrow('a refusal must list at least one entry under "missing"');
    expect(() => parseSpecVerdict('{"verdict": "refuse", "missing": [{"what": "a key", "why": "", "how": "add it"}]}')).toThrow('missing[0].why must be text');
  });

  it('writes one problem line per missing thing for the refusal comment', () => {
    expect(refusalProblems([{ what: 'Four real filings', why: 'The tests run the parser on them', how: 'Attach them to the issue' }])).toEqual([
      'Four real filings. The tests run the parser on them. Attach them to the issue.',
    ]);
  });
});
