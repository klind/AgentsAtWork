import { lastJsonObject } from './verdict.js';

/**
 * What the spec reviewer says about an issue before it becomes a job (DESIGN.md section 14, item 12,
 * decision (c)): one JSON object at the end of its answer. `ok`, or `refuse` with each thing the work
 * needs that no session can reach, why, and how a person supplies it.
 */
export type SpecVerdict = { verdict: 'ok' } | { verdict: 'refuse'; missing: Missing[] };

export interface Missing {
  what: string;
  why: string;
  how: string;
}

/** The shape the prompt shows the spec reviewer, as `{{answer_shape}}`. The runtime keeps it, so it always matches the parser. */
export const ANSWER_SHAPE = [
  'When the agents can build and prove the work with what they will have:',
  '',
  '{"verdict": "ok"}',
  '',
  'When they cannot, one entry per missing thing:',
  '',
  '{"verdict": "refuse", "missing": [{"what": "what is missing", "why": "why the work needs it", "how": "how a person supplies it: attach it to the issue, add it to the repository, or move that part to a follow-up issue"}]}',
].join('\n');

export class SpecVerdictError extends Error {}

export function parseSpecVerdict(answer: string): SpecVerdict {
  const said = lastJsonObject(answer);
  if (said === undefined) throw new SpecVerdictError('the answer holds no JSON object');
  if (said.verdict === 'ok') return { verdict: 'ok' };
  if (said.verdict !== 'refuse') throw new SpecVerdictError('"verdict" must be one of: ok, refuse');
  if (!Array.isArray(said.missing) || said.missing.length === 0) throw new SpecVerdictError('a refusal must list at least one entry under "missing"');
  const missing = said.missing.map((entry: unknown, index: number) => {
    const at = `missing[${index}]`;
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) throw new SpecVerdictError(`${at} is not an object`);
    const one = entry as Record<string, unknown>;
    return { what: text(one, 'what', at), why: text(one, 'why', at), how: text(one, 'how', at) };
  });
  return { verdict: 'refuse', missing };
}

function text(object: Record<string, unknown>, key: string, at: string): string {
  const value = object[key];
  if (typeof value !== 'string' || value.trim() === '') throw new SpecVerdictError(`${at}.${key} must be text`);
  return value.trim();
}

/** The lines of the refusal comment for what the spec reviewer found missing, one problem each. */
export function refusalProblems(missing: readonly Missing[]): string[] {
  return missing.map((one) => `${sentence(one.what)} ${sentence(one.why)} ${sentence(one.how)}`);
}

/** Text with a full stop at its end, unless it already ends a sentence. */
function sentence(text: string): string {
  return /[.!?]$/.test(text) ? text : `${text}.`;
}
