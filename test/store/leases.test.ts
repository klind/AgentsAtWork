import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_POLICY } from '../../src/runtime/machine/policy.js';
import { JobStore, LEASE_GRACE_MS, LEASE_MS } from '../../src/runtime/store/job-store.js';
import { SPEC, Scenario } from '../support/scenario.js';

/**
 * Several runtimes on one database (DESIGN.md section 8): each holds the jobs it works on by a
 * lease, works only on those, and takes over a job whose runtime let its lease run out. Runs on
 * SQLite and, with `npm run test:postgres`, on Postgres.
 */
let scenario: Scenario;
let clock: number;
let a: JobStore;
let b: JobStore;

beforeEach(async () => {
  scenario = await Scenario.start();
  clock = Date.parse('2026-11-19T12:00:00Z');
  const silent = { info: () => {}, error: () => {} };
  a = new JobStore(scenario.db, DEFAULT_POLICY, { runnerId: 'host-a:/srv/aaw', now: () => new Date(clock), logger: silent });
  b = new JobStore(scenario.db, DEFAULT_POLICY, { runnerId: 'host-b:/srv/aaw', now: () => new Date(clock), logger: silent });
});

afterEach(async () => {
  await scenario.close();
});

const runnerOf = async (jobId: string) => (await scenario.db.selectFrom('jobs').select(['runner_id', 'lease_until']).where('id', '=', jobId).executeTakeFirstOrThrow());

describe('a job held by a lease', () => {
  it('is held from the start by the runtime that made it, and only that runtime works on it', async () => {
    const job = await a.create(SPEC);
    expect(await runnerOf(job.id)).toEqual({ runner_id: 'host-a:/srv/aaw', lease_until: '2026-11-19T12:05:00.000Z' });
    expect(await a.holds(job.id)).toBe(true);
    expect(await b.holds(job.id)).toBe(false);
    expect((await a.pendingEffects()).map((effect) => effect.jobId)).toEqual([job.id]);
    expect(await b.pendingEffects()).toEqual([]);
    expect(await b.claimJobs()).toEqual([]);
    expect((await runnerOf(job.id)).runner_id).toBe('host-a:/srv/aaw');
  });

  it('is renewed by its holder once half the lease has run, and not on every pass', async () => {
    const job = await a.create(SPEC);
    clock += LEASE_MS / 2 - 1000;
    await a.claimJobs();
    expect((await runnerOf(job.id)).lease_until).toBe('2026-11-19T12:05:00.000Z');
    clock += 2000;
    await a.claimJobs();
    expect((await runnerOf(job.id)).lease_until).toBe(new Date(clock + LEASE_MS).toISOString());
  });

  it('is kept by a paused holder, which renews its own leases and takes nothing else', async () => {
    const mine = await a.create(SPEC);
    const nobodys = await b.create({ ...SPEC, specHash: 'other' });
    await scenario.db.updateTable('jobs').set({ runner_id: null, lease_until: null }).where('id', '=', nobodys.id).execute();
    clock += LEASE_MS / 2 + 1000;
    await a.renewLeases();
    expect((await runnerOf(mine.id)).lease_until).toBe(new Date(clock + LEASE_MS).toISOString());
    expect(await runnerOf(nobodys.id)).toEqual({ runner_id: null, lease_until: null });
    // Paused for longer than a lease and its grace: the job is still the paused runtime's.
    for (let i = 0; i < 4; i++) {
      clock += LEASE_MS / 2 + 1000;
      await a.renewLeases();
    }
    expect(await b.claimJobs()).toEqual([]);
    expect(await a.holds(mine.id)).toBe(true);
  });

  it('is taken over only after its lease and the grace period have run out, and then once', async () => {
    const job = await a.create(SPEC);
    clock += LEASE_MS + LEASE_GRACE_MS - 1000;
    expect(await b.claimJobs()).toEqual([]);
    clock += 2000;
    expect(await b.claimJobs()).toEqual([job.id]);
    expect(await b.holds(job.id)).toBe(true);
    expect(await a.holds(job.id)).toBe(false);
    // The runtime that let it go does not take it back, and the new holder does not take it over again.
    expect(await a.claimJobs()).toEqual([]);
    expect(await b.claimJobs()).toEqual([]);
    expect((await a.pendingEffects()).map((effect) => effect.jobId)).not.toContain(job.id);
  });

  it('is taken by a runtime when nobody holds it, as a job from before leases is', async () => {
    const job = await a.create(SPEC);
    await scenario.db.updateTable('jobs').set({ runner_id: null, lease_until: null }).where('id', '=', job.id).execute();
    expect(await b.claimJobs()).toEqual([]);
    expect((await runnerOf(job.id)).runner_id).toBe('host-b:/srv/aaw');
  });

  it("leaves another runtime's running session alone, and recovers it once the job is taken over", async () => {
    const job = await a.create(SPEC);
    await a.apply(job.id, { type: 'PreflightPassed' });
    await a.apply(job.id, { type: 'WorktreeReady', approval: 'not_required' });
    expect((await a.get(job.id)).state).toBe('Implementing');
    await a.sessionStarted({ jobId: job.id, label: 'plan', role: 'engineer', harness: 'codex', sessionId: 't-1', transcriptPath: '/srv/aaw/jobs/x/logs/plan.jsonl' });

    expect(await b.recoverInterrupted()).toEqual([]);
    expect((await a.sessions(job.id))[0]!.endedAt).toBeNull();

    clock += LEASE_MS + LEASE_GRACE_MS + 1000;
    expect(await b.claimJobs()).toEqual([job.id]);
    expect(await b.recoverInterrupted()).toEqual([job.id]);
    expect((await b.sessions(job.id))[0]).toMatchObject({ isError: true, errorKind: 'interrupted' });
  });

  it("watches only the pull requests and issues of the jobs it holds", async () => {
    const mine = await a.create({ ...SPEC, issueNumber: 7 });
    const theirs = await b.create({ ...SPEC, issueNumber: 8 });
    for (const job of [mine, theirs]) {
      await scenario.db.updateTable('jobs').set({ state: 'AwaitingCi' }).where('id', '=', job.id).execute();
      await a.pullRequestOpened(job.id, { repo: 'acme/api', number: job.issueNumber!, url: 'u', baseBranch: 'main', headBranch: 'h', requiredChecks: [] });
    }
    expect((await a.watchedPullRequests()).map((watched) => watched.job.id)).toEqual([mine.id]);
    expect((await b.watchedPullRequests()).map((watched) => watched.job.id)).toEqual([theirs.id]);
    expect((await a.issueJobs()).map((job) => job.id)).toEqual([mine.id]);
  });
});
