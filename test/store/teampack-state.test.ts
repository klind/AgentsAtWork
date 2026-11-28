import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_POLICY, type Policy } from '../../src/runtime/machine/policy.js';
import { JobStore } from '../../src/runtime/store/job-store.js';
import { SPEC, Scenario } from '../support/scenario.js';

/**
 * The teampack's repository in the database (DESIGN.md section 14, item 11, decisions (d), (h), and
 * (i)): the last good commit and the newest failure, one commit per job set once, and the caps of
 * each job taken from the teampack it runs under. Runs on SQLite and, with `npm run test:postgres`,
 * on Postgres.
 */
let scenario: Scenario;

beforeEach(async () => {
  scenario = await Scenario.start();
});

afterEach(async () => {
  await scenario.close();
});

describe('the teampack state', () => {
  it('keeps the last good commit and the newest failure, and starts over for another repository', async () => {
    const store = scenario.store;
    expect(await store.teampackState('acme/teampack')).toBeNull();
    await store.teampackLoaded('acme/teampack', 'a1');
    expect(await store.teampackState('acme/teampack')).toMatchObject({ goodCommit: 'a1', failedCommit: null });
    await store.teampackFailed('acme/teampack', 'b2', 'teampack.yaml: name: is required');
    expect(await store.teampackState('acme/teampack')).toMatchObject({ goodCommit: 'a1', failedCommit: 'b2', failedReason: 'teampack.yaml: name: is required' });
    // A newer commit that loads clears the failure.
    await store.teampackLoaded('acme/teampack', 'c3');
    expect(await store.teampackState('acme/teampack')).toMatchObject({ goodCommit: 'c3', failedCommit: null, failedReason: null });
    // What is known of one repository says nothing of another.
    expect(await store.teampackState('acme/other')).toBeNull();
    await store.teampackFailed('acme/other', 'd4', 'broken');
    expect(await store.teampackState('acme/other')).toMatchObject({ goodCommit: null, failedCommit: 'd4' });
  });

  it('gives a job its teampack commit once, so two runtimes never give it two', async () => {
    const job = await scenario.job();
    expect(job.teampackCommit).toBeNull();
    expect(await scenario.store.keepTeampackCommit(job.id, 'a1')).toBe('a1');
    expect(await scenario.store.keepTeampackCommit(job.id, 'b2')).toBe('a1');
    expect((await scenario.store.get(job.id)).teampackCommit).toBe('a1');
    const other = await scenario.job();
    await scenario.store.keepTeampackCommit(other.id, 'a1');
    const third = await scenario.job();
    await scenario.store.keepTeampackCommit(third.id, 'b2');
    expect((await scenario.store.unfinishedTeampackCommits()).sort()).toEqual(['a1', 'b2']);
  });

  it('runs each job under the caps of the teampack commit it keeps', async () => {
    const strict: Policy = { ...DEFAULT_POLICY, caps: { ...DEFAULT_POLICY.caps, build_repairs: 0 } };
    const store = new JobStore(scenario.db, (commit) => (commit === 'strict' ? strict : DEFAULT_POLICY), { logger: { info: () => {}, error: () => {} } });
    const lenient = await store.create(SPEC);
    const held = await store.create(SPEC);
    await store.keepTeampackCommit(held.id, 'strict');
    for (const job of [lenient, held]) {
      await store.apply(job.id, { type: 'PreflightPassed' });
      await store.apply(job.id, { type: 'WorktreeReady', approval: 'not_required' });
      await store.apply(job.id, { type: 'ImplementationCompleted' });
      await store.apply(job.id, { type: 'BuildFailed' });
    }
    // No build repair is allowed under the strict commit, so that job parks; the other repairs.
    expect((await store.get(held.id)).state).toBe('NeedsHuman');
    expect((await store.get(lenient.id)).state).not.toBe('NeedsHuman');
  });
});
