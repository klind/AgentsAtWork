import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { InterviewNotFoundError, InterviewStore, type NewInterview } from '../../src/runtime/store/interview-store.js';
import { LEASE_GRACE_MS, LEASE_MS } from '../../src/runtime/store/job-store.js';
import { Scenario } from '../support/scenario.js';

/**
 * The interviews on the dashboard (DESIGN.md section 14, item 122), as the database keeps them. Runs
 * on SQLite and, with `npm run test:postgres`, on Postgres.
 */
let scenario: Scenario;
let clock: number;
let a: InterviewStore;
let b: InterviewStore;

const NEW: NewInterview = { person: 'Ada@Example.com', repo: 'acme/shop', flow: 'greenfield', prdName: 'prd.md', prd: '# Shop\n\nSell things.\n' };

beforeEach(async () => {
  scenario = await Scenario.start();
  clock = Date.parse('2026-11-29T12:00:00Z');
  a = new InterviewStore(scenario.db, { runnerId: 'host-a:/srv/aaw', now: () => new Date(clock) });
  b = new InterviewStore(scenario.db, { runnerId: 'host-b:/srv/aaw', now: () => new Date(clock) });
});

afterEach(async () => {
  await scenario.close();
});

describe('an interview', () => {
  it('starts held by the runtime that made it, with its opening turn due', async () => {
    const interview = await a.create(NEW);
    expect(interview).toMatchObject({ person: 'ada@example.com', repo: 'acme/shop', flow: 'greenfield', step: 'interview', status: 'working', pending: null, trd: null, runnerId: 'host-a:/srv/aaw' });
    expect((await a.due()).map((one) => one.id)).toEqual([interview.id]);
    expect(await b.due()).toEqual([]);
    expect(a.holds(interview)).toBe(true);
    expect(b.holds(interview)).toBe(false);
  });

  it('takes the person\'s message only while it waits for them, and sends it with the next turn', async () => {
    const interview = await a.create(NEW);
    expect(await a.reply(interview.id, 'too early')).toBe(false);
    expect(await a.update(interview.id, 'working', { status: 'waiting', interviewSession: 's-1' })).toBe(true);
    await a.say(interview.id, 'interviewer', 'What is it called?');
    expect(await a.reply(interview.id, 'Shop')).toBe(true);
    expect(await a.reply(interview.id, 'twice')).toBe(false);
    expect(await a.get(interview.id)).toMatchObject({ status: 'working', pending: 'Shop', interviewSession: 's-1' });
    expect((await a.messages(interview.id)).map((message) => [message.author, message.text])).toEqual([
      ['interviewer', 'What is it called?'],
      ['person', 'Shop'],
    ]);
  });

  it('runs a failed turn again only on request', async () => {
    const interview = await a.create(NEW);
    await a.update(interview.id, 'working', { status: 'failed', error: 'the tool stopped' });
    expect(await a.due()).toEqual([]);
    expect(await a.retry(interview.id)).toBe(true);
    expect(await a.get(interview.id)).toMatchObject({ status: 'working', error: null });
  });

  it('is renewed by its holder and never taken over by another runtime, which says it is stranded', async () => {
    const interview = await a.create(NEW);
    clock += LEASE_MS + LEASE_GRACE_MS + 1000;
    await b.claim();
    const later = await b.get(interview.id);
    expect(later.runnerId).toBe('host-a:/srv/aaw');
    expect(b.stranded(later)).toBe(true);
    expect(a.stranded(later)).toBe(false);
    await a.claim();
    expect((await a.get(interview.id)).leaseUntil).toBe(new Date(clock + LEASE_MS).toISOString());
  });

  it('is renewed by a paused holder, which takes no interview nobody holds', async () => {
    const own = await a.create(NEW);
    const loose = await b.create(NEW);
    await scenario.db.updateTable('interviews').set({ runner_id: null, lease_until: null }).where('id', '=', loose.id).execute();
    clock += LEASE_MS;
    await a.renew();
    expect((await a.get(own.id)).leaseUntil).toBe(new Date(clock + LEASE_MS).toISOString());
    expect((await a.get(loose.id)).runnerId).toBeNull();
    await a.claim();
    expect((await a.get(loose.id)).runnerId).toBe('host-a:/srv/aaw');
  });
});

describe('filing and deleting', () => {
  const reviewed = async () => {
    const interview = await a.create(NEW);
    await a.update(interview.id, 'working', { status: 'waiting', step: 'review', trd: '---\ntitle: Shop\n---\n# Shop\n' });
    return interview;
  };

  it('files once, only after the check passed, and lets the interview go', async () => {
    const early = await a.create(NEW);
    await a.update(early.id, 'working', { status: 'waiting' });
    expect(await a.startFiling(early.id)).toBe(false);

    const interview = await reviewed();
    expect(await a.startFiling(interview.id)).toBe(true);
    expect(await a.startFiling(interview.id)).toBe(false);
    await a.filed(interview.id, { number: 7, url: 'https://github.com/acme/shop/issues/7' }, { autoMerge: false, approval: 'not_required' });
    expect(await a.get(interview.id)).toMatchObject({ status: 'filed', issueNumber: 7, autoMerge: false, approval: 'not_required', runnerId: null });
    expect(await a.personOfFiledIssue('acme/shop', 7)).toBe('ada@example.com');
    expect(await a.personOfFiledIssue('acme/shop', 8)).toBeNull();
    expect(await a.delete(interview.id)).toBe(false);
  });

  it('gives the filing back when the issue could not be filed', async () => {
    const interview = await reviewed();
    await a.startFiling(interview.id);
    await a.undoFiling(interview.id);
    expect(await a.get(interview.id)).toMatchObject({ status: 'waiting', step: 'review' });
  });

  it('deletes an unfiled interview and its chat, and keeps its runs for the spend', async () => {
    const interview = await a.create(NEW);
    await a.say(interview.id, 'interviewer', 'Hello');
    await a.startRun({ interviewId: interview.id, person: NEW.person, label: 'interview', harness: 'claude-code', sessionId: 's-1', transcriptPath: '/t/1.jsonl' });
    await a.endRun('/t/1.jsonl', { sessionId: 's-1', isError: false, costUsd: 0.5, tokens: 1000, turns: 3 });
    expect(await a.delete(interview.id)).toBe(true);
    await expect(a.get(interview.id)).rejects.toBeInstanceOf(InterviewNotFoundError);
    expect(await a.messages(interview.id)).toEqual([]);
    // A turn that ends after the delete adds nothing to the chat of an interview that is gone.
    await a.say(interview.id, 'interviewer', 'Late');
    expect(await a.messages(interview.id)).toEqual([]);
    expect(await a.runs(interview.id)).toHaveLength(1);
    const spend = await a.spendByPerson(['2026-11-29T00:00:00.000Z']);
    expect(spend.get('ada@example.com')).toEqual([{ since: '2026-11-29T00:00:00.000Z', interviews: 1, sessions: 1, costUsd: 0.5, tokens: 1000, turns: 3 }]);
  });
});

describe('the runs of an interview', () => {
  it('count a resumed session once, by its largest figures, and turns per run', async () => {
    const interview = await a.create(NEW);
    await a.startRun({ interviewId: interview.id, person: NEW.person, label: 'interview', harness: 'claude-code', sessionId: 's-1', transcriptPath: '/t/1.jsonl' });
    await a.endRun('/t/1.jsonl', { sessionId: 's-1', isError: false, costUsd: 0.2, tokens: 500, turns: 2 });
    await a.startRun({ interviewId: interview.id, person: NEW.person, label: 'interview', harness: 'claude-code', sessionId: 's-1', transcriptPath: '/t/2.jsonl' });
    await a.endRun('/t/2.jsonl', { sessionId: 's-1', isError: false, costUsd: 0.5, tokens: 1200, turns: 1 });
    expect((await a.spendByInterview()).get(interview.id)).toEqual({ costUsd: 0.5, tokens: 1200, turns: 3 });
  });

  it('closes the runs a stop cut off, of this runtime\'s interviews only', async () => {
    const mine = await a.create(NEW);
    const theirs = await b.create(NEW);
    await a.startRun({ interviewId: mine.id, person: NEW.person, label: 'interview', harness: 'claude-code', sessionId: 's-1', transcriptPath: '/t/a.jsonl' });
    await b.startRun({ interviewId: theirs.id, person: NEW.person, label: 'interview', harness: 'claude-code', sessionId: 's-2', transcriptPath: '/t/b.jsonl' });
    expect(await a.closeInterruptedRuns()).toEqual([mine.id]);
    expect((await a.runs(mine.id))[0]).toMatchObject({ isError: true, errorKind: 'interrupted' });
    expect((await b.runs(theirs.id))[0]).toMatchObject({ endedAt: null });
  });
});
