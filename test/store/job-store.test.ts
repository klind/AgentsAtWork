import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RateLimited } from '../../src/adapters/forge/forge.js';
import { DEFAULT_POLICY } from '../../src/runtime/machine/policy.js';
import { openSqlite } from '../../src/runtime/store/database.js';
import { DuplicateSpecError, JobStore, NotYet } from '../../src/runtime/store/job-store.js';
import { TO_AWAITING_CI, TO_REVIEWING } from '../support/drive.js';
import { SPEC, Scenario } from '../support/scenario.js';

let scenario: Scenario;

beforeEach(async () => {
  scenario = await Scenario.start();
});

afterEach(async () => {
  await scenario.close();
});

describe('creating a job', () => {
  it('writes the row, the first ledger event, and the pre-job check together', async () => {
    const job = await scenario.job();
    // Named by the start of its id, by the runtime.
    expect(job).toMatchObject({ state: 'Received', version: 1, name: job.id.slice(0, 8), specHash: null, endedAt: null });

    const ledger = await scenario.store.ledger(job.id);
    expect(ledger.map((e) => e.kind)).toEqual(['JobReceived', 'EffectExecuted']);
    expect(ledger[0]!.detail).toMatchObject({ name: job.name });
    expect(ledger[1]!.detail).toMatchObject({ kind: 'preflight', dryRun: true });
  });

  it('rejects the exact same spec while its first job is running, and jobs with no spec never collide', async () => {
    const first = await scenario.job({ specHash: 'abc' });
    await expect(scenario.store.create({ ...SPEC, specHash: 'abc' })).rejects.toBeInstanceOf(DuplicateSpecError);
    expect(await scenario.store.liveJobOf('abc')).toMatchObject({ id: first.id });
    await scenario.job();
    await scenario.job();
  });

  it('accepts the same spec again once the first job has ended, as a job of its own name', async () => {
    const first = await scenario.job({ specHash: 'abc' });
    await scenario.inject(first.id, [{ type: 'CancelRequested', by: 'kristian' }]);
    const second = await scenario.job({ specHash: 'abc' });
    expect(second.id).not.toBe(first.id);
    expect(second.name).not.toBe(first.name);
    expect(await scenario.store.liveJobOf('abc')).toMatchObject({ id: second.id });
  });
});

describe('driving a job by injected events', () => {
  it('takes a brownfield job to Merged in dry run, with the path readable from the ledger', async () => {
    const { id } = await scenario.job();
    const job = await scenario.inject(id, [
      ...TO_AWAITING_CI,
      { type: 'ChecksPassed' },
      { type: 'ApprovedAndGreen' },
      { type: 'MergePreconditionsMet' },
      { type: 'PullRequestMerged' },
    ]);

    expect(job.state).toBe('Merged');
    expect(job.endedAt).not.toBeNull();
    expect(await scenario.path(id)).toEqual([
      'Received',
      'PreparingWorktree',
      'Implementing',
      'BuildGate',
      'Migrating',
      'Reviewing',
      'ProvingTests',
      'OpeningPullRequest',
      'AwaitingCi',
      'Approving',
      'ReadyToMerge',
      'Merging',
      'Merged',
    ]);
    expect(await scenario.store.pendingEffects()).toEqual([]);
  });

  it('logs an event that does not apply, and leaves the job and its ledger untouched', async () => {
    const { id } = await scenario.job();
    const before = await scenario.store.get(id);
    const ledgerBefore = await scenario.store.ledger(id);
    const result = await scenario.store.apply(id, { type: 'BuildPassed' });

    expect(result.accepted).toBe(false);
    expect(await scenario.store.get(id)).toEqual(before);
    expect(await scenario.store.ledger(id)).toEqual(ledgerBefore);
    expect(scenario.logged).toEqual([
      {
        message: 'event ignored',
        fields: { jobId: id, state: 'Received', event: { type: 'BuildPassed' }, why: 'BuildPassed does not apply in Received' },
      },
    ]);
  });

  it('logs what each loop consumed when a parked job resumes', async () => {
    const { id } = await scenario.job();
    await scenario.inject(id, [
      ...TO_REVIEWING,
      { type: 'ReviewRoundCompleted', fixable: 2 },
      { type: 'Fault', reason: 'disk full' },
    ]);
    const job = await scenario.inject(id, [{ type: 'ResumeRequested', by: 'kristian' }]);

    expect(job.state).toBe('Fixing');
    expect(job.counters.review_rounds).toBe(0);
    const resume = (await scenario.store.ledger(id)).findLast((e) => e.kind === 'Transition')!;
    expect(resume.detail.consumed).toMatchObject({ review_rounds: 1 });
  });
});

describe('the transaction rule', () => {
  it('commits nothing when any part of a transition cannot be written', async () => {
    const { id } = await scenario.job();
    // Occupy the id the next transition's first effect will want, so its insert fails.
    await scenario.db
      .insertInto('effects')
      .values({
        id: `${id}:2:0`,
        job_id: id,
        kind: 'build',
        payload: '{"kind":"build"}',
        status: 'done',
        attempts: 1,
        last_error: null,
        next_attempt_at: '2026-09-19T12:00:00.000Z',
        created_at: '2026-09-19T12:00:00.000Z',
        executed_at: '2026-09-19T12:00:00.000Z',
      })
      .execute();
    const ledgerBefore = await scenario.store.ledger(id);

    await expect(scenario.store.apply(id, { type: 'PreflightPassed' })).rejects.toThrow();

    expect(await scenario.store.get(id)).toMatchObject({ state: 'Received', version: 1 });
    expect(await scenario.store.ledger(id)).toEqual(ledgerBefore);
  });
});

describe('effects', () => {
  it('retries a failing effect with backoff, then parks the job with the error', async () => {
    await scenario.close();
    scenario = await Scenario.start({
      executor: async () => {
        throw new Error('network down');
      },
    });
    const { id } = await scenario.job();
    expect(await scenario.store.pendingEffects()).toEqual([]); // backing off, not due yet

    for (let attempt = 0; attempt < 10; attempt++) {
      scenario.advance(10 * 60 * 1000);
      await scenario.settle();
    }

    const job = await scenario.store.get(id);
    expect(job.state).toBe('NeedsHuman');
    expect(job.reason).toBe('preflight failed: network down');
    expect(job.resumeState).toBe('Received');
    const failures = (await scenario.store.ledger(id)).filter(
      (e) => e.kind === 'EffectFailed' && e.detail.kind === 'preflight',
    );
    expect(failures).toHaveLength(5);
    expect(failures.at(-1)!.detail.exhausted).toBe(true);
  });

  it('waits out a rate limit without spending an attempt, then runs the effect again', async () => {
    await scenario.close();
    let limited = 8;
    scenario = await Scenario.start({
      executor: async () => {
        // Far more rate limits than the five attempts an effect has, each lasting an hour.
        if (limited-- > 0) throw new RateLimited('gh api failed: API rate limit exceeded', new Date(Date.parse('2026-09-19T12:00:00Z') + (9 - limited) * 3_600_000));
        return {};
      },
    });
    const { id } = await scenario.job();
    // Not due until the limit ends.
    expect(await scenario.store.pendingEffects()).toEqual([]);
    for (let hour = 0; hour < 12; hour++) {
      scenario.advance(3_600_000 + 1_000);
      await scenario.settle();
    }

    const ledger = await scenario.store.ledger(id);
    expect(ledger.filter((e) => e.kind === 'EffectDeferred')).toHaveLength(8);
    expect(ledger.filter((e) => e.kind === 'EffectFailed')).toHaveLength(0);
    expect(ledger.some((e) => e.kind === 'EffectExecuted' && e.detail.kind === 'preflight')).toBe(true);
    expect((await scenario.store.get(id)).state).not.toBe('NeedsHuman');
  });

  it('looks again later at an effect that says not yet, with no attempt spent and nothing in the ledger', async () => {
    await scenario.close();
    let waits = 7;
    scenario = await Scenario.start({
      executor: async (effect) => {
        // More waits than the five attempts an effect has, each a minute.
        if (waits-- > 0) throw new NotYet('no CI run contains the merge yet', new Date(Date.parse('2026-09-19T12:00:00Z') + (7 - waits) * 60_000));
        return { effect: effect.spec.kind };
      },
    });
    const { id } = await scenario.job();
    expect(await scenario.store.pendingEffects()).toEqual([]);
    for (let minute = 0; minute < 10; minute++) {
      scenario.advance(60_000);
      await scenario.settle();
    }

    const ledger = await scenario.store.ledger(id);
    expect(ledger.filter((e) => e.kind === 'EffectDeferred' || e.kind === 'EffectFailed')).toEqual([]);
    expect(ledger.filter((e) => e.kind === 'EffectExecuted' && e.detail.kind === 'preflight')).toHaveLength(1);
  });

  it('keeps the issues a check filed, the latest first for the same check and scope', async () => {
    const { id } = await scenario.job();
    expect(await scenario.store.filedIssueOf('acme/api', 'flaky-tests', 'saves profile')).toBeNull();
    await scenario.store.issueFiled({ repo: 'acme/api', check: 'flaky-tests', scope: 'saves profile', issueNumber: 40, jobId: id });
    scenario.advance(1000);
    await scenario.store.issueFiled({ repo: 'acme/api', check: 'flaky-tests', scope: 'saves profile', issueNumber: 41, jobId: id });

    expect(await scenario.store.filedIssueOf('acme/api', 'flaky-tests', 'saves profile')).toMatchObject({ issueNumber: 41, jobId: id, filedAt: '2026-09-19T12:00:01.000Z' });
    expect(await scenario.store.filedIssueOf('acme/api', 'slow-tests', 'saves profile')).toBeNull();
    expect(await scenario.store.filedByCheck('acme/api', 40)).toBe(true);
    expect(await scenario.store.filedByCheck('acme/web', 40)).toBe(false);
    expect(await scenario.store.filedByCheck('acme/api', 42)).toBe(false);
  });

  it("keeps what the runtime last wrote in a pull request, and whether it stopped updating the description", async () => {
    const { id } = await scenario.job();
    await scenario.store.pullRequestOpened(id, { repo: 'acme/api', number: 7, url: 'u', baseBranch: 'main', headBranch: 'h', requiredChecks: [], written: { title: 'Add it', part: 'Job `x`.' } });
    expect(await scenario.store.pullRequestOf(id)).toMatchObject({ written: { title: 'Add it', part: 'Job `x`.' }, descriptionStopped: null });
    await scenario.store.descriptionWritten(id, { title: 'Add it', part: 'Job `x`.\n\n2 rounds.' });
    await scenario.store.descriptionStopped(id, true);
    expect(await scenario.store.pullRequestOf(id)).toMatchObject({ written: { part: 'Job `x`.\n\n2 rounds.' }, descriptionStopped: expect.any(String) });
    await scenario.store.descriptionStopped(id, false);
    expect((await scenario.store.pullRequestOf(id))!.descriptionStopped).toBeNull();

    // A pull request opened before the runtime kept what it wrote has nothing to compare with.
    const older = await scenario.job();
    await scenario.store.pullRequestOpened(older.id, { repo: 'acme/api', number: 8, url: 'u', baseBranch: 'main', headBranch: 'h2', requiredChecks: [] });
    expect((await scenario.store.pullRequestOf(older.id))!.written).toBeNull();
  });

  it('keeps where the last pushed round ended for the proof, and moves it over a clean merge of the base only from there', async () => {
    const { id } = await scenario.job();
    expect((await scenario.store.get(id)).provedHead).toBeNull();
    await scenario.store.roundPushed(id, 'aaa');
    expect((await scenario.store.get(id)).provedHead).toBe('aaa');
    // A merge on top of where the round ended moves it; one on top of anything else does not.
    await scenario.store.baseTakenIn(id, 'aaa', 'bbb');
    expect((await scenario.store.get(id)).provedHead).toBe('bbb');
    await scenario.store.baseTakenIn(id, 'ccc', 'ddd');
    expect((await scenario.store.get(id)).provedHead).toBe('bbb');
  });

  it('keeps one open record per red CI job of a base branch, for every job that waits on it, until it passes again', async () => {
    const check = { workflow: 'ci', job: 'test', url: 'https://ci/jobs/9' };
    const red = (job: string, tests: string[], on = check) => scenario.store.redBaseWaiting({ repo: 'acme/api', branch: 'main', check: on, commit: 'm1', tests, job });
    expect(await red('job-a', ['a > one'])).toEqual({ first: true });
    expect(await red('job-b', ['a > one', 'a > two'])).toEqual({ first: false });
    expect(await red('job-b', ['a > two'])).toEqual({ first: false });
    // Another CI job of the base is a record of its own.
    expect(await red('job-c', ['e > flow'], { ...check, job: 'e2e' })).toEqual({ first: true });

    scenario.advance(60_000);
    const passed = (on = check) => scenario.store.redBasePassed({ repo: 'acme/api', branch: 'main', check: on, passedUrl: 'https://ci/jobs/12' });
    expect(await passed()).toEqual({ waiting: ['job-a', 'job-b'], tests: ['a > one', 'a > two'] });
    // Told once: the next job to see it pass finds it closed.
    expect(await passed()).toBeNull();
    expect(await scenario.db.selectFrom('red_bases').select(['job_name', 'open', 'passed_url', 'passed_at']).orderBy('seq').execute()).toEqual([
      { job_name: 'test', open: null, passed_url: 'https://ci/jobs/12', passed_at: '2026-09-19T12:01:00.000Z' },
      { job_name: 'e2e', open: 1, passed_url: null, passed_at: null },
    ]);

    // Red again later: a new record, told again.
    expect(await red('job-d', ['a > one'])).toEqual({ first: true });
  });

  it('remembers an issue intake refused, once, until it becomes a job', async () => {
    expect(await scenario.store.wasRefused('acme/api', 21)).toBe(false);
    await scenario.store.issueRefused('acme/api', 21);
    await scenario.store.issueRefused('acme/api', 21);
    expect(await scenario.store.wasRefused('acme/api', 21)).toBe(true);
    expect(await scenario.store.wasRefused('acme/web', 21)).toBe(false);
    expect(await scenario.db.selectFrom('refused_issues').selectAll().execute()).toHaveLength(1);
    await scenario.store.refusalCleared('acme/api', 21);
    expect(await scenario.store.wasRefused('acme/api', 21)).toBe(false);
  });

  it("takes one decision on a finding, and takes a filing a stopped runtime left over as undecided after ten minutes", async () => {
    const { id } = await scenario.job();
    const at = '2026-09-19T12:00:00.000Z';
    await scenario.db
      .insertInto('findings')
      .values({ job_id: id, id: 'reviewer-1-1', role: 'reviewer', round: 1, file: 'a.ts', line: null, severity: 'Low', title: 't', detail: 'd', status: 'open', answer: null, answer_reason: null, reply: null, raised_at: at, updated_at: at })
      .execute();
    const followUp = async () => (await scenario.store.findings(id))[0]!.followUp;
    // Counted only once the job merged.
    expect(await scenario.store.undecidedFindings()).toEqual(new Map());
    await scenario.inject(id, [...TO_AWAITING_CI, { type: 'ChecksPassed' }, { type: 'ApprovedAndGreen' }, { type: 'MergePreconditionsMet' }, { type: 'PullRequestMerged' }]);
    expect(await scenario.store.undecidedFindings()).toEqual(new Map([[id, 1]]));
    scenario.advance(-scenario.store.time().getTime() + Date.parse(at));

    expect(await scenario.store.decideFollowUp(id, 'reviewer-1-1', 'filing')).toBe(true);
    expect(await scenario.store.decideFollowUp(id, 'reviewer-1-1', 'dismissed')).toBe(false);
    expect(await followUp()).toEqual({ decision: 'filing', at });
    scenario.advance(10 * 60_000 + 1000);
    expect(await scenario.store.decideFollowUp(id, 'reviewer-1-1', 'filing')).toBe(true);
    await scenario.store.followUpFiled(id, 'reviewer-1-1', { number: 40, url: 'https://github.com/acme/api/issues/40' });
    expect(await followUp()).toMatchObject({ decision: 'filed', issue: 40, url: 'https://github.com/acme/api/issues/40' });
    expect(await scenario.store.undecidedFindings()).toEqual(new Map());
    // A filed finding stays filed.
    scenario.advance(60 * 60_000);
    expect(await scenario.store.decideFollowUp(id, 'reviewer-1-1', 'dismissed')).toBe(false);
    expect(await scenario.store.undoFollowUp(id, 'reviewer-1-1', 'dismissed')).toBe(false);
  });

  it('settles an effect only once however often it is delivered', async () => {
    const { id } = await scenario.job();
    await scenario.store.apply(id, { type: 'PreflightPassed' });
    const [effect] = await scenario.store.pendingEffects();
    await scenario.store.effectSucceeded(effect!);
    await scenario.store.effectSucceeded(effect!);

    const executed = (await scenario.store.ledger(id)).filter(
      (e) => e.kind === 'EffectExecuted' && e.detail.effect === effect!.id,
    );
    expect(executed).toHaveLength(1);
  });
});

describe('durability', () => {
  it('loses nothing across a restart', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agentsatwork-'));
    try {
      const file = join(dir, 'db.sqlite');
      const first = await openSqlite(file);
      const job = await new JobStore(first, DEFAULT_POLICY).create(SPEC);
      await new JobStore(first, DEFAULT_POLICY).apply(job.id, { type: 'PreflightPassed' });
      await first.destroy();

      const second = await openSqlite(file);
      const store = new JobStore(second, DEFAULT_POLICY);
      expect(await store.get(job.id)).toMatchObject({ state: 'PreparingWorktree', version: 2 });
      expect((await store.pendingEffects()).map((e) => e.spec.kind)).toEqual(['preflight', 'prepare-worktree']);
      await second.destroy();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
