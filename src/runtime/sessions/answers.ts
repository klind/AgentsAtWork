import { lastJsonObject } from './verdict.js';

/** What the engineer says of one finding it was sent: fixed, or declined with its reason. */
export type Answer = { id: string; answer: 'fixed' } | { id: string; answer: 'declined'; reason: string };

export class AnswersError extends Error {}

/**
 * Read the answers an engineer ends its fix session with (decided 2026-10-12): one JSON object,
 * `{"answers": [...]}`, found in the text the way a reviewer's verdict is. `sentIds` are the ids of
 * the findings it was sent. Each must be answered once, no other id may be, and a declined finding
 * must carry its reason: the reviewer reads it in the next round.
 */
export function parseAnswers(answer: string, sentIds: readonly string[]): Answer[] {
  const said = lastJsonObject(answer);
  if (said === undefined) throw new AnswersError('the answer holds no JSON object');
  if (!Array.isArray(said.answers)) throw new AnswersError('the JSON object has no "answers" list');

  const answers = said.answers.map((entry: unknown, index: number): Answer => {
    const at = `answers[${index}]`;
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) throw new AnswersError(`${at} is not an object`);
    const one = entry as Record<string, unknown>;
    const text = (key: string): string => {
      const value = one[key];
      if (typeof value !== 'string' || value.trim() === '') throw new AnswersError(`${at}.${key} must be text`);
      return value;
    };
    const id = text('id');
    if (!sentIds.includes(id)) throw new AnswersError(`${at}.id is ${id}, which is not a finding you were sent`);
    if (one.answer === 'fixed') return { id, answer: 'fixed' };
    if (one.answer === 'declined') return { id, answer: 'declined', reason: text('reason') };
    throw new AnswersError(`${at}.answer must be one of: fixed, declined`);
  });
  for (const id of sentIds) {
    const times = answers.filter((entry) => entry.id === id).length;
    if (times === 0) throw new AnswersError(`"answers" says nothing of ${id}`);
    if (times > 1) throw new AnswersError(`"answers" speaks of ${id} ${times} times`);
  }
  return answers;
}
