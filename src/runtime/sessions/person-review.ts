import { lastJsonObject } from './verdict.js';

/**
 * What the engineer says at the end of a session on a person's review (decided 2026-11-01), one
 * JSON object in its final message, the way it answers the reviewers' findings.
 */
export type ReviewOutcome = { outcome: 'changed'; note: string } | { outcome: 'needs_person'; reason: string };

export interface QuestionAnswers {
  /** One answer per line comment, in that comment's thread. */
  replies: { commentId: number; answer: string }[];
  /** What answers the review's own text, or fits no single line. Empty when there is nothing. */
  summary: string;
}

export class PersonReviewError extends Error {}

/** `{"outcome": "changed", "note": "..."}` or `{"outcome": "needs_person", "reason": "..."}`. */
export function parseReviewOutcome(answer: string): ReviewOutcome {
  const said = lastJsonObject(answer);
  if (said === undefined) throw new PersonReviewError('the answer holds no JSON object');
  if (said.outcome === 'changed') return { outcome: 'changed', note: text(said, 'note') };
  if (said.outcome === 'needs_person') return { outcome: 'needs_person', reason: text(said, 'reason') };
  throw new PersonReviewError('"outcome" must be one of: changed, needs_person');
}

/**
 * `{"replies": [{"comment_id": 123, "answer": "..."}], "summary": "..."}`. `sentIds` are the line
 * comments the engineer was sent; a reply to any other is refused, and each is answered at most once.
 */
export function parseQuestionAnswers(answer: string, sentIds: readonly number[]): QuestionAnswers {
  const said = lastJsonObject(answer);
  if (said === undefined) throw new PersonReviewError('the answer holds no JSON object');
  if (!Array.isArray(said.replies)) throw new PersonReviewError('the JSON object has no "replies" list');
  if (typeof said.summary !== 'string') throw new PersonReviewError('"summary" must be text, empty when there is nothing to say');
  const replies = said.replies.map((entry: unknown, index: number) => {
    const at = `replies[${index}]`;
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) throw new PersonReviewError(`${at} is not an object`);
    const one = entry as Record<string, unknown>;
    const commentId = one.comment_id;
    if (typeof commentId !== 'number' || !sentIds.includes(commentId)) throw new PersonReviewError(`${at}.comment_id is ${String(commentId)}, which is not a comment you were sent`);
    return { commentId, answer: text(one, 'answer', at) };
  });
  for (const id of sentIds) {
    if (replies.filter((reply) => reply.commentId === id).length > 1) throw new PersonReviewError(`"replies" answers comment ${id} more than once`);
  }
  if (replies.length === 0 && said.summary.trim() === '') throw new PersonReviewError('there are no replies and the summary is empty, so nothing answers the question');
  return { replies, summary: said.summary };
}

function text(object: Record<string, unknown>, key: string, at?: string): string {
  const value = object[key];
  if (typeof value !== 'string' || value.trim() === '') throw new PersonReviewError(`${at === undefined ? '' : `${at}.`}${key} must be text`);
  return value;
}
