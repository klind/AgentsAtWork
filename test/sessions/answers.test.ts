import { describe, expect, it } from 'vitest';
import { AnswersError, parseAnswers } from '../../src/runtime/sessions/answers.js';

const IDS = ['reviewer-1-1', 'reviewer-1-2'];
const said = (answers: unknown) => JSON.stringify({ answers });
const FIXED = { id: 'reviewer-1-1', answer: 'fixed' };
const DECLINED = { id: 'reviewer-1-2', answer: 'declined', reason: 'The number does not exist before the pull request does.' };

describe("reading an engineer's answers to the findings", () => {
  it('takes each answer as written, with the reason of a declined finding', () => {
    expect(parseAnswers(said([FIXED, DECLINED]), IDS)).toEqual([FIXED, DECLINED]);
    expect(parseAnswers(`All done.\n\`\`\`json\n${said([FIXED, DECLINED])}\n\`\`\``, IDS)).toEqual([FIXED, DECLINED]);
  });

  it('drops a reason given for a fixed finding', () => {
    expect(parseAnswers(said([{ ...FIXED, reason: 'As asked.' }]), ['reviewer-1-1'])).toEqual([FIXED]);
  });

  it('refuses an answer that is not the answers', () => {
    expect(() => parseAnswers('Fixed everything!', IDS)).toThrow(AnswersError);
    expect(() => parseAnswers('Fixed everything!', IDS)).toThrow('the answer holds no JSON object');
    expect(() => parseAnswers('{"done": true}', IDS)).toThrow('the JSON object has no "answers" list');
  });

  it('refuses answers that leave a finding out, name one that was not sent, or decline without a reason', () => {
    expect(() => parseAnswers(said([FIXED]), IDS)).toThrow('"answers" says nothing of reviewer-1-2');
    expect(() => parseAnswers(said([FIXED, FIXED, DECLINED]), IDS)).toThrow('"answers" speaks of reviewer-1-1 2 times');
    expect(() => parseAnswers(said([FIXED, { ...DECLINED, id: 'reviewer-3-1' }]), IDS)).toThrow('answers[1].id is reviewer-3-1, which is not a finding you were sent');
    expect(() => parseAnswers(said([FIXED, { id: 'reviewer-1-2', answer: 'declined' }]), IDS)).toThrow('answers[1].reason must be text');
    expect(() => parseAnswers(said([FIXED, { id: 'reviewer-1-2', answer: 'skipped' }]), IDS)).toThrow('answers[1].answer must be one of: fixed, declined');
  });
});
