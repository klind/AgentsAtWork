import type { Review } from '../../adapters/forge/forge.js';
import type { EventOf } from '../machine/events.js';

/**
 * The people's reviews the job is to act on next, read as the earlier pipeline reads them (decided
 * 2026-11-01): every change request not acted on yet, and when there is none, every question not
 * acted on yet, taken together in one session. A question is a review that only comments, with a
 * text or a comment on a line. Reviews by the pipeline's own accounts are not a person's.
 */
export function nextReview(
  reviews: readonly Review[],
  /** The coder's and the reviewer's accounts. */
  pipeline: readonly string[],
  handled: { changeRequest: number | null; question: number | null },
): EventOf<'ChangesRequested'> | EventOf<'QuestionAsked'> | null {
  const ours = new Set(pipeline.map((login) => login.toLowerCase()));
  const people = reviews.filter((review) => review.author !== '' && !ours.has(review.author.toLowerCase())).sort((a, b) => a.id - b.id);

  const changes = people.filter((review) => review.state === 'CHANGES_REQUESTED' && review.id > (handled.changeRequest ?? 0));
  if (changes.length > 0) return { type: 'ChangesRequested', reviewer: changes.at(-1)!.author, reviewIds: changes.map((review) => review.id) };
  const questions = people.filter((review) => review.state === 'COMMENTED' && review.id > (handled.question ?? 0) && (review.body.trim() !== '' || review.comments.length > 0));
  if (questions.length > 0) return { type: 'QuestionAsked', reviewer: questions.at(-1)!.author, reviewIds: questions.map((review) => review.id) };
  return null;
}

/**
 * The people whose change requests still stand, as GitHub counts them (decided 2026-11-01): those
 * whose latest review that approves or requests changes requests changes. A comment changes
 * nothing, and a dismissed change request no longer counts.
 */
export function requestingChanges(reviews: readonly Review[], pipeline: readonly string[]): string[] {
  const ours = new Set(pipeline.map((login) => login.toLowerCase()));
  const latest = new Map<string, Review>();
  for (const review of [...reviews].sort((a, b) => a.id - b.id)) {
    if (review.author === '' || ours.has(review.author.toLowerCase())) continue;
    if (review.state === 'APPROVED' || review.state === 'CHANGES_REQUESTED') latest.set(review.author.toLowerCase(), review);
  }
  return [...latest.values()].filter((review) => review.state === 'CHANGES_REQUESTED').map((review) => review.author);
}
