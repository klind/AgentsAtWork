import { describe, expect, it } from 'vitest';
import { RequirementsError, parseRequirements } from '../../src/runtime/sessions/requirements.js';

describe("reading the plan's Requirements", () => {
  it('takes the numbered list under the Requirements heading, up to the next heading', () => {
    const plan = [
      '# Plan',
      '',
      '## Requirements',
      '',
      '1. Answer 200 on `/health` when the database',
      '   is reachable.',
      '2) Answer 503 when it is down.',
      '3. [ ] Log each call.',
      '',
      '## Files',
      '',
      '1. src/health.ts',
    ].join('\n');
    expect(parseRequirements(plan)).toEqual([
      { id: '1', text: 'Answer 200 on `/health` when the database is reachable.' },
      { id: '2', text: 'Answer 503 when it is down.' },
      { id: '3', text: 'Log each call.' },
    ]);
  });

  it('takes a heading of any level whose text starts with Requirements', () => {
    expect(parseRequirements('### Requirements (from the spec)\n1. One.\n')).toEqual([{ id: '1', text: 'One.' }]);
  });

  it('refuses a plan without the heading, one with bullets only, and a number used twice', () => {
    expect(() => parseRequirements('# Plan\n\n1. One.\n')).toThrow(new RequirementsError('it has no heading named Requirements'));
    expect(() => parseRequirements('## Requirements\n\n- One.\n- Two.\n')).toThrow('its Requirements section has no numbered list (1. 2. 3.)');
    expect(() => parseRequirements('## Requirements\n\n1. One.\n1. Two.\n')).toThrow('its Requirements list has the number 1 twice');
  });
});
