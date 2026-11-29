import { existsSync, readdirSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ForgeAdapter } from '../../src/adapters/forge/forge.js';
import type { TrackerAdapter } from '../../src/adapters/tracker/tracker.js';
import type { Config } from '../../src/runtime/config/config.js';
import { dryRunExecutor } from '../../src/runtime/effects/worker.js';
import { silentLogger } from '../../src/runtime/log.js';
import { StartupError, startRuntime, type Runtime } from '../../src/runtime/runtime.js';
import { fakeDashboardBuild } from '../support/dashboard-build.js';

const EXAMPLE_TEAMPACK = fileURLToPath(new URL('../../teampacks/example', import.meta.url));

const SPEC = { repo: 'acme/api', flow: 'brownfield', autoMerge: true, approvalRequired: false };

describe('the runtime process', () => {
  let root: string;
  let runtime: Runtime | undefined;

  /** A config as the loader would return it. Port 0 lets the system pick a free one. */
  const config = (changes: Partial<Config> = {}): Config => ({
    file: join(root, 'agentsatwork.yaml'),
    secretsFile: join(root, 'env'),
    runtimeUser: 'agentsatwork',
    people: [{ email: 'dana@acme.example', github: 'dana-acme' }],
    peopleDir: join(root, 'people'),
    runtimeRoot: root,
    database: { kind: 'sqlite', file: join(root, 'db.sqlite') },
    dryRun: true,
    maxConcurrentJobs: 2,
    teampack: EXAMPLE_TEAMPACK,
    teampackRepo: null,
    repos: ['acme/api'],
    commandEnv: ['PATH'],
    sessionEnv: ['PATH'],
    forge: { kind: 'github', coder: 'coder-bot', reviewer: 'reviewer-bot' },
    tracker: { kind: 'github' },
    attachments: { maxFiles: 10, maxTotalBytes: 50 * 1024 * 1024, kinds: { png: 10 * 1024 * 1024 } },
    dashboard: { host: '127.0.0.1', port: 0 },
    telemetry: { enabled: false },
    ...changes,
  });

  const start = async (changes: Partial<Config> = {}): Promise<Runtime> => {
    // These tests drive a job by injected events: nothing is run on the machine.
    runtime = await startRuntime(config(changes), { logger: silentLogger, tickMs: 5, effects: dryRunExecutor, dashboardDir: fakeDashboardBuild() });
    return runtime;
  };

  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(`http://127.0.0.1:${runtime!.address.port}${path}`, {
      method,
      headers,
      redirect: 'manual',
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    const json = response.headers.get('content-type')?.includes('json') ? (JSON.parse(text) as Record<string, any>) : undefined;
    return { status: response.status, text, json };
  };

  /** How many of the job's queued effects the scheduler has executed, read from the ledger. */
  const executed = async (jobId: string): Promise<number> => {
    const ledger = await runtime!.store.ledger(jobId);
    return ledger.filter((entry) => entry.kind === 'EffectExecuted').length;
  };

  const until = async (condition: () => Promise<boolean>): Promise<void> => {
    for (let attempt = 0; attempt < 400; attempt++) {
      if (await condition()) return;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error('condition was never met');
  };

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'agentsatwork-runtime-'));
  });

  afterEach(async () => {
    await runtime?.stop();
    runtime = undefined;
    await rm(root, { recursive: true, force: true });
  });

  it('creates the runtime root layout and the database, and answers the health check', async () => {
    await start();
    for (const folder of ['repos', 'worktrees', 'jobs/archive']) {
      expect(existsSync(join(root, folder)), folder).toBe(true);
    }
    expect(existsSync(join(root, 'inbox'))).toBe(false);
    expect(existsSync(join(root, 'db.sqlite'))).toBe(true);
    expect(await call('GET', '/healthz')).toMatchObject({ status: 200, json: { status: 'healthy' } });
  });

  it('empties the gh config folder the sessions are pointed at, at every start', async () => {
    await mkdir(join(root, 'no-gh-login'));
    await writeFile(join(root, 'no-gh-login', 'hosts.yml'), 'github.com:\n  user: someone\n');
    await start();
    expect(readdirSync(join(root, 'no-gh-login'))).toEqual([]);
  });

  it('serves the dashboard page, and sends the root address to it', async () => {
    await start();
    expect((await call('GET', '/')).status).toBe(302);
    const page = await call('GET', '/dashboard');
    expect(page.status).toBe(200);
    expect(page.text).toContain('<title>AgentsAtWork</title>');
  });

  it('drives a job by injected events, with the scheduler executing its effects dry', async () => {
    await start();
    const created = await call('POST', '/dev/jobs', SPEC);
    expect(created.status).toBe(201);
    const id = created.json!.job.id as string;
    await until(async () => (await executed(id)) === 1);

    const moved = await call('POST', `/dev/jobs/${id}/events`, { type: 'PreflightPassed' });
    expect(moved).toMatchObject({ status: 200, json: { accepted: true, from: 'Received', to: 'PreparingWorktree' } });
    await until(async () => (await executed(id)) === 2);

    const listed = await call('GET', '/jobs');
    expect(listed.json).toMatchObject({ dryRun: true, jobs: [{ id, name: id.slice(0, 8), state: 'PreparingWorktree', spend: { costUsd: 0, tokens: 0, turns: 0 } }] });

    // What a session came to shows on the job, in the list and in its detail.
    const transcriptPath = join(root, 'jobs', id.slice(0, 8), 'logs', 'plan.jsonl');
    await runtime!.store.sessionStarted({ jobId: id, label: 'plan', role: 'engineer', harness: 'claude-code', sessionId: 'sess-1', transcriptPath });
    await runtime!.store.sessionBooked(transcriptPath, { sessionId: 'sess-1', isError: false, turns: 7, resultText: 'done', costUsd: 0.25 });
    expect((await call('GET', '/jobs')).json!.jobs[0].spend).toEqual({ costUsd: 0.25, tokens: 0, turns: 7 });

    const detail = await call('GET', `/jobs/${id}`);
    expect(detail.json).toMatchObject({ job: { spend: { costUsd: 0.25, turns: 7 } }, sessions: [{ label: 'plan', role: 'engineer', costUsd: 0.25, turns: 7, isError: false }] });
    expect(detail.json!.ledger.map((entry: { kind: string }) => entry.kind)).toEqual([
      'JobReceived',
      'EffectExecuted',
      'Transition',
      'EffectExecuted',
    ]);
  });

  it("keeps the repository's word on approval, which the event must state", async () => {
    await start();
    const id = (await call('POST', '/dev/jobs', SPEC)).json!.job.id as string;
    await call('POST', `/dev/jobs/${id}/events`, { type: 'PreflightPassed' });

    const implied = await call('POST', `/dev/jobs/${id}/events`, { type: 'WorktreeReady' });
    expect(implied.status).toBe(400);
    const ready = await call('POST', `/dev/jobs/${id}/events`, { type: 'WorktreeReady', approval: 'required' });
    expect(ready).toMatchObject({ status: 200, json: { to: 'Implementing', job: { approvalRequired: true } } });
    expect((await runtime!.store.get(id)).approvalRequired).toBe(true);
  });

  it('cancels a job and resumes a parked one on request, and says so when neither applies', async () => {
    await start();
    const id = (await call('POST', '/dev/jobs', SPEC)).json!.job.id as string;

    // Not parked, so there is nothing to resume.
    expect(await call('POST', `/jobs/${id}/resume`)).toMatchObject({ status: 409, json: { accepted: false } });

    await call('POST', `/dev/jobs/${id}/events`, { type: 'Fault', reason: 'the disk is full' });
    const resumed = await call('POST', `/jobs/${id}/resume`);
    expect(resumed).toMatchObject({ status: 200, json: { accepted: true, job: { state: 'Received', reason: null } } });

    const cancelled = await call('POST', `/jobs/${id}/cancel`);
    expect(cancelled).toMatchObject({ status: 200, json: { accepted: true, stopped: false, job: { state: 'Cancelled', reason: 'cancelled by dashboard' } } });
    // It has ended: a second cancel does not apply.
    expect(await call('POST', `/jobs/${id}/cancel`)).toMatchObject({ status: 409, json: { accepted: false } });
    expect((await call('POST', '/jobs/no-such-job/cancel')).status).toBe(404);
  });

  it('approves or declines a job that waits before its first push, and only then', async () => {
    await start();
    const toApproval = async (): Promise<string> => {
      const id = (await call('POST', '/dev/jobs', SPEC)).json!.job.id as string;
      for (const event of [
        { type: 'PreflightPassed' },
        { type: 'WorktreeReady', approval: 'required' },
        { type: 'ImplementationCompleted' },
        { type: 'BuildPassed' },
        { type: 'MigrationNotApplicable' },
        { type: 'ReviewRoundCompleted', fixable: 0 },
        { type: 'ProofSettled', result: 'nothing-to-check' },
      ]) {
        expect((await call('POST', `/dev/jobs/${id}/events`, event)).status).toBe(200);
      }
      expect((await runtime!.store.get(id)).state).toBe('AwaitingApproval');
      return id;
    };

    const approved = await toApproval();
    expect(await call('POST', `/jobs/${approved}/approve`)).toMatchObject({ status: 200, json: { accepted: true, job: { state: 'OpeningPullRequest' } } });
    // It no longer waits: neither applies now.
    expect(await call('POST', `/jobs/${approved}/approve`)).toMatchObject({ status: 409, json: { accepted: false } });
    expect(await call('POST', `/jobs/${approved}/decline`)).toMatchObject({ status: 409, json: { accepted: false } });

    const declined = await toApproval();
    expect(await call('POST', `/jobs/${declined}/decline`)).toMatchObject({ status: 200, json: { accepted: true, job: { state: 'Cancelled', reason: 'declined by dashboard' } } });
    expect((await call('POST', '/jobs/no-such-job/approve')).status).toBe(404);
  });

  it('takes nothing from an old inbox, and says the specs left in it must be filed as issues', async () => {
    const lines: string[] = [];
    const logger = { info: (message: string) => lines.push(message), error: (message: string) => lines.push(message) };
    await mkdir(join(root, 'inbox'));
    await writeFile(join(root, 'inbox', 'health.md'), '---\ntitle: A change\nrepo: acme/api\nflow: brownfield\nauto_merge: true\napproval: not_required\n---\n\nAdd a health endpoint.\n');
    runtime = await startRuntime(config(), { logger, tickMs: 5, effects: dryRunExecutor });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await runtime.store.list()).toEqual([]);
    expect(lines).toContain('the inbox is gone, and specs are still in it; file each as an issue with agentsatwork submit <file>');
  });

  it('makes a job of an issue assigned to the coder', async () => {
    const body = '```yaml\nflow: brownfield\nauto_merge: true\napproval: not_required\n```\nAdd a health endpoint.\n';
    const tracker: TrackerAdapter = {
      id: 'fake',
      assignedIssues: async (repo, login) => (repo === 'acme/api' && login === 'coder-bot' ? [{ number: 3, title: 'Health', body, author: 'dana-acme', url: '' }] : []),
      issueState: async () => 'open',
      comment: async () => {},
      unassign: async () => {},
      close: async () => {},
      labels: async () => [],
      editLabels: async () => {},
      createLabel: async () => {},
      writtenSince: async () => [],
      issueText: async () => ({ title: '', body: '' }),
      subIssues: async () => [],
      blockedBy: async () => [],
      assign: async () => {},
      attachments: async () => [],
      download: async () => ({ refused: 'gone' }),
    };
    // Dana opened it, and has a Claude Code token, the tool every role of the example teampack uses.
    await mkdir(join(root, 'people', 'dana@acme.example', 'claude-code'), { recursive: true });
    await writeFile(join(root, 'people', 'dana@acme.example', 'claude-code', 'token'), 'a-token\n', { mode: 0o600 });
    runtime = await startRuntime(config(), { logger: silentLogger, tickMs: 5, issuePollMs: 5, effects: dryRunExecutor, forge: {} as ForgeAdapter, tracker, specReviewer: async () => ({ status: 'ok' }) });

    await until(async () => (await runtime!.store.list()).length === 1);
    const [job] = await runtime!.store.list();
    expect(job).toMatchObject({ issueNumber: 3, repo: 'acme/api', person: 'dana@acme.example' });
  });

  it('says so when an event does not apply, and changes nothing', async () => {
    await start();
    const id = (await call('POST', '/dev/jobs', SPEC)).json!.job.id as string;
    const ignored = await call('POST', `/dev/jobs/${id}/events`, { type: 'PullRequestMerged' });
    expect(ignored).toMatchObject({ status: 409, json: { accepted: false, why: 'PullRequestMerged does not apply in Received' } });
    expect((await runtime!.store.get(id)).state).toBe('Received');
  });

  it('rejects a job that is incomplete or names a repo outside the allow list', async () => {
    await start();
    const refused = await call('POST', '/dev/jobs', { repo: 'Acme/API' });
    expect(refused.status).toBe(400);
    expect(refused.json!.problems).toEqual([
      `repo: Acme/API is not in the allow list of ${join(root, 'agentsatwork.yaml')}`,
      'flow: expected one of: brownfield, greenfield',
      'autoMerge: expected true or false',
      'approvalRequired: expected true or false',
    ]);
  });

  it('makes a job of its own name for every request, and answers 404 for an unknown job', async () => {
    await start();
    // A job made here has no spec file, so two alike are two jobs.
    const first = (await call('POST', '/dev/jobs', SPEC)).json!.job;
    const second = (await call('POST', '/dev/jobs', SPEC)).json!.job;
    expect(second.name).not.toBe(first.name);
    expect((await call('GET', '/jobs/no-such-job')).status).toBe(404);
    expect((await call('GET', '/nothing-here')).status).toBe(404);
  });

  it('does nothing while the STOP file is present, and carries on when it is removed', async () => {
    await writeFile(join(root, 'STOP'), '');
    await start();
    const id = (await call('POST', '/dev/jobs', SPEC)).json!.job.id as string;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await executed(id)).toBe(0);

    await rm(join(root, 'STOP'));
    await until(async () => (await executed(id)) === 1);
  });

  it('keeps every job across a restart', async () => {
    await start();
    const id = (await call('POST', '/dev/jobs', SPEC)).json!.job.id as string;
    await call('POST', `/dev/jobs/${id}/events`, { type: 'PreflightPassed' });
    await runtime!.stop();

    await start();
    expect((await call('GET', '/jobs')).json!.jobs).toMatchObject([{ id, state: 'PreparingWorktree' }]);
  });

  it('cleans up again at startup an ended job that still has its folder, and leaves a cleaned one alone', async () => {
    await start();
    const unclean = (await call('POST', '/dev/jobs', SPEC)).json!.job.id as string;
    const clean = (await call('POST', '/dev/jobs', SPEC)).json!.job.id as string;
    const cleanups = async (id: string) => (await runtime!.store.ledger(id)).filter((entry) => entry.detail.kind === 'cleanup-worktree').length;
    for (const id of [unclean, clean]) await call('POST', `/jobs/${id}/cancel`);
    await until(async () => (await cleanups(unclean)) === 1 && (await cleanups(clean)) === 1);
    await runtime!.stop();
    // As a cleanup that failed, or a job that ended before cleanup was built, leaves it.
    await mkdir(join(root, 'jobs', unclean.slice(0, 8)), { recursive: true });

    await start();
    await until(async () => (await cleanups(unclean)) === 2);
    expect(await cleanups(clean)).toBe(1);
  });

  it('checks the access token on every request once one is configured', async () => {
    await start({ dashboard: { host: '127.0.0.1', port: 0, accessToken: 's3cret' } });
    expect((await call('GET', '/healthz')).status).toBe(401);
    expect((await call('GET', '/jobs', undefined, { Authorization: 'Bearer wrong' })).status).toBe(401);
    expect((await call('GET', '/jobs', undefined, { Authorization: 'Bearer s3cret' })).status).toBe(200);
  });

  it('refuses to start when the Postgres database does not answer, never naming its password, and starts outside dry run', async () => {
    const failed = start({ database: { kind: 'postgres', url: 'postgres://aaw:s3cret@127.0.0.1:1/aaw' } });
    await expect(failed).rejects.toThrow(StartupError);
    await expect(failed).rejects.toThrow('cannot open the Postgres database DATABASE_URL names: ');
    await expect(failed).rejects.not.toThrow('s3cret');
    await start({ dryRun: false });
    expect((await call('GET', '/jobs')).json).toMatchObject({ dryRun: false });
  });

  it('refuses to start when command_env or session_env lists a variable that is not set', async () => {
    await expect(start({ commandEnv: ['PATH', 'AGENTSATWORK_TEST_NOT_SET'] })).rejects.toThrow(
      'command_env lists AGENTSATWORK_TEST_NOT_SET, not set in the environment the runtime was started from',
    );
    await expect(start({ sessionEnv: ['AGENTSATWORK_TEST_NOT_SET'] })).rejects.toThrow('session_env lists AGENTSATWORK_TEST_NOT_SET');
  });

  it('takes its caps from the teampack, and refuses to start without one', async () => {
    expect((await start()).teampack.policy.caps.ci_fixes).toBe(4);
    await runtime!.stop();
    await expect(start({ teampack: join(root, 'no-teampack') })).rejects.toThrow(`no teampack at ${join(root, 'no-teampack', 'teampack.yaml')}`);
  });

  it('refuses to start when the dashboard address is taken', async () => {
    const first = await start();
    const second = startRuntime(config({ dashboard: { host: '127.0.0.1', port: first.address.port } }), { logger: silentLogger, effects: dryRunExecutor });
    await expect(second).rejects.toThrow('the address is already in use');
  });

  it("refuses to start with the real handlers and no coder token: even a dry run fetches for real", async () => {
    const withoutToken = startRuntime(config(), { logger: silentLogger });
    await expect(withoutToken).rejects.toThrow(StartupError);
    await expect(startRuntime(config(), { logger: silentLogger })).rejects.toThrow(`${join(root, 'env')} has no CODER_PAT`);
  });

  it('refuses to start with the real handlers and no reviewer token: the coder cannot approve its own pull requests', async () => {
    const coderOnly = config({ forge: { kind: 'github', coder: 'coder-bot', reviewer: 'reviewer-bot', coderToken: 'coder-token' } });
    await expect(startRuntime(coderOnly, { logger: silentLogger })).rejects.toThrow(`${join(root, 'env')} has no REVIEWER_PAT`);
  });
});
