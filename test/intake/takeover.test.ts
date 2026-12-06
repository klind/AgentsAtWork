import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ForgeError, type ForgeAdapter, type LabeledPullRequest, type TakeOverCalls } from '../../src/adapters/forge/forge.js';
import type { HarnessAdapter } from '../../src/adapters/harness/harness.js';
import { scanTakeovers, specOf, syncTakenOver, type TakeoverDeps } from '../../src/runtime/intake/takeover.js';
import { silentLogger } from '../../src/runtime/log.js';
import { parseRepoConfig } from '../../src/runtime/repo/repo-config.js';
import { parseSpec } from '../../src/runtime/spec/spec.js';
import { PullRequestTakenError } from '../../src/runtime/store/job-store.js';
import { Scenario } from '../support/scenario.js';

const CONFIG = parseRepoConfig(
  'stack: node\nbase_branch: main\napproval: not_required\ncommands: { build: "true", test: "true", test_files: "true {files}", timeout_min: 1, whole_suite_in_session: true }\ntest_paths: ["test/**"]\nmigrations: { enabled: false }\ncoverage: { enabled: false }\n' +
    'protected_paths: [infra/]\nhuman_merge_paths: []\nrequired_checks: { source: list, names: [build] }\nauto_merge_label: llm-auto-merge\nisolation: host\n',
  'test',
);

/** The people list: kp adds the labels. */
const PEOPLE = [{ email: 'kp@acme.example', github: 'kp' }];
const TOOL = { id: 'claude-code', login: { kind: 'token', present: (folder: string) => existsSync(join(folder, 'login')), env: () => ({}) } } as unknown as HarnessAdapter;

const pr = (overrides: Partial<LabeledPullRequest> = {}): LabeledPullRequest => ({
  number: 7,
  url: 'https://github.com/acme/api/pull/7',
  title: 'Add a health endpoint',
  body: 'Adds `GET /health`.',
  author: 'dana',
  headBranch: 'dana/health',
  baseBranch: 'main',
  headSha: 'a'.repeat(40),
  fromFork: false,
  draft: false,
  ...overrides,
});

/** A stand-in code host: the labeled pull requests, who added the label and when, every comment, and the labels. */
function fakeHost(labeled: LabeledPullRequest[]) {
  const comments: string[] = [];
  const labels = new Map<number, string[]>();
  const made: string[] = [];
  const state = { labeledBy: { login: 'kp', event: 'e1' } as { login: string; event: string } | null, changed: ['src/health.ts'], refuseComment: false };
  const takeOver: TakeOverCalls = {
    labeledPullRequests: async () => labeled,
    labelAddedBy: async () => state.labeledBy,
    closingIssues: async () => [{ repo: 'acme/api', number: 3, title: 'We need a health check', body: 'The load balancer needs one.' }],
    editLabels: async (ref, add, remove) => {
      for (const name of add) if (!made.includes(name)) throw new ForgeError(`'${name}' not found`);
      labels.set(ref.number, [...(labels.get(ref.number) ?? []).filter((name) => !remove.includes(name)), ...add]);
    },
    createLabel: async (_repo, label) => void made.push(label.name),
  };
  const forge = {
    comment: async (ref: { number: number }, body: string) => {
      if (state.refuseComment) throw new ForgeError('refused');
      comments.push(`#${ref.number}: ${body}`);
    },
    changedFiles: async () => state.changed,
    requiredChecks: async () => ['ci'],
    status: async (ref: { number: number }) => ({ state: 'OPEN', headSha: 'a'.repeat(40), labels: labels.get(ref.number) ?? [], checks: [], mergeable: 'MERGEABLE', autoMergeEnabled: false }),
  } as unknown as ForgeAdapter;
  return { takeOver, forge, comments, labels, state };
}

describe('the spec of a pull request taken over', () => {
  it('is a brownfield spec that merges by itself, from the title, the description, and the closed issues', () => {
    const text = specOf('acme/api', pr(), [{ repo: 'acme/api', number: 3, title: 'We need a health check', body: 'The load balancer needs one.' }], 'llm-auto-merge', 'kp');
    const spec = parseSpec(text, 'x');
    expect(spec).toMatchObject({ title: 'Add a health endpoint', repo: 'acme/api', flow: 'brownfield', autoMerge: true, approval: 'not_required', author: 'dana' });
    expect(spec.body).toContain('Adds `GET /health`.');
    expect(spec.body).toContain('## Closes #3: We need a health check');
    expect(spec.body).toContain('Read the code on the branch');
  });
});

describe('taking over a labeled pull request', () => {
  let root: string;
  let scenario: Scenario;

  const deps = (host: ReturnType<typeof fakeHost>, more: Partial<TakeoverDeps> = {}): TakeoverDeps => ({
    runtimeRoot: root,
    repos: ['acme/api'],
    store: scenario.store,
    forge: host.forge,
    takeOver: host.takeOver,
    repoConfig: async () => CONFIG,
    pipelineLogins: ['coder-bot', 'reviewer-bot'],
    people: { list: PEOPLE, dir: join(root, 'people'), harnesses: [TOOL] },
    dryRun: false,
    logger: silentLogger,
    dashboardUrl: 'http://dash',
    ...more,
  });

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'agentsatwork-takeover-'));
    await mkdir(join(root, 'people', 'kp@acme.example', 'claude-code'), { recursive: true });
    await writeFile(join(root, 'people', 'kp@acme.example', 'claude-code', 'login'), '');
    scenario = await Scenario.start();
  });

  afterEach(async () => {
    await scenario.close();
    await rm(root, { recursive: true, force: true });
  });

  it("makes a job on the labeler's logins, with the pull request as its own, and files its spec", async () => {
    const host = fakeHost([pr()]);
    await scanTakeovers(deps(host));
    const [job] = await scenario.store.list();
    expect(job).toMatchObject({ repo: 'acme/api', person: 'kp@acme.example', takenOver: true, autoMerge: true, flow: 'brownfield', branch: 'dana/health', takenOverPr: 7, labelEvent: 'e1' });
    expect(await scenario.store.pullRequestOf(job!.id)).toMatchObject({ number: 7, headBranch: 'dana/health', requiredChecks: ['build'] });
    expect(await readFile(join(root, 'jobs', job!.name, 'spec.md'), 'utf8')).toContain('title: "Add a health endpoint"');
    expect(host.comments).toEqual([]);

    // Seen again: it has a job, and is left alone.
    await scanTakeovers(deps(host));
    expect(await scenario.store.list()).toHaveLength(1);
  });

  it('takes it over again only after a new label event', async () => {
    const host = fakeHost([pr()]);
    await scanTakeovers(deps(host));
    const [first] = await scenario.store.list();
    await scenario.db.updateTable('jobs').set({ state: 'Cancelled', ended_at: '2026-11-07T12:00:00Z' }).where('id', '=', first!.id).execute();
    await scanTakeovers(deps(host));
    expect(await scenario.store.list()).toHaveLength(1);

    host.state.labeledBy = { login: 'kp', event: 'e2' };
    await scanTakeovers(deps(host));
    expect((await scenario.store.list()).map((job) => job.labelEvent).sort()).toEqual(['e1', 'e2']);
  });

  it('refuses one person may not run, a fork, and a protected path, once per label event each', async () => {
    const cases: [Partial<LabeledPullRequest>, (host: ReturnType<typeof fakeHost>) => void, string][] = [
      [{ number: 1, fromFork: true }, () => {}, 'its branch is in a fork'],
      [{ number: 2 }, (host) => void (host.state.labeledBy = { login: 'stranger', event: 'e1' }), "@stranger, who added the label, is not on this AgentsAtWork's list of people"],
      [{ number: 3 }, (host) => void (host.state.labeledBy = { login: 'Coder-Bot', event: 'e1' }), 'an account of AgentsAtWork itself'],
      [{ number: 4 }, (host) => void (host.state.changed = ['infra/main.tf']), 'it changes `infra/main.tf`'],
    ];
    for (const [overrides, arrange, said] of cases) {
      const host = fakeHost([pr(overrides)]);
      arrange(host);
      await scanTakeovers(deps(host));
      await scanTakeovers(deps(host));
      expect(host.comments).toHaveLength(1);
      expect(host.comments[0]).toContain(said);
    }
    expect(await scenario.store.list()).toEqual([]);
  });

  it('waits on a draft and on another base, with one comment, and takes it over once that changes', async () => {
    const labeled = [pr({ draft: true })];
    const host = fakeHost(labeled);
    await scanTakeovers(deps(host));
    await scanTakeovers(deps(host));
    expect(host.comments).toEqual([expect.stringContaining('is a draft')]);
    labeled[0] = pr({ baseBranch: 'release' });
    await scanTakeovers(deps(host));
    expect(host.comments[1]).toContain('goes into `release`');
    expect(await scenario.store.list()).toEqual([]);

    labeled[0] = pr();
    await scanTakeovers(deps(host));
    expect(await scenario.store.list()).toHaveLength(1);
  });

  it('writes a refused comment again at the next scan, and nothing in dry run', async () => {
    const host = fakeHost([pr({ fromFork: true })]);
    host.state.refuseComment = true;
    await expect(scanTakeovers(deps(host))).resolves.toBeUndefined();
    host.state.refuseComment = false;
    await scanTakeovers(deps(host));
    expect(host.comments).toHaveLength(1);

    const quiet = fakeHost([pr({ number: 9, fromFork: true })]);
    await scanTakeovers(deps(quiet, { dryRun: true }));
    expect(quiet.comments).toEqual([]);
  });

  it('lets one live job have the pull request', async () => {
    const host = fakeHost([pr()]);
    await scanTakeovers(deps(host));
    const input = { repo: 'acme/api', person: 'kp@acme.example', title: 'x', labelEvent: 'e9', pullRequest: { number: 7, url: pr().url, baseBranch: 'main', headBranch: 'dana/health', headSha: 'b'.repeat(40), requiredChecks: [] } };
    await expect(scenario.store.createTakenOver(input)).rejects.toBeInstanceOf(PullRequestTakenError);
  });

  it('tells the pull request it was taken, shows the status label, and tells it once of a cancel', async () => {
    const host = fakeHost([pr()]);
    await scanTakeovers(deps(host));
    await syncTakenOver(deps(host));
    await syncTakenOver(deps(host));
    expect(host.comments).toEqual([expect.stringContaining('AgentsAtWork took over this pull request as job')]);
    expect(host.comments[0]).toContain('http://dash/jobs/');
    expect(host.labels.get(7)).toEqual(['aaw: implementing']);

    const [job] = await scenario.store.list();
    await scenario.store.apply(job!.id, { type: 'CancelRequested', by: 'test' });
    await syncTakenOver(deps(host));
    await syncTakenOver(deps(host));
    expect(host.comments).toHaveLength(2);
    expect(host.comments[1]).toContain('was cancelled');
    expect(host.labels.get(7)).toEqual([]);
  });

  it('leaves an auto-merge label that shares the status prefix, and takes off status labels of the earlier prefix', async () => {
    const host = fakeHost([pr()]);
    // Taking `aaw: auto-merge` off would cancel the job, since the label is what hands it over.
    host.labels.set(7, ['aaw: auto-merge', 'agentsatwork: implementing']);
    await scanTakeovers(deps(host));
    await syncTakenOver(deps(host));
    expect(host.labels.get(7)).toEqual(['aaw: auto-merge', 'aaw: implementing']);
  });
});
