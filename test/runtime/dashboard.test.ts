import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ForgeError } from '../../src/adapters/forge/forge.js';
import type { HarnessAdapter } from '../../src/adapters/harness/harness.js';
import type { Config } from '../../src/runtime/config/config.js';
import { createDashboard, type DashboardDeps } from '../../src/runtime/dashboard/server.js';
import { silentLogger } from '../../src/runtime/log.js';
import { DEFAULT_POLICY } from '../../src/runtime/machine/policy.js';
import { InterviewStore } from '../../src/runtime/store/interview-store.js';
import { SpecReviewStore } from '../../src/runtime/store/spec-review-store.js';
import { BUILT_PAGE, fakeDashboardBuild } from '../support/dashboard-build.js';
import { TO_AWAITING_CI } from '../support/drive.js';
import { Scenario } from '../support/scenario.js';

const CONFIG = { dryRun: true, dashboard: {}, repos: ['acme/api'], file: 'agentsatwork.yaml' } as unknown as Config;

const REPO_CONFIG = `stack: node
base_branch: main
approval: not_required
commands: { build: "true", test: "true", test_files: "true {files}", timeout_min: 1, whole_suite_in_session: true }
test_paths: ["test/**"]
migrations: { enabled: false }
coverage: { enabled: false }
protected_paths: []
human_merge_paths: []
required_checks: { source: ruleset }
auto_merge_label: llm-auto-merge
isolation: host
`;

let scenario: Scenario;
let reviewDetail: Record<string, unknown>;
beforeEach(async () => {
  reviewDetail = {};
  scenario = await Scenario.start({ executor: async (effect) => (effect.spec.kind === 'review' ? reviewDetail : { dryRun: true }) });
});
afterEach(() => scenario.close());

/** A dashboard over the scenario's store, listening on a free port, and a way to call it. */
async function serve(changes: Partial<DashboardDeps> = {}) {
  const server = createDashboard({ config: CONFIG, store: scenario.store, interviews: new InterviewStore(scenario.db), specReviews: new SpecReviewStore(scenario.db), interviewsOn: () => true, capsOf: () => DEFAULT_POLICY.caps, logger: silentLogger, jobView: { runtimeRoot: '/nowhere', harnesses: {} }, dashboardUrl: 'http://127.0.0.1:5199/dashboard', dashboardDir: fakeDashboardBuild(), ...changes });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  const call = async (path: string, method = 'GET', payload?: unknown) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, ...(payload === undefined ? {} : { body: JSON.stringify(payload) }) });
    const type = response.headers.get('content-type') ?? '';
    return { url: response.url, status: response.status, json: type.startsWith('application/json') ? ((await response.json()) as Record<string, unknown>) : {}, text: type.startsWith('text/html') ? await response.text() : '' };
  };
  return { call, close: () => new Promise((done) => server.close(done)) };
}

/** The dashboard as `npm run build` writes it, served by the runtime (decided 2026-11-28). */
describe('the built dashboard', () => {
  it('serves its page at every address the runtime links to', async () => {
    const { call, close } = await serve();
    try {
      for (const path of ['/dashboard', '/dashboard/people', '/dashboard/settings', '/dashboard/teampack', '/dashboard/architecture', '/dashboard/interviews', '/dashboard/interviews/2b1c-0000', '/dashboard/jobs/1f0a9c2e-0000-4000-8000-000000000000']) {
        expect(await call(path)).toMatchObject({ status: 200, text: BUILT_PAGE });
      }
    } finally {
      await close();
    }
  });

  it('serves its assets with their type, kept by the browser since their names carry a hash', async () => {
    const { call, close } = await serve();
    try {
      const { status, type, cache } = await raw(call, '/dashboard/assets/index-abc123.js');
      expect({ status, type, cache }).toEqual({ status: 200, type: 'text/javascript; charset=utf-8', cache: 'public, max-age=31536000, immutable' });
      expect((await raw(call, '/dashboard/assets/index-abc123.css')).type).toBe('text/css; charset=utf-8');
    } finally {
      await close();
    }
  });

  it('serves nothing outside its assets folder, nor a file it does not know the type of', async () => {
    const { call, close } = await serve();
    try {
      for (const path of ['/dashboard/assets/..%2Findex.html', '/dashboard/assets/.hidden.js', '/dashboard/assets/missing.js', '/dashboard/assets/index-abc123.exe', '/dashboard/assets/a/b.js']) {
        expect((await call(path)).status).toBe(404);
      }
    } finally {
      await close();
    }
  });

  it('says it is not built, and how to build it, when the folder holds no build', async () => {
    const empty = mkdtempSync(join(tmpdir(), 'agentsatwork-no-dashboard-'));
    const { call, close } = await serve({ dashboardDir: empty });
    try {
      const answer = await call('/dashboard');
      expect(answer.status).toBe(503);
      expect(answer.json.error).toBe(`the dashboard is not built: ${join(empty, 'index.html')} is missing. Run npm run build in the AgentsAtWork folder.`);
    } finally {
      await close();
    }
  });

  it('asks for the access token before it serves a page or an asset', async () => {
    const config = { ...CONFIG, dashboard: { accessToken: 'secret' } } as unknown as Config;
    const { call, close } = await serve({ config });
    try {
      expect((await call('/dashboard')).status).toBe(401);
      expect((await call('/dashboard/assets/index-abc123.js')).status).toBe(401);
    } finally {
      await close();
    }
  });
});

describe('the settings page', () => {
  it('reads the config file as it is on disk, and says so when it cannot', async () => {
    const folder = realpathSync(mkdtempSync(join(tmpdir(), 'agentsatwork-settings-')));
    const file = join(folder, 'agentsatwork.yaml');
    writeFileSync(file, 'dry_run: false\nrepos:\n  - acme/api\nforge:\n  kind: github\n  coder: coder-bot\n');
    const { call, close } = await serve({ config: { ...CONFIG, file } });
    try {
      expect((await call('/settings')).json).toEqual({ file, settings: { dry_run: false, repos: ['acme/api'], forge: { kind: 'github', coder: 'coder-bot' } } });
    } finally {
      await close();
    }
    const missing = join(folder, 'gone.yaml');
    const gone = await serve({ config: { ...CONFIG, file: missing } });
    try {
      const answer = await gone.call('/settings');
      expect(answer.status).toBe(500);
      expect(answer.json.error).toContain(`cannot read the config file ${missing}`);
    } finally {
      await gone.close();
    }
  });
});

describe('the architecture page', () => {
  it('answers the state machine as data', async () => {
    const { call, close } = await serve();
    try {
      const answer = (await call('/machine')).json as { states: { name: string }[]; transitions: unknown[] };
      expect(answer.states[0]!.name).toBe('Received');
      expect(answer.transitions.length).toBeGreaterThan(100);
    } finally {
      await close();
    }
  });
});

describe('the teampack page', () => {
  it('reads teampack.yaml and every file in the folder, leaving out hidden ones and the text of a large file', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agentsatwork-teampack-page-')));
    writeFileSync(join(dir, 'teampack.yaml'), 'name: acme\nroles:\n  engineer:\n    model: claude-opus-5-5\n');
    mkdirSync(join(dir, 'agents'));
    writeFileSync(join(dir, 'agents', 'engineer.md'), '# Engineer\n');
    mkdirSync(join(dir, '.git'));
    writeFileSync(join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    writeFileSync(join(dir, 'big.txt'), 'x'.repeat(256 * 1024 + 1));
    const { call, close } = await serve({ config: { ...CONFIG, teampack: dir } });
    try {
      expect((await call('/teampack')).json).toEqual({
        dir,
        settings: { name: 'acme', roles: { engineer: { model: 'claude-opus-5-5' } } },
        files: [
          { path: 'agents/engineer.md', bytes: 11, text: '# Engineer\n' },
          { path: 'big.txt', bytes: 256 * 1024 + 1, text: null },
          { path: 'teampack.yaml', bytes: 57, text: 'name: acme\nroles:\n  engineer:\n    model: claude-opus-5-5\n' },
        ],
      });
      expect((await call('/dashboard/teampack')).status).toBe(200);
    } finally {
      await close();
    }
    const gone = await serve({ config: { ...CONFIG, teampack: join(dir, 'gone') } });
    try {
      const answer = await gone.call('/teampack');
      expect(answer.status).toBe(500);
      expect(answer.json.error).toContain(`cannot read the teampack at ${join(dir, 'gone')}`);
    } finally {
      await gone.close();
    }
  });
});

/** The status and headers of a call, for a file that is neither JSON nor a page. */
async function raw(call: Awaited<ReturnType<typeof serve>>['call'], path: string) {
  const answer = await call(path);
  const response = await fetch(answer.url);
  return { status: response.status, type: response.headers.get('content-type'), cache: response.headers.get('cache-control') };
}

describe('a job at the end of a dry run', () => {
  it('is one waiting on CI with no pull request opened for real, in the list and on its own', async () => {
    const dry = await scenario.job({ issueNumber: 41 });
    const real = await scenario.job();
    for (const job of [dry, real]) await scenario.inject(job.id, TO_AWAITING_CI);
    await scenario.store.pullRequestOpened(real.id, { repo: 'acme/api', number: 7, url: 'https://github.com/acme/api/pull/7', baseBranch: 'main', headBranch: 'agentsatwork/x', requiredChecks: ['build'] });
    const { call, close } = await serve();
    try {
      const listed = (await call('/jobs')).json.jobs as { id: string; state: string; dryRunEnded: boolean }[];
      expect(listed.filter((job) => job.id === dry.id || job.id === real.id).map((job) => [job.id, job.state, job.dryRunEnded])).toEqual(
        expect.arrayContaining([
          [dry.id, 'AwaitingCi', true],
          [real.id, 'AwaitingCi', false],
        ]),
      );
      const ended = async (id: string) => ((await call(`/jobs/${id}`)).json as { job: { dryRunEnded: boolean } }).job.dryRunEnded;
      // Each job also names its issue's address, for the dashboard to link to.
      const issueUrl = (id: string) => (listed as unknown as { id: string; issueUrl: string | null }[]).find((job) => job.id === id)!.issueUrl;
      expect(issueUrl(dry.id)).toBe('https://github.com/acme/api/issues/41');
      expect(issueUrl(real.id)).toBeNull();
      // And its pull request, once one was opened for real, for the list's pull request column.
      const pullRequest = (id: string) => (listed as unknown as { id: string; pullRequest: unknown }[]).find((job) => job.id === id)!.pullRequest;
      expect(pullRequest(dry.id)).toBeNull();
      expect(pullRequest(real.id)).toEqual({ number: 7, url: 'https://github.com/acme/api/pull/7', state: 'open' });
      expect(await ended(dry.id)).toBe(true);
      expect(await ended(real.id)).toBe(false);
    } finally {
      await close();
    }
  });
});

describe('the loops of a job', () => {
  it('are sent with how often each ran and may run, but for the two that never park, and without limits when the teampack is not loaded', async () => {
    const job = await scenario.job();
    const loops = async (call: Awaited<ReturnType<typeof serve>>['call']) => (await call(`/jobs/${job.id}`)).json.loops as { name: string; used: number; limit: number | null }[];
    const known = await serve();
    try {
      const sent = await loops(known.call);
      expect(sent.find((loop) => loop.name === 'review_rounds')).toEqual({ name: 'review_rounds', used: 0, limit: 10 });
      // One more than its cap: past it a cut-off session gets one fresh session before the job parks.
      expect(sent.find((loop) => loop.name === 'session_recoveries')).toEqual({ name: 'session_recoveries', used: 0, limit: 2 });
      expect(sent.map((loop) => loop.name)).not.toContain('coverage_topups');
      expect(sent.map((loop) => loop.name)).not.toContain('question_rounds');
    } finally {
      await known.close();
    }
    const unknown = await serve({ capsOf: () => null });
    try {
      expect((await loops(unknown.call)).every((loop) => loop.limit === null)).toBe(true);
    } finally {
      await unknown.close();
    }
  });
});

describe('resuming a parked job from the dashboard', () => {
  it("refuses with the guard's reason, and leaves the job parked, while the guard says nothing is new", async () => {
    const job = await scenario.job();
    await scenario.inject(job.id, [{ type: 'PreflightFailed', reason: 'the coder token expired' }]);
    let refusal: string | null = 'nothing has changed since the job stopped. Write who is right on the issue, then resume the job.';
    const { call, close } = await serve({ resumeRefusal: async () => refusal });
    try {
      expect(await call(`/jobs/${job.id}/resume`, 'POST')).toMatchObject({ status: 409, json: { accepted: false, why: refusal } });
      expect((await scenario.store.get(job.id)).state).toBe('NeedsHuman');

      refusal = null;
      expect(await call(`/jobs/${job.id}/resume`, 'POST')).toMatchObject({ status: 200, json: { accepted: true, job: { state: 'Received' } } });
    } finally {
      await close();
    }
  });
});

describe('the findings nobody fixed on a merged job', () => {
  const AT = '2026-09-19T12:00:00.000Z';
  const addFinding = (jobId: string, id: string, fields: { severity: string; title: string; status: string; answer: string | null; answerReason?: string }) =>
    scenario.db
      .insertInto('findings')
      .values({ job_id: jobId, id, role: 'reviewer', round: 1, file: 'src/list.ts', line: 12, severity: fields.severity, title: fields.title, detail: `Detail of ${fields.title}.`, status: fields.status, answer: fields.answer, answer_reason: fields.answerReason ?? null, reply: null, raised_at: AT, updated_at: AT })
      .execute();

  /** A merged job whose review left one finding open, one declined with a reason the reviewer accepted, and one fixed. */
  async function merged() {
    const job = await scenario.job();
    await addFinding(job.id, 'reviewer-1-1', { severity: 'Low', title: 'No test for the empty list', status: 'open', answer: null });
    await addFinding(job.id, 'reviewer-1-2', { severity: 'High', title: 'The retry loop has no limit', status: 'resolved', answer: 'declined', answerReason: 'Existing code, outside this spec.' });
    await addFinding(job.id, 'reviewer-1-3', { severity: 'Medium', title: 'Wrong name', status: 'resolved', answer: 'fixed' });
    await scenario.inject(job.id, [...TO_AWAITING_CI, { type: 'ChecksPassed' }, { type: 'ApprovedAndGreen' }, { type: 'MergePreconditionsMet' }, { type: 'PullRequestMerged' }]);
    return job;
  }
  const waiting = async (call: Awaited<ReturnType<typeof serve>>['call'], jobId: string) =>
    ((await call('/jobs')).json.jobs as { id: string; undecidedFindings: number }[]).find((one) => one.id === jobId)!.undecidedFindings;

  it('files a finding as an issue assigned to the coder, with the finding, the reason it was declined, and the note, once', async () => {
    const job = await merged();
    const filed: { repo: string; title: string; body: string }[] = [];
    const fileIssue = async (repo: string, text: { title: string; body: string }) => {
      filed.push({ repo, ...text });
      return { number: 40, url: 'https://github.com/acme/api/issues/40' };
    };
    const { call, close } = await serve({ config: { ...CONFIG, dryRun: false }, fileIssue });
    try {
      expect(await waiting(call, job.id)).toBe(2);
      const answer = await call(`/jobs/${job.id}/findings/reviewer-1-2/file`, 'POST', { note: 'Cap it at five tries.' });
      expect(answer).toMatchObject({ status: 200, json: { finding: { id: 'reviewer-1-2', followUp: { decision: 'filed', issue: 40, url: 'https://github.com/acme/api/issues/40' } } } });
      expect(filed).toHaveLength(1);
      expect(filed[0]).toMatchObject({ repo: 'acme/api', title: 'Follow up: The retry loop has no limit' });
      const body = filed[0]!.body;
      expect(body.startsWith('```yaml\nflow: brownfield\nauto_merge: true\napproval: not_required\n```\n')).toBe(true);
      expect(body).toContain('`src/list.ts` line 12, at severity High');
      expect(body).toContain('Detail of The retry loop has no limit.');
      expect(body).toContain('Existing code, outside this spec.');
      expect(body).toContain('## From the person who filed this\n\nCap it at five tries.');
      expect(body).toContain(`http://127.0.0.1:5199/dashboard/jobs/${job.id}`);
      expect(await waiting(call, job.id)).toBe(1);

      expect(await call(`/jobs/${job.id}/findings/reviewer-1-2/file`, 'POST', {})).toMatchObject({ status: 409, json: { error: 'finding reviewer-1-2 is filed already, as issue #40' } });
      expect(filed).toHaveLength(1);
    } finally {
      await close();
    }
  });

  it('dismisses a finding and brings it back, and lets nothing else be decided', async () => {
    const job = await merged();
    const { call, close } = await serve();
    try {
      expect(await call(`/jobs/${job.id}/findings/reviewer-1-1/dismiss`, 'POST')).toMatchObject({ status: 200, json: { finding: { followUp: { decision: 'dismissed' } } } });
      expect(await waiting(call, job.id)).toBe(1);
      expect(await call(`/jobs/${job.id}/findings/reviewer-1-1/dismiss`, 'POST')).toMatchObject({ status: 409, json: { error: 'finding reviewer-1-1 is dismissed already' } });
      expect(await call(`/jobs/${job.id}/findings/reviewer-1-1/undismiss`, 'POST')).toMatchObject({ status: 200, json: { finding: { followUp: null } } });
      expect(await call(`/jobs/${job.id}/findings/reviewer-1-1/undismiss`, 'POST')).toMatchObject({ status: 409, json: { error: 'finding reviewer-1-1 is not dismissed' } });
      expect(await waiting(call, job.id)).toBe(2);

      expect(await call(`/jobs/${job.id}/findings/reviewer-1-3/dismiss`, 'POST')).toMatchObject({ status: 409, json: { error: 'finding reviewer-1-3 was fixed' } });
      expect(await call(`/jobs/${job.id}/findings/reviewer-9-9/dismiss`, 'POST')).toMatchObject({ status: 404 });
      // Dry run files nothing.
      expect(await call(`/jobs/${job.id}/findings/reviewer-1-1/file`, 'POST', {})).toMatchObject({ status: 409, json: { error: 'the runtime runs dry, and files no issue' } });

      const running = await scenario.job();
      await addFinding(running.id, 'reviewer-1-1', { severity: 'Low', title: 'No test', status: 'open', answer: null });
      expect(await call(`/jobs/${running.id}/findings/reviewer-1-1/dismiss`, 'POST')).toMatchObject({
        status: 409,
        json: { error: `job ${running.name} has not merged, so the code finding reviewer-1-1 names is not on the base branch yet` },
      });
      expect(await waiting(call, running.id)).toBe(0);
    } finally {
      await close();
    }
  });

  it('leaves the finding undecided when the issue cannot be filed', async () => {
    const job = await merged();
    const fileIssue = async (): Promise<never> => {
      throw new ForgeError('gh issue create failed: HTTP 502');
    };
    const { call, close } = await serve({ config: { ...CONFIG, dryRun: false }, fileIssue });
    try {
      expect(await call(`/jobs/${job.id}/findings/reviewer-1-1/file`, 'POST', { note: 7 })).toMatchObject({ status: 400, json: { error: 'note must be text' } });
      expect(await call(`/jobs/${job.id}/findings/reviewer-1-1/file`, 'POST', {})).toMatchObject({ status: 502, json: { error: 'the issue could not be filed: gh issue create failed: HTTP 502' } });
      expect(await waiting(call, job.id)).toBe(2);
      expect((await scenario.store.findings(job.id)).find((one) => one.id === 'reviewer-1-1')!.followUp).toBeNull();
    } finally {
      await close();
    }
  });
});

describe('the page of a job', () => {
  let root: string;
  let worktree: string;
  const git = (...args: string[]) => execFileSync('git', args, { cwd: worktree, encoding: 'utf8', env: { PATH: process.env.PATH ?? '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } }).trim();
  const commit = (message: string) => {
    git('add', '--all');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '--quiet', '-m', message);
    return git('rev-parse', 'HEAD');
  };

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'agentsatwork-page-')));
    worktree = join(root, 'worktrees', 'job00001');
    mkdirSync(worktree, { recursive: true });
    git('init', '--quiet', '--initial-branch', 'main');
    writeFileSync(join(worktree, 'a.ts'), 'one\ntwo\nthree\nfour\n');
    commit('Base');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    git('checkout', '--quiet', '-b', 'agentsatwork/job00001');
  });

  /** A job in review, its worktree and repo config in place, and a review round kept with `detail`. */
  async function reviewed(detail: (head: string) => Record<string, unknown>) {
    writeFileSync(join(worktree, 'a.ts'), 'one\ntwo\nTHREE\nfour\n');
    writeFileSync(join(worktree, 'b.ts'), 'export {};\n');
    const head = commit('Round one');
    const job = await scenario.job();
    await scenario.store.setWorktree(job.id, { branch: 'agentsatwork/job00001', path: worktree });
    mkdirSync(join(root, 'jobs', job.name), { recursive: true });
    writeFileSync(join(root, 'jobs', job.name, 'repo-config.yml'), REPO_CONFIG);
    reviewDetail = detail(head);
    await scenario.inject(job.id, [
      { type: 'PreflightPassed' },
      { type: 'WorktreeReady', approval: 'not_required' },
      { type: 'ImplementationCompleted' },
      { type: 'BuildPassed' },
      { type: 'MigrationNotApplicable' },
    ]);
    return { job, head };
  }

  it('serves the page, and the job with each review round as the ledger keeps it', async () => {
    const plan = [{ id: '1', text: 'Shout the third line.' }];
    const requirements = { reviewer: [{ id: '1', status: 'done', note: 'a.ts', text: null }] };
    const { job, head } = await reviewed((head) => ({ round: 1, reviewed: head, fixable: 0, findings: { reviewer: [] }, earlier: { reviewer: [] }, plan, requirements }));
    const { call, close } = await serve({ jobView: { runtimeRoot: root, harnesses: {} } });
    try {
      const page = await call(`/dashboard/jobs/${job.id}`);
      expect(page.status).toBe(200);
      expect(page.text).toBe(BUILT_PAGE);
      expect((await call(`/jobs/${job.id}`)).json).toMatchObject({ rounds: [{ round: 1, head, plan, requirements }], findings: [], pullRequest: null });
    } finally {
      await close();
    }
  });

  it("shows the code a round saw, the code now with what is not committed, and says when a round's code is gone", async () => {
    const { job, head } = await reviewed((head) => ({ round: 1, reviewed: head, fixable: 0, findings: {}, earlier: {} }));
    writeFileSync(join(worktree, 'a.ts'), 'one\ntwo\nTHREE\nFOUR\n');
    writeFileSync(join(worktree, 'c.ts'), 'new\n');
    const { call, close } = await serve({ jobView: { runtimeRoot: root, harnesses: {} } });
    try {
      const round = (await call(`/jobs/${job.id}/diff?round=1`)).json;
      expect(round).toMatchObject({ kept: true, truncated: false, untracked: [] });
      expect(round.diff).toContain('-three\n+THREE');
      expect(round.diff).toContain('+++ b/b.ts');
      expect(round.diff).not.toContain('FOUR');

      const now = (await call(`/jobs/${job.id}/diff?round=now`)).json;
      expect(now.diff).toContain('-three\n-four\n+THREE\n+FOUR');
      expect(now.untracked).toEqual(['c.ts']);

      expect((await call(`/jobs/${job.id}/diff?round=2`)).json).toEqual({ kept: false, why: 'the job has no review round 2', diff: '', truncated: false, untracked: [] });
      expect((await call(`/jobs/${job.id}/diff?round=latest`)).status).toBe(400);

      // A merged job's round commits go once git prunes them, and its worktree is removed.
      git('checkout', '--quiet', '--force', 'main');
      git('branch', '--quiet', '-D', 'agentsatwork/job00001');
      git('reflog', 'expire', '--expire=now', '--all');
      git('gc', '--quiet', '--prune=now');
      expect((await call(`/jobs/${job.id}/diff?round=1`)).json).toMatchObject({ kept: false, why: `the code round 1 saw (${head.slice(0, 12)}) is no longer kept: git removes a merged job's commits after a while` });
    } finally {
      await close();
    }
  });

  it('reads a session transcript through the adapter of the harness that ran it', async () => {
    const job = await scenario.job();
    const transcript = join(root, 'jobs', job.name, 'logs', 'implement.jsonl');
    mkdirSync(join(root, 'jobs', job.name, 'logs'), { recursive: true });
    writeFileSync(transcript, 'one line\n');
    await scenario.store.sessionStarted({ jobId: job.id, label: 'implement', role: 'engineer', harness: 'fake', sessionId: 's-1', transcriptPath: transcript });
    const fake = { view: (text: string, cwd: string | null) => ({ steps: [{ kind: 'message', title: `${text.trim()} in ${cwd}`, detail: '', failed: false }], context: null }) } as unknown as HarnessAdapter;
    const { call, close } = await serve({ jobView: { runtimeRoot: root, harnesses: { fake } } });
    try {
      expect((await call(`/jobs/${job.id}/sessions/1/transcript`)).json).toEqual({ ended: false, steps: [{ kind: 'message', title: 'one line in null', detail: '', failed: false }], context: null });
      expect(await call(`/jobs/${job.id}/sessions/2/transcript`)).toMatchObject({ status: 404, json: { error: 'job job00001 has no session 2' } });
    } finally {
      await close();
    }
  });
});

describe('the People page', () => {
  const NOW = new Date(2026, 10, 26, 12, 0, 0);
  const ago = (hours: number) => new Date(NOW.getTime() - hours * 3_600_000).toISOString();
  let n = 0;
  const run = (jobId: string, sessionId: string, startedAt: string, costUsd: number, turns: number) =>
    scenario.db
      .insertInto('sessions')
      .values({ transcript_path: `/t/${++n}.jsonl`, job_id: jobId, label: 'implement', role: 'engineer', harness: 'claude-code', session_id: sessionId, started_at: startedAt, ended_at: startedAt, is_error: 0, error_kind: null, cost_usd: costUsd, tokens: costUsd * 1000, turns, model: null, pid: null, process_started_at: null })
      .execute();

  it("shows each person's spend for today, 7 days, and 30 days, with what the last look at their logins found", async () => {
    const dana = await scenario.job({ person: 'Dana@acme.example' });
    const danaEarlier = await scenario.job({ person: 'dana@acme.example' });
    const gone = await scenario.job({ person: 'ola@acme.example' });
    const nobody = await scenario.job();
    await run(dana.id, 's-1', ago(1), 1, 3);
    await run(dana.id, 's-2', ago(72), 2, 4);
    await run(danaEarlier.id, 's-3', ago(20 * 24), 4, 5);
    await run(danaEarlier.id, 's-4', ago(40 * 24), 8, 6);
    await run(gone.id, 's-5', ago(1), 0.5, 1);
    await run(nobody.id, 's-6', ago(48), 0.25, 1);
    const peopleDir = realpathSync(mkdtempSync(join(tmpdir(), 'agentsatwork-people-page-')));
    const works = { email: 'Dana@acme.example', tool: 'claude-code', kind: 'works', found: 'the claude-code login works in a session of one turn' };
    writeFileSync(join(peopleDir, 'checked.json'), JSON.stringify({ at: ago(5), findings: [works] }));
    const people = [
      { email: 'Dana@acme.example', github: 'dana-acme' },
      { email: 'eli@acme.example', github: 'eli-acme' },
    ];
    const { call, close } = await serve({ config: { ...CONFIG, people, peopleDir }, now: () => NOW });
    try {
      const zero = { jobs: 0, sessions: 0, costUsd: 0, tokens: 0, turns: 0 };
      const answer = (await call('/people')).json as { checkedAt: string; people: unknown[] };
      expect(answer.checkedAt).toBe(ago(5));
      expect(answer.people).toMatchObject([
        {
          email: 'Dana@acme.example',
          github: 'dana-acme',
          listed: true,
          logins: [works],
          today: { jobs: 1, sessions: 1, costUsd: 1, tokens: 1000, turns: 3 },
          week: { jobs: 1, sessions: 2, costUsd: 3, tokens: 3000, turns: 7 },
          month: { jobs: 2, sessions: 3, costUsd: 7, tokens: 7000, turns: 12 },
        },
        { email: 'eli@acme.example', listed: true, logins: [], today: zero, week: zero, month: zero },
        { email: 'ola@acme.example', github: null, listed: false, today: { jobs: 1, costUsd: 0.5 } },
        { email: null, listed: false, today: zero, week: { jobs: 1, costUsd: 0.25 } },
      ]);
      expect((await call('/dashboard/people')).text).toBe(BUILT_PAGE);
    } finally {
      await close();
    }
  });
});
