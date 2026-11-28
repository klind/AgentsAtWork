import { describe, expect, it } from 'vitest';
import type { Review } from '../../src/adapters/forge/forge.js';
import { nextReview, requestingChanges } from '../../src/runtime/pull-request/reviews.js';

const review = (id: number, state: string, author: string, body = '', comments: Review['comments'] = []): Review => ({ id, state, author, body, comments });
const NONE = { changeRequest: null, question: null };
const PIPELINE = ['Coder-Bot', 'reviewer-bot'];

describe("picking the person's review to act on", () => {
  it('takes every change request not acted on yet, oldest first, and skips the pipeline accounts whatever the case of the name', () => {
    const reviews = [review(3, 'CHANGES_REQUESTED', 'bob', 'New'), review(1, 'CHANGES_REQUESTED', 'alice', 'Old'), review(4, 'CHANGES_REQUESTED', 'coder-bot', 'Ours')];
    expect(nextReview(reviews, PIPELINE, NONE)).toEqual({ type: 'ChangesRequested', reviewer: 'bob', reviewIds: [1, 3] });
    expect(nextReview(reviews, PIPELINE, { changeRequest: 1, question: null })).toEqual({ type: 'ChangesRequested', reviewer: 'bob', reviewIds: [3] });
  });

  it('puts the change requests before the questions, and takes the questions once the change requests are handled', () => {
    const reviews = [review(2, 'CHANGES_REQUESTED', 'alice', 'Fix it'), review(5, 'COMMENTED', 'bob', 'Why?'), review(6, 'COMMENTED', 'carol', 'And?')];
    expect(nextReview(reviews, PIPELINE, NONE)).toMatchObject({ type: 'ChangesRequested', reviewIds: [2] });
    expect(nextReview(reviews, PIPELINE, { changeRequest: 2, question: null })).toEqual({ type: 'QuestionAsked', reviewer: 'carol', reviewIds: [5, 6] });
    expect(nextReview(reviews, PIPELINE, { changeRequest: 2, question: 6 })).toBeNull();
  });

  it('takes a comment-only review as a question only when it says something', () => {
    const line = { id: 9, thread: 9, path: 'a.ts', line: 1, body: 'Why?' };
    expect(nextReview([review(5, 'COMMENTED', 'bob', '  ')], PIPELINE, NONE)).toBeNull();
    expect(nextReview([review(5, 'COMMENTED', 'bob', '', [line])], PIPELINE, NONE)).toMatchObject({ type: 'QuestionAsked', reviewIds: [5] });
  });

  it('counts a change request as standing until its author approves or it is dismissed, as GitHub does', () => {
    const reviews = [review(2, 'APPROVED', 'alice'), review(5, 'CHANGES_REQUESTED', 'alice', 'Fix'), review(6, 'CHANGES_REQUESTED', 'bob', 'Also'), review(7, 'APPROVED', 'carol'), review(8, 'COMMENTED', 'alice', 'Hmm')];
    expect(requestingChanges(reviews, PIPELINE)).toEqual(['alice', 'bob']);
    const later = [...reviews, review(9, 'APPROVED', 'ALICE'), review(10, 'CHANGES_REQUESTED', 'coder-bot', 'Ours')];
    expect(requestingChanges(later, PIPELINE)).toEqual(['bob']);
    expect(requestingChanges(later.map((one) => (one.id === 6 ? { ...one, state: 'DISMISSED' } : one)), PIPELINE)).toEqual([]);
  });

  it('ignores approvals, dismissed reviews, and reviews whose account is gone', () => {
    expect(nextReview([review(1, 'APPROVED', 'alice', 'Fine'), review(2, 'DISMISSED', 'alice', 'Fix'), review(3, 'CHANGES_REQUESTED', '', 'Fix')], PIPELINE, NONE)).toBeNull();
  });
});
