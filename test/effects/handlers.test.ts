import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ForgeError, type CiJob, type CiReads, type CiRun, type ForgeAdapter, type MergeWay, type NewPullRequest, type PullRequestStatus, type Review, type Written } from '../../src/adapters/forge/forge.js';
import type { TrackerAdapter } from '../../src/adapters/tracker/tracker.js';
import { pollPullRequests } from '../../src/runtime/pull-request/poller.js';
import type { HarnessAdapter, SessionRequest, SessionResult } from '../../src/adapters/harness/harness.js';
import { nodeStack } from '../../src/adapters/stack/node/node.js';
import { fail, pass, type CheckLine } from '../../src/runtime/doctor/check.js';
import { createEffectExecutor, type EffectWorker } from '../../src/runtime/effects/handlers.js';
import { createScheduler } from '../../src/runtime/effects/worker.js';
import { hostExecutor } from '../../src/runtime/executor/host.js';
import type { PushLease } from '../../src/runtime/git.js';
import { silentLogger } from '../../src/runtime/log.js';
import { loadTeampack, type Teampack } from '../../src/runtime/teampack/teampack.js';
import { fixedTeampack } from '../../src/runtime/teampack/teampacks.js';
import { NotifyError, type NotifyEvent } from '../../src/runtime/notify/notify.js';
import type { Job } from '../../src/runtime/store/job-store.js';
import { Worktrees } from '../../src/runtime/worktree/worktrees.js';
import { resumeRefusal } from '../../src/runtime/park/park.js';
import { Scenario } from '../support/scenario.js';
import { fakeCi, type CiState } from '../support/ci.js';

const TEAMPACK = loadTeampack(fileURLToPath(new URL('../../teampacks/example', import.meta.url)));
const OK: SessionResult = { sessionId: 'sess-1', isError: false, turns: 5, resultText: 'done', costUsd: 0.1 };

const repoConfig = (changes: Record<string, string> = {}) =>
  Object.entries({
    stack: 'node',
    base_branch: 'main',
    approval: 'not_required',
    commands: '{ build: "test -f feature.ts", test: "true", test_files: "true {files}", timeout_min: 1, whole_suite_in_session: true }',
    test_paths: '["test/**"]',
    migrations: '{ enabled: false }',
    coverage: '{ enabled: false }',
    protected_paths: '[]',
    human_merge_paths: '[]',
    required_checks: '{ source: ruleset }',
    auto_merge_label: 'llm-auto-merge',
    isolation: 'host',
    ...changes,
  })
    .map(([key, value]) => `${key}: ${value}\n`)
    .join('');

const SPEC = `---
title: Add the feature file
repo: acme/api
flow: brownfield
auto_merge: true
approval: not_required
---

Add the feature file.
`;

function git(cwd: string, ...args: string[]): string {
  // The developer's own git config may record conflict resolutions, which prints a line per file.
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'rerere.enabled=false', ...args], { cwd, encoding: 'utf8' }).trim();
}

let root: string;
let remote: string;
/** A home folder whose git config names the operator, for a session environment that has one. */
let home: string;
/** The environment a session gets. Without a home it has no git identity. */
let sessionEnv: Record<string, string>;
let scenario: Scenario;
let sessions: SessionRequest[];
/** The park triage's sessions, and what it answers, one by one; once these run out it explains as EXPLAINED. */
let triages: SessionRequest[];
let triageAnswers: (string | SessionResult | ((request: SessionRequest) => string | Promise<string>))[];
const EXPLAINED = JSON.stringify({
  headline: 'Look at the reason, then resume.',
  summary: 'The job stopped for the reason given.',
  steps: [{ kind: 'resume', title: 'Resume', text: 'Press Resume on the job page.' }],
});
/** What the stand-in agent does in the worktree, and what it reports, per session. */
let agent: (request: SessionRequest, signal?: AbortSignal) => SessionResult | Promise<SessionResult>;
/**
 * Whether the stand-in engineer leaves its account for the pull request after its session, as every
 * engineer's prompt tells it to. A test of the check turns it off and writes the file itself.
 */
let writesAccount: boolean;
/** The account a well-behaved engineer leaves in `.agent/pull-request.md`. */
const ACCOUNT = '## Summary\n\nAdded the feature file.\n\n## Test plan\n\nThe build gate runs the whole suite.\n';
/** What the agent tool's own check says in the pre-job check. */
let harnessLines: CheckLine[];
/** What a transcript on disk says its run came to, by transcript path, for runs booked from disk. */
let onDisk: Record<string, SessionResult>;
/** The effect worker of the running scenario, for stopping what it is doing. */
let worker: EffectWorker;

/**
 * What the reviewer answers, round by round: the text as it is, or a verdict made for the earlier
 * findings the reviewer was shown. Once these run out it finds nothing.
 */
type Scripted = string | ((earlierIds: string[]) => string);
let verdicts: Scripted[];
/** A verdict with these new findings. Every earlier finding is resolved, but for those in `keptOpen`, by id, with the reviewer's reply. */
const verdict =
  (findings: unknown[], keptOpen: Record<string, string> = {}): Scripted =>
  (earlierIds) =>
    JSON.stringify({
      earlier: earlierIds.map((id) => (id in keptOpen ? { id, status: 'still_open', detail: keptOpen[id] } : { id, status: 'resolved' })),
      findings,
      requirements: [{ id: '1', status: 'done', note: 'feature.ts' }],
    });
const CLEAN_TEXT = '{"earlier": [], "findings": [], "requirements": [{"id": "1", "status": "done"}]}';
/** The plan an engineer writes, with the numbered Requirements the review ticks off. */
const PLAN = '# Plan\n\n## Requirements\n\n1. Add the feature.\n';
const CLEAN = verdict([]);
const WRONG = (severity: string) => ({ file: 'feature.ts', line: 1, severity, title: 'Wrong', detail: 'Make it right.' });
const finding = (severity: string) => verdict([WRONG(severity)]);

/** The ids of the earlier findings a review prompt lists. */
const earlierIds = (prompt: string): string[] => [...prompt.matchAll(/^- `([^`]+)` \(/gm)].map((match) => match[1]!);
/** The ids of the findings a fix prompt says must be answered. */
const answerIds = (prompt: string): string[] => [...prompt.match(/You must answer each of these findings: (.*)\./)![1]!.matchAll(/`([^`]+)`/g)].map((match) => match[1]!);
/** The answers an engineer ends a fix session with: every finding fixed, but for those in `declined`, by id, with the reason. */
const answers = (ids: string[], declined: Record<string, string> = {}): string =>
  JSON.stringify({ answers: ids.map((id) => (id in declined ? { id, answer: 'declined', reason: declined[id] } : { id, answer: 'fixed' })) });
/** The earlier findings of the review under way, for a verdict that is asked for a second time. */
let shown: string[];

/** Which step a session is, told from how its prompt opens. */
function step(request: SessionRequest): 'plan' | 'implement' | 'review' | 'retry' | 'fix' | 'repair' | 'recover' | 'ci' | 'conflict' | 'change-request' | 'question' | 'top-up' | 'migrate' | 'proof' {
  if (request.prompt.startsWith('Your work on job')) return 'recover';
  if (request.prompt.includes('its tests do not prove the change')) return 'proof';
  if (request.prompt.includes("repository's migration check")) return 'migrate';
  if (request.prompt.includes('has passed its build and its review')) return 'top-up';
  if (request.prompt.includes('and\nrequested changes')) return 'change-request';
  if (request.prompt.includes('and\nasked something')) return 'question';
  if (request.prompt.includes('no longer merges into')) return 'conflict';
  if (request.prompt.includes('is about to be pushed for the first time')) return 'conflict';
  if (request.prompt.startsWith('The pull request for job')) return 'ci';
  if (request.prompt.startsWith('Plan the implementation')) return 'plan';
  if (request.prompt.startsWith('Implement the plan')) return 'implement';
  if (request.prompt.startsWith('Review the changes')) return 'review';
  if (request.prompt.startsWith('Your last answer could not be read')) return 'retry';
  if (request.prompt.startsWith('The reviewers found')) return 'fix';
  return 'repair';
}

/** Write files in the worktree and commit them, as an engineer is told to. */
function commitFiles(cwd: string, message: string, ...files: string[]): void {
  for (const file of files) writeFileSync(join(cwd, file), 'export {};\n');
  git(cwd, 'add', '--all');
  git(cwd, 'commit', '--quiet', '-m', message);
}

/** Settle the conflict in the feature file by keeping both sides, and mark it resolved, as an engineer is told to. */
function resolve(cwd: string): void {
  writeFileSync(join(cwd, 'feature.ts'), 'export {};\nexport const fromBase = 1;\n');
  git(cwd, 'add', '--all');
}

/** An agent that does each step as asked: plans, writes the feature, repairs what failed, reviews as scripted. */
function wellBehaved(request: SessionRequest): SessionResult {
  switch (step(request)) {
    case 'plan':
      writeFileSync(join(request.cwd, '.agent', 'plan.md'), PLAN);
      return OK;
    case 'implement':
    case 'recover':
      commitFiles(request.cwd, 'Add the feature', 'feature.ts');
      return OK;
    case 'repair':
      commitFiles(request.cwd, 'Repair the gate', 'feature.ts', 'tests-fixed');
      return OK;
    case 'fix':
      commitFiles(request.cwd, 'Fix the findings', `fixed-${sessions.length}.ts`);
      return { ...OK, resultText: answers(answerIds(request.prompt)) };
    case 'ci':
      commitFiles(request.cwd, 'Fix the build check', `ci-fixed-${sessions.length}.ts`);
      return OK;
    case 'top-up':
      commitFiles(request.cwd, 'Test the feature', 'covered');
      return OK;
    case 'conflict':
      resolve(request.cwd);
      // Before the first push the update is a rebase, which is gone on with rather than committed.
      if (request.prompt.includes('started a rebase')) git(request.cwd, '-c', 'core.editor=true', 'rebase', '--continue');
      else git(request.cwd, 'commit', '--quiet', '--no-edit');
      return OK;
    default: {
      if (step(request) === 'review') shown = earlierIds(request.prompt);
      const next = verdicts.shift() ?? CLEAN;
      return { ...OK, resultText: typeof next === 'string' ? next : next(shown) };
    }
  }
}

/** A stand-in for GitHub: it records what it is asked to do, and pushes to `remote` for the tests that need the branch there. */
let pushed: string[];
/** The lease each push was given, in order: none for a plain push. */
let leases: (PushLease | undefined)[];
let pushForReal: boolean;
let opened: NewPullRequest[];
let closed: string[];
let closeFails: boolean;
let dryRun: boolean;
/** What the code host says about the job's pull request, once a test needs it. */
let onHost: PullRequestStatus | undefined;
const unused = async (): Promise<never> => {
  throw new Error('not used');
};
const forge: ForgeAdapter = {
  id: 'github',
  remoteUrl: () => remote,
  async push(worktree, repo, branch, lease) {
    pushed.push(`${repo} ${branch}`);
    leases.push(lease);
    const force = lease === undefined ? [] : [`--force-with-lease=refs/heads/${branch}:${lease.expected ?? ''}`];
    if (pushForReal) git(worktree, 'push', '--quiet', ...force, remote, `HEAD:refs/heads/${branch}`);
  },
  async openPullRequest(pr) {
    opened.push(pr);
    pullRequestText = { title: pr.title, body: pr.body };
    return { repo: pr.repo, number: 7, url: `https://github.com/${pr.repo}/pull/7` };
  },
  async editPullRequest(_pr, edit) {
    edits.push(edit);
    pullRequestText = { title: edit.title ?? pullRequestText.title, body: edit.body ?? pullRequestText.body };
  },
  status: async () => {
    if (!onHost) throw new Error('not used');
    return onHost;
  },
  async closePullRequest(pr, comment) {
    if (closeFails) throw new ForgeError('gh pr close 7 failed: HTTP 502');
    closed.push(`${pr.number} ${comment}`);
  },
  approvePullRequest: async () => {
    throw new ForgeError('the coder cannot approve its own pull request');
  },
  failedCheckLog: async (_repo, check) => (check.link ? (checkLog ?? `log of ${check.name}\nerror TS2304: Cannot find name 'x'.\n`) : null),
  requiredChecks: async () => ['build'],
  identity: unused,
  repository: unused,
  fileOnBranch: unused,
  hasLabel: unused,
  admitted: unused,
  mergeWay: async () => way,
  changedFiles: async () => changed,
  async comment(pr, body) {
    comments.push(`${pr.number} ${body}`);
  },
  async enableAutoMerge(pr, method) {
    // Refused because something else merged into the base branch at that moment.
    if (baseMoves > 0) {
      baseMoves -= 1;
      throw new ForgeError(`gh pr merge ${pr.number} failed: GraphQL: Base branch was modified. Review and try the merge again. (mergePullRequest)`);
    }
    // Refused because the pull request merged a moment before.
    if (handOverFails) {
      onHost = { ...onHost!, state: 'MERGED' };
      throw new ForgeError(`gh pr merge ${pr.number} failed: Pull request is closed`);
    }
    handedOver.push(`${pr.number} auto ${method}`);
  },
  async enqueue(pr) {
    handedOver.push(`${pr.number} queue`);
  },
  inMergeQueue: async () => inQueue,
  reviews: async () => onReviews,
  async replyToReviewComment(pr, commentId, body) {
    if (replyFails.includes(commentId)) throw new ForgeError(`gh api replies ${commentId} failed: HTTP 422`);
    replies.push(`${pr.number} ${commentId} ${body}`);
  },
  branchUrl: (repo, branch) => `https://github.com/${repo}/tree/${branch}`,
  writtenSince: async (_pr, since) => onPullRequest.filter((one) => Date.parse(one.at) > since.getTime()),
  pullRequestText: async () => pullRequestText,
  // Only once a test gives the code host CI runs; until then the checks after a merge skip.
  // Read as absent while the getter answers undefined, as a forge without CI reads would be.
  get ci(): CiReads {
    return (onCi ? fakeCi(onCi) : undefined) as CiReads;
  },
};

/** The code host's CI runs, for the checks after a merge, once a test gives some. */
let onCi: CiState | undefined;
/** What a red check of the pull request printed, when a test sets it; otherwise a type error that names no test. */
let checkLog: string | undefined;

/** What people wrote on the pull request and the issue, and their texts, for what happens after a park. */
let onPullRequest: Written[];
let onIssue: Written[];
let pullRequestText: { title: string; body: string };
/** Every edit of the pull request's title or description, in order. */
let edits: { title?: string; body?: string }[];
let issueText: { title: string; body: string };
/** The issues the checks after a merge filed, which of them are closed, and what was written on them. */
let filed: { repo: string; number: number; title: string; body: string; assignee: string }[];
let closedIssues: number[];
let issueComments: string[];
const tracker: TrackerAdapter = {
  id: 'github',
  assignedIssues: unused,
  issueState: async (_repo, issue) => (closedIssues.includes(issue) ? 'closed' : 'open'),
  async comment(_repo, issue, body) {
    issueComments.push(`${issue} ${body}`);
  },
  async createIssue(repo, issue) {
    const number = 40 + filed.length;
    filed.push({ repo, number, ...issue });
    return { number, url: `https://github.com/${repo}/issues/${number}` };
  },
  unassign: unused,
  close: unused,
  labels: unused,
  editLabels: unused,
  createLabel: unused,
  writtenSince: async (_repo, _issue, since) => onIssue.filter((one) => Date.parse(one.at) > since.getTime()),
  issueText: async () => issueText,
  subIssues: unused,
  blockedBy: unused,
  assign: unused,
  attachments: unused,
  download: unused,
};

/** The reviews on the pull request, and the answers posted in threads. */
let onReviews: Review[];
let replies: string[];
let replyFails: number[];

/** How the base branch takes a merge, what the pull request changes, and what was done to merge it. */
let way: MergeWay;
let changed: string[];
let comments: string[];
let handedOver: string[];
let handOverFails: boolean;
let baseMoves: number;
let inQueue: boolean;

/** The same code host as the reviewer account sees it: only it approves. */
let approved: string[];
const reviewerForge: ForgeAdapter = {
  ...forge,
  async approvePullRequest(pr, commit, body) {
    approved.push(`${pr.number} ${commit} ${body}`);
  },
};

/** A stand-in for the coding agent: no model, it does what the test tells it to in the worktree. */
const harness: { -readonly [K in keyof HarnessAdapter]: HarnessAdapter[K] } = {
  id: 'claude-code',
  check: async () => harnessLines,
  // A person's login is a folder under the people folder holding a file named `login`, whose text
  // the stand-in hands to the session as LOGIN.
  login: {
    kind: 'token',
    how: '',
    renewAfterDays: 335,
    present: (folder) => existsSync(join(folder, 'login')),
    env: (folder) => ({ LOGIN: readFileSync(join(folder, 'login'), 'utf8') }),
    save: () => {},
  },
  capabilities: () => ({ resume: true, sessionId: true, systemPrompt: true, reportsCostUsd: true, reportsTokens: true }),
  async run(request, signal) {
    // The park triage is the only session given the web. It is kept apart, so the job's own work is
    // what `sessions` holds, and it answers as scripted.
    if (request.web === true) {
      triages.push(request);
      const scripted = triageAnswers.shift() ?? EXPLAINED;
      const next = typeof scripted === 'function' ? await scripted(request) : scripted;
      return { ...(typeof next === 'string' ? { ...OK, resultText: next } : next), sessionId: (request.resumeSessionId ?? request.sessionId)! };
    }
    sessions.push(request);
    const result = await agent(request, signal);
    const account = join(request.cwd, '.agent', 'pull-request.md');
    if (writesAccount && step(request) !== 'review' && existsSync(dirname(account)) && !existsSync(account)) writeFileSync(account, ACCOUNT);
    // As the real tool does, a run answers under the session id it was given, new or resumed.
    return { ...result, sessionId: (request.resumeSessionId ?? request.sessionId)! };
  },
  reconstruct: (transcriptPath) => onDisk[transcriptPath] ?? null,
  view: () => ({ steps: [], context: null }),
  interactive: unused,
};

function setRepoConfig(text: string): void {
  writeFileSync(join(remote, '.agentsatwork.yml'), text);
  git(remote, 'add', '--all');
  git(remote, 'commit', '--quiet', '-m', 'repo config');
}

beforeEach(async () => {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'agentsatwork-handlers-')));
  root = join(temp, 'runtime');
  remote = join(temp, 'remote');
  home = join(temp, 'home');
  mkdirSync(home);
  writeFileSync(join(home, '.gitconfig'), '[user]\n\tname = Operator\n\temail = operator@example.com\n');
  sessionEnv = { PATH: '/usr/bin:/bin' };
  // Dana opened every job's issue, and has a login to the stand-in tool.
  mkdirSync(join(root, 'people', 'dana@acme.example', 'claude-code'), { recursive: true });
  writeFileSync(join(root, 'people', 'dana@acme.example', 'claude-code', 'login'), 'dana');
  mkdirSync(remote);
  git(remote, 'init', '--quiet', '-b', 'main');
  setRepoConfig(repoConfig());

  sessions = [];
  triages = [];
  triageAnswers = [];
  harnessLines = [pass('Harness', 'claude-code: logged in')];
  onDisk = {};
  verdicts = [];
  shown = [];
  pushed = [];
  leases = [];
  pushForReal = false;
  opened = [];
  closed = [];
  approved = [];
  way = { kind: 'auto', method: 'squash' };
  changed = ['feature.ts'];
  comments = [];
  handedOver = [];
  handOverFails = false;
  baseMoves = 0;
  inQueue = false;
  onReviews = [];
  onPullRequest = [];
  onIssue = [];
  pullRequestText = { title: 'Add the feature file', body: 'As asked.' };
  edits = [];
  issueText = { title: 'Add the feature file', body: 'Please.' };
  replies = [];
  replyFails = [];
  closeFails = false;
  dryRun = true;
  onHost = undefined;
  onCi = undefined;
  checkLog = undefined;
  filed = [];
  closedIssues = [];
  issueComments = [];
  agent = wellBehaved;
  writesAccount = true;
  posted = [];
  notifyFails = false;
  containersMade = [];
  inContainer = [];
  await start(TEAMPACK);
});

/** A fresh database and effect worker, running under `teampack`. */
async function start(teampack: Teampack): Promise<void> {
  scenario = await Scenario.start({
    policy: teampack.policy,
    executorFor: (store) =>
      (worker = createEffectExecutor({
        store,
        runtimeRoot: root,
        teampacks: fixedTeampack(teampack),
        worktrees: new Worktrees({ runtimeRoot: root, remoteUrl: () => remote }),
        harnesses: { 'claude-code': harness },
        stacks: { node: nodeStack },
        executor: hostExecutor,
        commandEnv: { PATH: '/usr/bin:/bin' },
        // Read when an effect runs, as `dryRun` is.
        get sessionEnv() {
          return sessionEnv;
        },
        peopleDir: join(root, 'people'),
        secretPaths: [],
        forge,
        reviewerForge,
        tracker,
        pipelineLogins: ['coder-bot', 'reviewer-bot'],
        // Read when an effect runs, so a test can switch it before running the job.
        get dryRun() {
          return dryRun;
        },
        logger: silentLogger,
        containers: (how) => {
          containersMade.push(how);
          return {
            id: 'container',
            run: (request, signal) => {
              inContainer.push('shell' in request.command ? request.command.shell : request.command.argv.join(' '));
              return hostExecutor.run(request, signal);
            },
            endLeftover: hostExecutor.endLeftover,
          };
        },
        notify: {
          send: async (event) => {
            if (notifyFails) throw new NotifyError('the webhook answered 500 Internal Server Error');
            posted.push(event);
          },
          dashboardUrl: 'http://127.0.0.1:5199/dashboard',
        },
        dashboardUrl: 'http://127.0.0.1:5199/dashboard',
      })),
  });
}

/** What the notifier was given to post, and whether its webhook refuses. */
let posted: NotifyEvent[];
let notifyFails: boolean;
/** The containers asked for, and the command lines run in one. */
let containersMade: { image: string; mounts: readonly string[]; home: string }[];
let inContainer: string[];

afterEach(() => scenario.close());

const NEW_JOB = { specHash: null, repo: 'acme/api', flow: 'brownfield', autoMerge: true, approvalRequired: false, person: 'dana@acme.example' } as const;

/** The first job of a test, as the counted ids name it, and the branch it gets from its title. */
const NAME = 'job00001';
const BRANCH = 'agentsatwork/job00001-add-the-feature-file';

/** Let the handlers carry the job as far as they can, each reporting the next event. */
async function carry(job: Job): Promise<Job> {
  while ((await scenario.store.pendingEffects()).length > 0) await scenario.settle();
  return scenario.store.get(job.id);
}

/** Make a job with its spec filed under its name, as intake does, and nothing run yet. */
async function create(spec = SPEC, issueNumber?: number): Promise<Job> {
  const job = await scenario.store.create(issueNumber === undefined ? NEW_JOB : { ...NEW_JOB, issueNumber });
  mkdirSync(join(root, 'jobs', job.name), { recursive: true });
  writeFileSync(join(root, 'jobs', job.name, 'spec.md'), spec);
  return job;
}

/** Make the job and let the handlers carry it as far as they can. */
async function run(spec = SPEC): Promise<Job> {
  return carry(await create(spec));
}

const executed = async (job: Job) =>
  (await scenario.store.ledger(job.id)).filter((entry) => entry.kind === 'EffectExecuted').map((entry) => entry.detail);

describe('the effect handlers', () => {
  it('carry a job from a prepared worktree through implementing, the gate, and a clean review, up to the pull request', async () => {
    const job = await run();

    expect(await scenario.path(job.id)).toEqual([
      'Received', 'PreparingWorktree', 'Implementing', 'BuildGate', 'Migrating', 'Reviewing', 'ProvingTests', 'OpeningPullRequest', 'AwaitingCi',
    ]);
    expect(job).toMatchObject({ state: 'AwaitingCi', published: true, branch: BRANCH, worktreePath: join(root, 'worktrees', NAME) });
    expect(existsSync(join(root, 'worktrees', NAME, 'feature.ts'))).toBe(true);
    expect(sessions.map(step)).toEqual(['plan', 'implement', 'review']);
  });

  it('run the agent in the worktree with the spec text, and record each session in the ledger', async () => {
    const job = await run();

    expect(new Set(sessions.map((s) => s.cwd))).toEqual(new Set([job.worktreePath]));
    expect(sessions[0]!.prompt).toContain('Add the feature file.');
    expect(sessions[0]!.prompt).not.toContain('auto_merge');
    expect(sessions[0]!.transcriptPath.startsWith(join(root, 'jobs', NAME, 'logs', 'plan-'))).toBe(true);

    const session = (await executed(job)).find((detail) => detail.kind === 'session')!;
    const sessionId = sessions[0]!.sessionId;
    expect(session.sessions).toMatchObject([
      { label: 'plan', sessionId, turns: 5, costUsd: 0.1 },
      { label: 'implement', sessionId, turns: 5, costUsd: 0.1 },
    ]);
  });

  it('book every run of a session, and count a resumed session once', async () => {
    const job = await run();

    const booked = await scenario.store.sessions(job.id);
    expect(booked).toMatchObject([
      { label: 'plan', role: 'engineer', harness: 'claude-code', isError: false, costUsd: 0.1, turns: 5, transcriptPath: sessions[0]!.transcriptPath },
      { label: 'implement', role: 'engineer', isError: false, costUsd: 0.1, turns: 5 },
      { label: 'review-reviewer', role: 'reviewer', isError: false, costUsd: 0.1, turns: 5 },
    ]);
    expect(booked.every((run) => run.endedAt !== null)).toBe(true);
    // The implement run resumed the plan's session and reports that session's whole cost again.
    expect(booked[1]!.sessionId).toBe(booked[0]!.sessionId);
    const spend = (await scenario.store.spendByJob()).get(job.id)!;
    expect(spend.costUsd).toBeCloseTo(0.2);
    expect(spend.turns).toBe(15);
  });

  it('park a job that has used up its budget before the next session, and give it a fresh budget on resume', async () => {
    await scenario.close();
    await start({ ...TEAMPACK, budget: { ...TEAMPACK.budget, job_cost_usd: 0.15 } });
    verdicts = [finding('High'), CLEAN];
    const parked = await run();

    // The engineer's session and the review came to 0.2 dollars, so the fix session does not start.
    const reason = 'budget used up: cost, $0.20 of $0.15';
    expect(parked).toMatchObject({ state: 'NeedsHuman', reason });
    // The job's page reads the reason and the budget from the park's own ledger entry.
    const park = (await scenario.store.ledger(parked.id)).find((entry) => entry.eventType === 'BudgetExceeded')!;
    expect(park.detail).toMatchObject({ reason, event: { cap: 'job_cost_usd', budget: { ...TEAMPACK.budget, job_cost_usd: 0.15 } } });
    expect(sessions.map(step)).toEqual(['plan', 'implement', 'review']);
    const skipped = (await executed(parked)).find((detail) => detail.skipped !== undefined)!;
    expect(skipped).toMatchObject({ kind: 'session', skipped: reason, spent: { turns: 15 }, budget: { job_cost_usd: 0.15 } });

    scenario.advance(1000);
    await scenario.store.apply(parked.id, { type: 'ResumeRequested', by: 'test' });
    const resumed = await carry(parked);
    expect(resumed.state).toBe('AwaitingCi');
    expect(sessions.map(step)).toEqual(['plan', 'implement', 'review', 'fix', 'review']);
    // The whole job is still on the books, whatever the budget counts from, the park's triage
    // included: it ran though the budget was spent, and it is booked to the job (decided 2026-11-21).
    expect(triages).toHaveLength(1);
    expect((await scenario.store.spendByJob()).get(parked.id)!.costUsd).toBeCloseTo(0.5);
  });

  it('park a job whose hours are used up, and one that is out of turns', async () => {
    const late = await create();
    scenario.advance(TEAMPACK.budget.job_hours * 3_600_000);
    expect(await carry(late)).toMatchObject({ state: 'NeedsHuman', reason: expect.stringMatching(/^budget used up: time, /) });
    expect(sessions).toEqual([]);

    await scenario.store.apply(late.id, { type: 'CancelRequested', by: 'test' });
    await scenario.close();
    await start({ ...TEAMPACK, budget: { ...TEAMPACK.budget, job_turns: 10 } });
    expect(await run()).toMatchObject({ state: 'NeedsHuman', reason: 'budget used up: turns, 10 of 10 turns' });
    expect(sessions.map(step)).toEqual(['plan', 'implement']);
  });

  it('book a run from its transcript when the runtime did not see what it came to', async () => {
    // The session is killed before it says anything, as a crash leaves it. Its transcript holds the cost.
    agent = () => ({ sessionId: '', isError: true, errorKind: 'other', resultText: 'killed', turns: 0 });
    const parked = await run();
    expect(await scenario.store.sessions(parked.id)).toMatchObject([{ label: 'plan', costUsd: null, turns: 0 }, { label: 'triage' }]);

    onDisk[sessions[0]!.transcriptPath] = { ...OK, sessionId: sessions[0]!.sessionId!, costUsd: 0.7, turns: 9 };
    agent = wellBehaved;
    await scenario.store.apply(parked.id, { type: 'ResumeRequested', by: 'test' });
    await carry(parked);

    expect((await scenario.store.sessions(parked.id))[0]).toMatchObject({ label: 'plan', isError: true, costUsd: 0.7, turns: 9 });
  });

  it('keep the session id a tool assigns itself the moment the tool names it', async () => {
    // As Codex does: the id the runtime chose is ignored, and the first event names the tool's own.
    // What the store holds is read while the run is still going, as a crash would leave it.
    let held: string | undefined;
    agent = async (request) => {
      request.onSessionId?.('tool-thread-1');
      await new Promise((resolve) => setTimeout(resolve, 10));
      const [job] = await scenario.store.list();
      held = (await scenario.store.sessions(job!.id))[0]?.sessionId;
      return { sessionId: '', isError: true, errorKind: 'other', resultText: 'killed', turns: 0 };
    };
    await run();
    expect(sessions[0]!.sessionId).not.toBe('tool-thread-1');
    expect(held).toBe('tool-thread-1');
  });

  it('send findings back to the engineer, build again, and review again until clean', async () => {
    verdicts = [finding('High'), CLEAN];
    const job = await run();

    expect(await scenario.path(job.id)).toEqual([
      'Received', 'PreparingWorktree', 'Implementing', 'BuildGate', 'Migrating', 'Reviewing',
      'Fixing', 'BuildGate', 'Migrating', 'Reviewing', 'ProvingTests', 'OpeningPullRequest', 'AwaitingCi',
    ]);
    expect(job.counters.review_rounds).toBe(1);
    expect(sessions.map(step)).toEqual(['plan', 'implement', 'review', 'fix', 'review']);

    // The reviewer runs read-only, and the engineer is pointed at the findings the pipeline wrote down.
    expect(sessions[2]!.role.readOnly).toBe(true);
    expect(sessions[3]!.role.readOnly).toBe(false);
    expect(sessions[3]!.prompt).toContain('The findings are in `.agent/findings`');
    const round = (await executed(job)).find((detail) => detail.kind === 'review')!;
    expect(round).toMatchObject({ round: 1, fixable: 1, findings: { reviewer: [{ id: 'reviewer-1-1', file: 'feature.ts', severity: 'High' }] } });
  });

  it("have the reviewer tick off the plan's Requirements, send a missing one back through its finding, and keep each round's word on them", async () => {
    const missing: Scripted = () =>
      JSON.stringify({
        earlier: [],
        findings: [{ ...WRONG('Medium'), title: 'The feature file is empty', requirement: '1' }],
        requirements: [
          { id: '1', status: 'missing', note: 'feature.ts exports nothing.' },
          { id: 'S1', text: 'The spec asks for a feature file.', status: 'done', note: 'feature.ts' },
        ],
      });
    verdicts = [missing, CLEAN];
    const job = await run();

    expect(job.state).toBe('AwaitingCi');
    expect(sessions.map(step)).toEqual(['plan', 'implement', 'review', 'fix', 'review']);
    expect(sessions[2]!.prompt).toContain('The engineer\'s plan lists what the spec asks for, numbered:\n\n1. Add the feature.\n');
    const [first, second] = (await executed(job)).filter((detail) => detail.kind === 'review');
    expect(first).toMatchObject({
      round: 1,
      fixable: 1,
      plan: [{ id: '1', text: 'Add the feature.' }],
      requirements: {
        reviewer: [
          { id: '1', status: 'missing', note: 'feature.ts exports nothing.', text: null },
          { id: 'S1', status: 'done', note: 'feature.ts', text: 'The spec asks for a feature file.' },
        ],
      },
      findings: { reviewer: [{ id: 'reviewer-1-1', title: 'The feature file is empty', requirement: '1' }] },
    });
    expect(second).toMatchObject({ round: 2, requirements: { reviewer: [{ id: '1', status: 'done' }] } });
  });

  it("park the job at review, never guessing a list, when the plan's Requirements can no longer be read", async () => {
    agent = (request) => {
      if (step(request) === 'implement') writeFileSync(join(request.cwd, '.agent', 'plan.md'), '# Plan\n\nAll of it.\n');
      return wellBehaved(request);
    };
    const job = await run();

    expect(job.state).toBe('NeedsHuman');
    expect(job.reason).toBe("the plan's Requirements, which the review checks, cannot be read: .agent/plan.md: it has no heading named Requirements");
    expect(sessions.map(step)).toEqual(['plan', 'implement']);
  });

  it('ask the session once for the engineer\'s account when it left none, and put the account in the description', async () => {
    writesAccount = false;
    agent = (request) => {
      if (!request.prompt.startsWith('Your account of the work')) return wellBehaved(request);
      writeFileSync(join(request.cwd, '.agent', 'pull-request.md'), '## Summary\n\nAdded `feature.ts`.\n\n## Test plan\n\nThe gate ran the suite.\n');
      return OK;
    };
    const job = await run();

    expect(job.state).toBe('AwaitingCi');
    const implement = sessions[1]!;
    const asked = sessions[2]!;
    expect(asked.prompt).toContain('cannot be read: there is no file at .agent/pull-request.md');
    expect(asked.resumeSessionId).toBe(implement.resumeSessionId ?? implement.sessionId);
    const opened = (await executed(job)).find((detail) => detail.wouldOpen !== undefined)!;
    expect((opened.wouldOpen as NewPullRequest).body).toContain("## The engineer's summary\n\nAdded `feature.ts`.\n\n## The engineer's test plan\n\nThe gate ran the suite.");
  });

  it("park the job before the build when the engineer's account still cannot be read after it was asked once", async () => {
    writesAccount = false;
    const job = await run();

    expect(job.state).toBe('NeedsHuman');
    expect(job.reason).toBe("the engineer's account for the pull request could not be read, twice: there is no file at .agent/pull-request.md");
    expect(sessions).toHaveLength(3);
  });

  it('give each finding its id, have the engineer answer it, and show the next review the answer', async () => {
    verdicts = [verdict([WRONG('High'), WRONG('Low')]), CLEAN];
    const job = await run();

    expect(job.state).toBe('AwaitingCi');
    // The first review has nothing from before. The engineer is told which findings to answer.
    expect(sessions[2]!.prompt).toContain('None. You have no open finding on this branch from an earlier round.');
    expect(sessions[3]!.prompt).toContain('You must answer each of these findings: `reviewer-1-1`, `reviewer-1-2`.');
    const kept = JSON.parse(readFileSync(join(root, 'worktrees', NAME, '.agent', 'findings', 'reviewer.json'), 'utf8')) as { findings: unknown[] };
    expect(kept.findings).toEqual([]);

    // The second review is shown both findings with what the engineer answered, and resolves them.
    expect(sessions[4]!.prompt).toContain('- `reviewer-1-1` (High) `feature.ts:1`: Wrong\n  You wrote: Make it right.\n  The engineer answered: fixed.');
    expect(sessions[4]!.prompt).toContain('- `reviewer-1-2` (Low)');
    expect(await scenario.store.findings(job.id)).toMatchObject([
      { id: 'reviewer-1-1', role: 'reviewer', round: 1, status: 'resolved', answer: 'fixed', declines: 0 },
      { id: 'reviewer-1-2', status: 'resolved', answer: 'fixed' },
    ]);
    const fix = (await executed(job)).find((detail) => detail.answers !== undefined)!;
    expect(fix.answers).toEqual([{ id: 'reviewer-1-1', answer: 'fixed' }, { id: 'reviewer-1-2', answer: 'fixed' }]);
  });

  it('tell the reviewer why the engineer declined a finding, and go on when the reviewer accepts the reason', async () => {
    verdicts = [finding('High'), CLEAN];
    // The engineer changes nothing and commits nothing: it declines the one finding.
    agent = (request) =>
      step(request) === 'fix' ? { ...OK, resultText: answers(answerIds(request.prompt), { 'reviewer-1-1': 'The number does not exist yet.' }) } : wellBehaved(request);
    const job = await run();

    expect(job.state).toBe('AwaitingCi');
    expect(sessions.map(step)).toEqual(['plan', 'implement', 'review', 'fix', 'review']);
    expect(sessions[4]!.prompt).toContain('The engineer answered: declined. Its reason: The number does not exist yet.');
    expect(await scenario.store.findings(job.id)).toMatchObject([{ id: 'reviewer-1-1', status: 'resolved', answer: 'declined', declines: 1 }]);

    const body = ((await executed(job)).find((detail) => detail.kind === 'open-pull-request')!.wouldOpen as NewPullRequest).body;
    expect(body).toContain(
      'Declined by the engineer, for a reason the reviewer accepted:\n\n- **High** `feature.ts:1`: Wrong (reviewer-1-1). The engineer: The number does not exist yet.',
    );
  });

  it('give the engineer one more round when the reviewer keeps a declined finding open, and let it fix the finding then', async () => {
    verdicts = [finding('High'), verdict([], { 'reviewer-1-1': 'The number is in the branch name.' }), CLEAN];
    let fixes = 0;
    agent = (request) => {
      if (step(request) !== 'fix' || ++fixes > 1) return wellBehaved(request);
      return { ...OK, resultText: answers(answerIds(request.prompt), { 'reviewer-1-1': 'The number does not exist yet.' }) };
    };
    const job = await run();

    expect(job.state).toBe('AwaitingCi');
    expect(sessions.map(step)).toEqual(['plan', 'implement', 'review', 'fix', 'review', 'fix', 'review']);
    // The finding keeps its id, and the second fix session is handed both sides of the disagreement.
    expect(sessions[5]!.prompt).toContain('You must answer each of these findings: `reviewer-1-1`.');
    expect(await scenario.store.findings(job.id)).toMatchObject([
      { id: 'reviewer-1-1', status: 'resolved', answer: 'fixed', declines: 1, reply: 'The number is in the branch name.' },
    ]);
    // What the third review was shown: its own reply, then the engineer's new answer.
    expect(sessions[6]!.prompt).toContain('You kept it open in the last round, saying: The number is in the branch name.\n  The engineer answered: fixed.');
  });

  it('park the job when the engineer declines the same finding a second time, with both sides in the reason', async () => {
    verdicts = [finding('High'), verdict([], { 'reviewer-1-1': 'The number is in the branch name.' })];
    agent = (request) => {
      if (step(request) !== 'fix') return wellBehaved(request);
      // What the engineer is handed the second time: its own reason, and the reviewer's reply.
      const file = JSON.parse(readFileSync(join(request.cwd, '.agent', 'findings', 'reviewer.json'), 'utf8')) as { findings: Record<string, unknown>[] };
      handed.push(file.findings[0]!);
      return { ...OK, resultText: answers(answerIds(request.prompt), { 'reviewer-1-1': 'The number does not exist yet.' }) };
    };
    const handed: Record<string, unknown>[] = [];
    const job = await run();

    expect(job).toMatchObject({
      state: 'NeedsHuman',
      reason:
        'the engineer declined finding reviewer-1-1 a second time, after the reviewer kept it open: Wrong. ' +
        'The engineer: The number does not exist yet. The reviewer: The number is in the branch name.',
    });
    expect(sessions.map(step)).toEqual(['plan', 'implement', 'review', 'fix', 'review', 'fix']);
    expect(job.counters.review_rounds).toBe(2);
    expect(handed[0]).toEqual({ id: 'reviewer-1-1', file: 'feature.ts', line: 1, severity: 'High', title: 'Wrong', detail: 'Make it right.' });
    expect(handed[1]).toMatchObject({ id: 'reviewer-1-1', your_last_answer: 'declined', your_reason: 'The number does not exist yet.', reviewer_reply: 'The number is in the branch name.' });
    expect(await scenario.store.findings(job.id)).toMatchObject([{ id: 'reviewer-1-1', status: 'open', answer: 'declined', declines: 2 }]);
  });

  /** An engineer whose first answer to the findings is prose, and whose second is `retried`. */
  const answersOnRetry =
    (retried: string) =>
    (request: SessionRequest): SessionResult => {
      if (step(request) === 'fix') return { ...OK, resultText: 'All fixed!' };
      if (request.prompt.startsWith('Your last answer could not be read as the answers')) return { ...OK, resultText: retried };
      return wellBehaved(request);
    };

  it('ask the engineer once more, in the same session, for answers that cannot be read', async () => {
    verdicts = [finding('High'), CLEAN];
    agent = answersOnRetry(answers(['reviewer-1-1']));
    const job = await run();

    expect(job.state).toBe('AwaitingCi');
    expect(sessions[4]!.resumeSessionId).toBe(sessions[3]!.sessionId);
    expect(sessions[4]!.prompt).toContain('could not be read as the answers: the answer holds no JSON object');
    expect((await scenario.store.sessions(job.id)).map((run) => run.label)).toEqual(['plan', 'implement', 'review-reviewer', 'fix_findings', 'fix_findings-retry', 'review-reviewer']);

  });

  it('park the job when the answers cannot be read the second time either', async () => {
    verdicts = [finding('High')];
    agent = answersOnRetry('{"answers": []}');
    expect(await run()).toMatchObject({ state: 'NeedsHuman', reason: 'the answers of the engineer could not be read, twice: "answers" says nothing of reviewer-1-1' });
  });

  it('number the findings of a later round by that round, also after a resume has reset the caps', async () => {
    await scenario.close();
    await start({ ...TEAMPACK, policy: { ...TEAMPACK.policy, caps: { ...TEAMPACK.policy.caps, review_rounds: 1 } } });
    verdicts = [finding('High'), finding('High'), finding('Low'), CLEAN];
    const parked = await run();
    expect(parked).toMatchObject({ state: 'NeedsHuman', reason: 'cap reached: review_rounds' });

    await scenario.store.apply(parked.id, { type: 'ResumeRequested', by: 'test' });
    const job = await carry(parked);
    expect(job.state).toBe('AwaitingCi');
    expect((await scenario.store.findings(job.id)).map((one) => one.id)).toEqual(['reviewer-1-1', 'reviewer-2-1', 'reviewer-3-1']);
  });

  it('send back every finding, a Low one too, when the teampack says fix_severity: Low', async () => {
    expect(TEAMPACK.fixSeverity).toBe('Low');
    verdicts = [finding('Low'), CLEAN];
    const job = await run();

    expect(job.state).toBe('AwaitingCi');
    expect(sessions.map(step)).toEqual(['plan', 'implement', 'review', 'fix', 'review']);
    expect(sessions[3]!.prompt).toContain('Fix every finding of these severities: Critical, High, Medium, Low.');
  });

  it('keep the latest findings in the worktree, and leave alone those below the fix_severity of the teampack', async () => {
    await scenario.close();
    await start({ ...TEAMPACK, fixSeverity: 'High' });
    verdicts = [finding('Medium')];
    const job = await run();

    expect(job.state).toBe('AwaitingCi');
    expect(sessions.map(step)).toEqual(['plan', 'implement', 'review']);
    const kept = JSON.parse(readFileSync(join(root, 'worktrees', NAME, '.agent', 'findings', 'reviewer.json'), 'utf8')) as { findings: unknown[] };
    expect(kept.findings).toMatchObject([{ severity: 'Medium', title: 'Wrong' }]);
  });

  it('ask once more, in the same session, for a verdict that cannot be read', async () => {
    verdicts = ['Looks good to me!', `Here it is:\n\`\`\`json\n${CLEAN_TEXT}\n\`\`\``];
    const job = await run();

    expect(job.state).toBe('AwaitingCi');
    expect(sessions.map(step)).toEqual(['plan', 'implement', 'review', 'retry']);
    expect(sessions[3]!.resumeSessionId).toBe(sessions[2]!.sessionId);
    expect(sessions[3]!.prompt).toContain('could not be read as the verdict: the answer holds no JSON object');
  });

  it('park the job when the verdict cannot be read the second time either', async () => {
    verdicts = ['Looks good to me!', '{"earlier": [], "requirements": [{"id": "1", "status": "done"}], "findings": [{"file": "a.ts", "line": 1, "severity": "Blocker", "title": "x", "detail": "y"}]}'];
    const job = await run();
    expect(job).toMatchObject({
      state: 'NeedsHuman',
      reason: 'the verdict of reviewer could not be read, twice: findings[0].severity must be one of: Critical, High, Medium, Low',
    });
  });

  it("keep the repo config the job started under, and take the repository's word on approval", async () => {
    setRepoConfig(repoConfig({ approval: 'required' }));
    const job = await run();
    expect(job.approvalRequired).toBe(true);
    expect(readFileSync(join(root, 'jobs', NAME, 'repo-config.yml'), 'utf8')).toContain('approval: required');
  });

  it('send a failed build to a repair session with what the build printed, then build again', async () => {
    // This agent implements nothing, so the build line finds no feature file until the repair.
    agent = (request) => (step(request) === 'implement' ? OK : wellBehaved(request));
    const job = await run();

    expect(job.state).toBe('AwaitingCi');
    expect(job.counters.build_repairs).toBe(1);
    expect(sessions.map(step)).toEqual(['plan', 'implement', 'repair', 'review']);
    expect(sessions[2]!.prompt).toContain(`The build failed for job \`${NAME}\``);
    expect(sessions[2]!.prompt).toContain('`.agent/build-failure.log`');
    expect(readFileSync(join(root, 'worktrees', NAME, '.agent', 'build-failure.log'), 'utf8').startsWith('failed: build\n')).toBe(true);
    expect((await executed(job)).find((detail) => detail.kind === 'build')).toMatchObject({ passed: false, failed: 'build', ended: 'exited' });
  });

  it('run the tests after a passing build, and repair the same way when they fail', async () => {
    setRepoConfig(repoConfig({ commands: '{ build: "test -f feature.ts", test: "test -f tests-fixed || { echo 2 tests failed; exit 1; }", test_files: "true {files}", timeout_min: 1, whole_suite_in_session: true }' }));
    const job = await run();

    expect(job.state).toBe('AwaitingCi');
    expect(job.counters.build_repairs).toBe(1);
    expect(sessions[2]!.prompt).toContain(`The tests failed for job \`${NAME}\``);
    const gate = (await executed(job)).find((detail) => detail.kind === 'build')!;
    expect(gate).toMatchObject({ passed: false, failed: 'tests' });
    expect(gate.log).toContain('2 tests failed');
  });

  it("tell the engineer to run the whole suite once at the end, in the teampack's words, when the repository says so", async () => {
    await run();
    expect(sessions[1]!.prompt).toContain('run the build and the whole test suite once, before your');
  });

  it("tell the engineer to run only the tests for what it changed, in the teampack's words, when the repository says so", async () => {
    setRepoConfig(repoConfig({ commands: '{ build: "test -f feature.ts", test: "true", test_files: "true {files}", timeout_min: 1, whole_suite_in_session: false }' }));
    await run();
    expect(sessions[1]!.prompt).toContain('Do not run the whole test suite: the pipeline runs it after your');
  });

  it('do not run the tests on a build that failed, and park once the repairs run out', async () => {
    agent = (request) => (step(request) === 'plan' ? wellBehaved(request) : OK);
    setRepoConfig(repoConfig({ commands: '{ build: "test -f feature.ts", test: "touch tests-ran", test_files: "true {files}", timeout_min: 1, whole_suite_in_session: true }' }));
    const job = await run();

    expect(existsSync(join(root, 'worktrees', NAME, 'tests-ran'))).toBe(false);
    expect(job).toMatchObject({ state: 'NeedsHuman', reason: 'cap reached: build_repairs' });
    expect(sessions.filter((s) => step(s) === 'repair')).toHaveLength(TEAMPACK.policy.caps.build_repairs);
  });

  it('add a migration when the check asks for one, then build again before review', async () => {
    // The add line commits what it wrote. Nothing in the pipeline commits a migration yet (assumption 55).
    const add = 'touch migration.sql && git add migration.sql && git -c user.name=Test -c user.email=test@example.com commit --quiet -m migration';
    setRepoConfig(repoConfig({ migrations: `{ enabled: true, check: "test -f migration.sql", add: "${add}" }` }));
    const job = await run();
    expect(await scenario.path(job.id)).toEqual([
      'Received', 'PreparingWorktree', 'Implementing', 'BuildGate', 'Migrating', 'BuildGate', 'Migrating', 'Reviewing', 'ProvingTests', 'OpeningPullRequest', 'AwaitingCi',
    ]);
  });

  it('run the sessions and the commands of a repository that asks for containers in one, and nothing on the machine', async () => {
    setRepoConfig(repoConfig({ isolation: 'container', container_image: 'acme/node-agent:24' }));
    const job = await run();
    expect(job.state).toBe('AwaitingCi');
    expect(new Set(sessions.map((session) => session.executor.id))).toEqual(new Set(['container']));
    expect(inContainer).toContain('test -f feature.ts');
    const home = join(root, 'jobs', NAME, 'home');
    // The person's login folders too: a Codex or OpenCode session reads its login from there.
    expect(containersMade[0]).toEqual({ image: 'acme/node-agent:24', mounts: [join(root, 'worktrees', NAME), home, join(root, 'people', 'dana@acme.example')], home, runtimeRoot: root });
    expect(existsSync(home)).toBe(true);
  });

  it('hand a failed migration command to a migrate session, which adds and commits the migration', async () => {
    setRepoConfig(repoConfig({ migrations: '{ enabled: true, check: "test -f migration.sql", add: "echo the model does not load && exit 1" }' }));
    agent = (request) => {
      if (step(request) !== 'migrate') return wellBehaved(request);
      commitFiles(request.cwd, 'Add the migration', 'migration.sql');
      return OK;
    };
    const job = await run();
    expect(await scenario.path(job.id)).toEqual([
      'Received', 'PreparingWorktree', 'Implementing', 'BuildGate', 'Migrating', 'BuildGate', 'Migrating', 'Reviewing', 'ProvingTests', 'OpeningPullRequest', 'AwaitingCi',
    ]);
    const prompt = sessions.find((s) => step(s) === 'migrate')!.prompt;
    expect(prompt).toContain("The repository's migration command failed, so no migration was added.");
    expect(prompt).toContain('.agent/migration.log');
    expect(readFileSync(join(root, 'worktrees', NAME, '.agent', 'migration.log'), 'utf8')).toContain('the model does not load');
  });

  it('have a migrate session check and commit what the migration command wrote and left uncommitted', async () => {
    setRepoConfig(repoConfig({ migrations: '{ enabled: true, check: "git ls-files --error-unmatch migration.sql", add: "touch migration.sql" }' }));
    agent = (request) => {
      if (step(request) !== 'migrate') return wellBehaved(request);
      git(request.cwd, 'add', '--all');
      git(request.cwd, 'commit', '--quiet', '-m', 'Add the migration');
      return OK;
    };
    const job = await run();
    expect(job.state).toBe('AwaitingCi');
    expect(sessions.find((s) => step(s) === 'migrate')!.prompt).toContain('wrote files that nobody has read yet, and left them uncommitted: migration.sql. Check them and commit them.');
  });

  it('park when the migrate session fails', async () => {
    setRepoConfig(repoConfig({ migrations: '{ enabled: true, check: "false", add: "false" }' }));
    agent = (request) => (step(request) === 'migrate' ? { ...OK, isError: true, errorKind: 'other', resultText: 'no tool for this' } : wellBehaved(request));
    const job = await run();
    expect(job).toMatchObject({ state: 'NeedsHuman', reason: 'the migrate session failed (other): no tool for this' });
  });

  describe('in the coverage gate', () => {
    /** The example teampack with the gate on for brownfield, as the job here is. */
    const measuring = { ...TEAMPACK, policy: { ...TEAMPACK.policy, coverageGate: { greenfield: true, brownfield: true } } };
    /** A coverage command that reports the feature's one line, run once a file named `covered` exists. */
    const lcov = (hits: string) => `mkdir -p coverage && printf 'SF:feature.ts\\nDA:1,'${hits}'\\nend_of_record\\n' > coverage/lcov.info`;
    const measured = (command: string, report = 'coverage/lcov.info') =>
      setRepoConfig(repoConfig({ coverage: `{ enabled: true, command: ${JSON.stringify(command)}, report: ${report}, format: lcov }` }));
    const description = async (job: Job): Promise<string> =>
      ((await executed(job)).find((detail) => detail.kind === 'open-pull-request')!.wouldOpen as { body: string }).body;

    beforeEach(async () => {
      await start(measuring);
    });

    it('measure the lines the job changed and go on when enough of them are tested', async () => {
      measured(lcov('1'));
      const job = await run();

      expect(await scenario.path(job.id)).toEqual([
        'Received', 'PreparingWorktree', 'Implementing', 'BuildGate', 'Migrating', 'Reviewing', 'CoverageGate', 'ProvingTests', 'OpeningPullRequest', 'AwaitingCi',
      ]);
      expect((await executed(job)).find((detail) => detail.kind === 'coverage')).toMatchObject({ met: true, percent: 100, covered: 1, total: 1 });
      expect(await description(job)).toContain('## Coverage\n\nThe tests run 100 percent of the changed lines (1 of 1); the aim is 75 percent.');
      // The report is not left behind as an uncommitted change.
      expect(existsSync(join(root, 'worktrees', NAME, 'coverage', 'lcov.info'))).toBe(false);
    });

    it('have the test-engineer add tests for the lines no test ran, then build, review, and measure again', async () => {
      measured(`if test -f covered; then hits=1; else hits=0; fi; ${lcov('$hits')}`);
      const job = await run();

      expect(await scenario.path(job.id)).toEqual([
        // The gate stays where it is while the top-up runs.
        'Received', 'PreparingWorktree', 'Implementing', 'BuildGate', 'Migrating', 'Reviewing', 'CoverageGate', 'CoverageGate',
        'BuildGate', 'Migrating', 'Reviewing', 'CoverageGate', 'ProvingTests', 'OpeningPullRequest', 'AwaitingCi',
      ]);
      expect(job.counters.coverage_topups).toBe(1);
      const topUp = sessions.find((s) => step(s) === 'top-up')!;
      expect(topUp.prompt).toContain('its tests run only\n0 percent of the lines it changed, and the aim is 75 percent');
      expect(topUp.prompt).toContain('`.agent/coverage-gaps.json`');
      expect(JSON.parse(readFileSync(join(root, 'worktrees', NAME, '.agent', 'coverage-gaps.json'), 'utf8'))).toEqual({
        measured_percent: 0,
        target_percent: 75,
        files: [{ file: 'feature.ts', lines: [1] }],
      });
      expect(await description(job)).toContain('The tests run 100 percent of the changed lines (1 of 1) after 1 round of added tests; the aim is 75 percent.');
    });

    it('never stop a job for coverage: out of top-ups, the shortfall goes into the description', async () => {
      agent = (request) => (step(request) === 'top-up' ? (commitFiles(request.cwd, 'Try', `try-${sessions.length}.ts`), OK) : wellBehaved(request));
      measured(lcov('0'));
      const job = await run();

      expect(job.state).toBe('AwaitingCi');
      expect(sessions.filter((s) => step(s) === 'top-up')).toHaveLength(TEAMPACK.policy.caps.coverage_topups);
      expect(await description(job)).toContain(
        'The tests run 0 percent of the changed lines (0 of 1) after 3 rounds of added tests; the aim is 75 percent. This is short of the aim. ' +
          'Coverage never stops a job, so these changed lines are left without a test:\n\n- `feature.ts`: line 1',
      );
    });

    it('park the job when the coverage command fails on tests that just passed', async () => {
      measured('echo the coverage tool is not installed; exit 3');
      const job = await run();

      expect(job.state).toBe('NeedsHuman');
      expect(job.reason).toContain('the coverage command failed (it exited with an error) on a commit whose tests passed in the build gate');
      expect(readFileSync(join(root, 'worktrees', NAME, '.agent', 'coverage-failure.log'), 'utf8')).toContain('the coverage tool is not installed');
    });

    it('park the job when the command leaves no report where the repository says', async () => {
      measured(lcov('1'), 'coverage/other.info');
      expect(await run()).toMatchObject({ state: 'NeedsHuman', reason: 'the coverage command passed but left no report at coverage/other.info, where .agentsatwork.yml says it writes one' });
    });

    it('park the job when the report cannot be read as the format the repository names', async () => {
      measured('mkdir -p coverage && echo "<coverage/>" > coverage/lcov.info');
      expect(await run()).toMatchObject({
        state: 'NeedsHuman',
        reason: 'the coverage report at coverage/lcov.info cannot be read as lcov, as .agentsatwork.yml says it is: it names no file (no SF line), so it is not an LCOV report',
      });
    });

    it('pass without measuring when the repository says it cannot measure', async () => {
      const job = await run();

      expect(job.state).toBe('AwaitingCi');
      expect((await executed(job)).find((detail) => detail.kind === 'coverage')).toMatchObject({ measured: false });
      expect(await description(job)).not.toContain('## Coverage');
    });
  });

  it('park the job before any work when its agent tool could not start a session', async () => {
    harnessLines = [
      pass('Harness', 'claude-code: claude 2.1.289'),
      fail('Harness', 'claude-code: not logged in, as seen from the environment a session gets', 'Run "claude auth login".'),
    ];
    const job = await run();
    expect(job).toMatchObject({
      state: 'NeedsHuman',
      reason: 'preflight failed: claude-code: not logged in, as seen from the environment a session gets',
    });
    expect(sessions).toEqual([]);
    expect(existsSync(join(root, 'worktrees', NAME))).toBe(false);
  });

  it("run every session on the login of the job's person, on top of session_env", async () => {
    await run();
    expect(sessions.length).toBeGreaterThan(0);
    for (const session of sessions) expect(session.env).toEqual({ PATH: '/usr/bin:/bin', LOGIN: 'dana' });
  });

  it("park the job before any work when its person has no login to a tool the teampack uses, and use nobody else's", async () => {
    rmSync(join(root, 'people', 'dana@acme.example', 'claude-code', 'login'));
    const job = await run();
    expect(job.state).toBe('NeedsHuman');
    expect(job.reason).toContain('dana@acme.example has no claude-code login on this server');
    expect(job.reason).toContain('agentsatwork people add dana@acme.example');
    expect(sessions).toEqual([]);
  });

  it('park a job that names no person before any work', async () => {
    const job = await scenario.store.create({ specHash: null, repo: 'acme/api', flow: 'brownfield', autoMerge: true, approvalRequired: false });
    mkdirSync(join(root, 'jobs', job.name), { recursive: true });
    writeFileSync(join(root, 'jobs', job.name, 'spec.md'), SPEC);
    const ended = await carry(job);
    expect(ended.state).toBe('NeedsHuman');
    expect(ended.reason).toContain('the job names no person');
    expect(sessions).toEqual([]);
  });

  it('in dry run, push nothing and open nothing, record what would be sent, and go on as if it were opened', async () => {
    verdicts = [finding('High'), finding('Medium'), CLEAN];
    const job = await run();

    expect(job).toMatchObject({ state: 'AwaitingCi', published: true });
    expect(pushed).toEqual([]);
    expect(opened).toEqual([]);

    const step = (await executed(job)).find((detail) => detail.kind === 'open-pull-request')!;
    expect(step).toMatchObject({
      dryRun: true,
      commits: 3,
      pullRequest: { repo: 'acme/api', number: 0, url: `dryrun://acme/api/pull/${BRANCH}` },
      wouldOpen: { repo: 'acme/api', baseBranch: 'main', branch: BRANCH, title: 'Add the feature file', labels: ['llm-auto-merge'] },
    });
    const body = (step.wouldOpen as NewPullRequest).body;
    expect(body).toContain(`Job \`${NAME}\`.`);
    expect(body).toContain('## What was asked\n\nAdd the feature file.');
    expect(body).toContain('3 review rounds by: reviewer.');
    expect(body).toContain('Sent back to the engineer and fixed before the last review:\n\n- **High** `feature.ts:1`: Wrong (reviewer-1-1)\n- **Medium** `feature.ts:1`: Wrong (reviewer-2-1)');
    expect(body).toContain('The last review left nothing open.');
  });

  it('outside dry run, push the branch and open the pull request through the forge', async () => {
    dryRun = false;
    const job = await run();

    expect(job).toMatchObject({ state: 'AwaitingCi', published: true });
    expect(pushed).toEqual([`acme/api ${BRANCH}`]);
    expect(opened).toMatchObject([{ repo: 'acme/api', baseBranch: 'main', branch: BRANCH, title: 'Add the feature file' }]);
    expect((await executed(job)).find((detail) => detail.kind === 'open-pull-request')).toMatchObject({
      pullRequest: { number: 7, url: 'https://github.com/acme/api/pull/7' },
    });
    // On record, so the poller watches it. A dry-run pull request, which exists nowhere, is not.
    expect(await scenario.store.pullRequestOf(job.id)).toMatchObject({ repo: 'acme/api', number: 7, baseBranch: 'main', headBranch: BRANCH, state: 'open', requiredChecks: ['build'] });
    expect((await scenario.store.watchedPullRequests()).map((watched) => watched.job.id)).toEqual([job.id]);
  });

  /** A job whose pull request is open for real, and what the code host shows: the required check `build` is red. */
  async function redOnCi(): Promise<Job> {
    dryRun = false;
    const job = await run();
    expect(job.state).toBe('AwaitingCi');
    onHost = {
      state: 'OPEN',
      headSha: git(job.worktreePath!, 'rev-parse', 'HEAD'),
      labels: ['llm-auto-merge'],
      checks: [
        { name: 'build', status: 'FAILURE', link: 'https://github.com/acme/api/actions/runs/55/job/9' },
        // Red, and nobody requires it: it starts nothing and is not handed to the engineer.
        { name: 'coverage', status: 'FAILURE', link: 'https://github.com/acme/api/actions/runs/56/job/1' },
      ],
      mergeable: 'MERGEABLE',
      autoMergeEnabled: false,
    };
    return job;
  }
  const poll = () => pollPullRequests({ store: scenario.store, forge, runtimeRoot: root, dryRun: false, pipelineLogins: ['coder-bot', 'reviewer-bot'], logger: silentLogger });

  it('tell the engineer that a cancelled check was cancelled, not failed, and what each reading means', async () => {
    const job = await redOnCi();
    onHost = { ...onHost!, checks: [{ name: 'build', status: 'CANCELLED', link: 'https://github.com/acme/api/actions/runs/55/job/9' }] };
    await poll();
    expect((await scenario.store.get(job.id)).state).toBe('CheckingBase');
    await carry(job);
    const kept = readFileSync(join(job.worktreePath!, '.agent', 'ci-failure.log'), 'utf8');
    expect(kept).toContain('=== build (CANCELLED) ===\n\nThis check was cancelled, not failed');
    expect(kept).toContain('ran past its time limit, a test may hang');
    expect(kept).toContain("error TS2304: Cannot find name 'x'.");
  });

  it('fix a red required check from its log, build the fix here, and only then push it', async () => {
    const job = await redOnCi();
    await poll();
    // The base is looked at first. This code host reports no CI runs, so the check is the job's own.
    expect((await scenario.store.get(job.id)).state).toBe('CheckingBase');
    const fixed = await carry(job);

    expect(fixed).toMatchObject({ state: 'AwaitingCi', counters: { ci_fixes: 1 } });
    expect((await scenario.path(job.id)).slice(-6)).toEqual(['AwaitingCi', 'CheckingBase', 'FixingCi', 'BuildGate', 'ProvingTests', 'AwaitingCi']);
    expect((await scenario.store.ledger(job.id)).find((entry) => entry.eventType === 'BaseNotRed')!.detail.event).toMatchObject({ why: 'the code host does not report CI runs' });
    const session = sessions.at(-1)!;
    expect(step(session)).toBe('ci');
    expect(session.prompt).toContain('host: build. Fix what makes them fail.');
    expect(session.prompt).toContain('.agent/ci-failure.log');
    const kept = readFileSync(join(job.worktreePath!, '.agent', 'ci-failure.log'), 'utf8');
    expect(kept.startsWith('failed: build\nalso failing on the base branch: []\n\n=== build (FAILURE) ===\n\n')).toBe(true);
    expect(kept).toContain("error TS2304: Cannot find name 'x'.");
    expect(kept).not.toContain('coverage');
    // Pushed once for the pull request, and once more for the fix, after the build passed here.
    expect(pushed).toEqual([`acme/api ${BRANCH}`, `acme/api ${BRANCH}`]);
    expect((await executed(fixed)).find((detail) => detail.kind === 'push')).toMatchObject({ replaced: onHost!.headSha });
    // Kept, so the poller can tell an answer about the old commit from one about the fix.
    expect((await scenario.store.pullRequestOf(fixed.id))!.replacedHead).toBe(onHost!.headSha);
  });

  it('park the job when the CI fix session changed nothing, since pushing nothing fixes nothing', async () => {
    const job = await redOnCi();
    agent = (request) => (step(request) === 'ci' ? OK : wellBehaved(request));
    await poll();
    const parked = await carry(job);

    expect(parked.state).toBe('NeedsHuman');
    expect(parked.reason).toContain('there is nothing to push: https://github.com/acme/api/pull/7 is already at');
    expect(pushed).toHaveLength(1);
  });

  it('park the job when CI fixes run out, and resume it with a fresh count', async () => {
    await scenario.close();
    await start({ ...TEAMPACK, policy: { ...TEAMPACK.policy, caps: { ...TEAMPACK.policy.caps, ci_fixes: 1 } } });
    const job = await redOnCi();
    await poll();
    await carry(job);
    // The fix was pushed, and the check is red on the new commit too.
    onHost = { ...onHost!, headSha: git(job.worktreePath!, 'rev-parse', 'HEAD') };
    await poll();
    // The cap is met once the base is found not to be the cause, not when the check turns red.
    expect((await scenario.store.get(job.id)).state).toBe('CheckingBase');
    expect(await carry(job)).toMatchObject({ state: 'NeedsHuman', reason: 'cap reached: ci_fixes' });

    await scenario.store.apply(job.id, { type: 'ResumeRequested', by: 'test' });
    expect((await carry(job)).state).toBe('AwaitingCi');
    await poll();
    expect((await carry(job)).counters.ci_fixes).toBe(1);
    expect(sessions.filter((request) => step(request) === 'ci')).toHaveLength(2);
  });

  /** The code host shows the job's pull request green, at the worktree's HEAD. */
  const greenOnCi = (job: Job) => {
    onHost = { state: 'OPEN', headSha: git(job.worktreePath!, 'rev-parse', 'HEAD'), labels: ['llm-auto-merge'], checks: [{ name: 'build', status: 'SUCCESS' }], mergeable: 'MERGEABLE', autoMergeEnabled: false };
  };

  it('approve a green pull request at once, as the reviewer account, when nothing was committed since the review', async () => {
    dryRun = false;
    const job = await run();
    const reviews = sessions.filter((request) => step(request) === 'review').length;
    greenOnCi(job);
    await poll();
    const approvedJob = await carry(job);

    expect(approvedJob.state).toBe('Merging');
    expect((await scenario.path(job.id)).slice(-4)).toEqual(['AwaitingCi', 'Approving', 'ReadyToMerge', 'Merging']);
    expect(sessions.filter((request) => step(request) === 'review')).toHaveLength(reviews);
    expect(approved).toHaveLength(1);
    expect(approved[0]).toContain(`7 ${onHost!.headSha} AgentsAtWork approves job \`${NAME}\``);
    expect(approved[0]).toContain('1 review round by: reviewer.');
    expect(approved[0]).toContain(`Reviewed up to \`${onHost!.headSha.slice(0, 12)}\``);
  });

  it('review only the commits of a CI fix before approving, then approve', async () => {
    const job = await redOnCi();
    const reviewedBefore = (await scenario.store.get(job.id)).reviewedHead!;
    await poll();
    await carry(job);
    greenOnCi(job);
    await poll();
    const approvedJob = await carry(job);

    expect(approvedJob.state).toBe('Merging');
    expect((await scenario.path(job.id)).slice(-6)).toEqual(['AwaitingCi', 'Approving', 'Reviewing', 'Approving', 'ReadyToMerge', 'Merging']);
    const scoped = sessions.filter((request) => step(request) === 'review').at(-1)!;
    expect(scoped.prompt).toContain(`only the commits made since the last review, which saw \`${reviewedBefore.slice(0, 12)}\``);
    expect(scoped.prompt).toContain(`git diff ${reviewedBefore}..HEAD`);
    expect(approvedJob.reviewedHead).toBe(onHost!.headSha);
    expect(approved).toHaveLength(1);
    expect(approved[0]).toContain('2 review rounds by: reviewer.');
  });

  /** Commit `file` on the base branch, as someone else's merged pull request would. */
  function landOnBase(file: string): void {
    writeFileSync(join(remote, file), 'export const fromBase = 1;\n');
    git(remote, 'add', '--all');
    git(remote, 'commit', '--quiet', '-m', `Change ${file} on main`);
  }

  /** The well-behaved agent, which also runs `then` once, right after the first review round. */
  const afterFirstReview = (then: (cwd: string) => void) => {
    let done = false;
    return (request: SessionRequest): SessionResult => {
      const result = wellBehaved(request);
      if (step(request) === 'review' && !done) {
        done = true;
        then(request.cwd);
      }
      return result;
    };
  };

  it('rebase the branch on a base that moved before the first push, build and test the result, and push it with no new review', async () => {
    dryRun = false;
    sessionEnv = { PATH: '/usr/bin:/bin', HOME: home };
    agent = afterFirstReview(() => landOnBase('other.ts'));
    const job = await run();

    expect(job.state).toBe('AwaitingCi');
    expect((await scenario.path(job.id)).slice(-7)).toEqual(['Reviewing', 'ProvingTests', 'OpeningPullRequest', 'BuildGate', 'Migrating', 'OpeningPullRequest', 'AwaitingCi']);
    expect(sessions.map(step)).toEqual(['plan', 'implement', 'review']);
    const worktree = job.worktreePath!;
    const head = git(worktree, 'rev-parse', 'HEAD');
    // A straight line on top of the base as it is now, with the base's file in it.
    expect(git(worktree, 'rev-parse', 'HEAD~1')).toBe(git(remote, 'rev-parse', 'main'));
    expect(git(worktree, 'rev-list', '--merges', 'HEAD')).toBe('');
    expect(existsSync(join(worktree, 'other.ts'))).toBe(true);
    // Everything was reviewed before the rebase, and only other people's code came in.
    expect(job.reviewedHead).toBe(head);
    expect(pushed).toEqual([`acme/api ${BRANCH}`]);
    expect(leases).toEqual([{ expected: null }]);
    const steps = (await executed(job)).filter((detail) => detail.kind === 'open-pull-request');
    expect(steps[0]).toMatchObject({ rebased: { onto: 'main', head }, remote: null });
    expect(steps[1]).toMatchObject({ pullRequest: { number: 7 }, lease: 'the branch must not exist' });
  });

  it('push as before, with nothing rebased, when the base has not moved', async () => {
    dryRun = false;
    const job = await run();
    expect((await scenario.path(job.id)).slice(-4)).toEqual(['Reviewing', 'ProvingTests', 'OpeningPullRequest', 'AwaitingCi']);
    expect(leases).toEqual([undefined]);
  });

  it('hand a rebase that stops on a conflict before the first push to the engineer, then build, review, and push', async () => {
    dryRun = false;
    sessionEnv = { PATH: '/usr/bin:/bin', HOME: home };
    agent = afterFirstReview(() => landOnBase('feature.ts'));
    const job = await run();

    expect(job).toMatchObject({ state: 'AwaitingCi', counters: { conflict_resolutions: 1 } });
    expect((await scenario.path(job.id)).slice(-10)).toEqual([
      'Reviewing', 'ProvingTests', 'OpeningPullRequest', 'ResolvingConflict', 'BuildGate', 'Migrating', 'Reviewing', 'ProvingTests', 'OpeningPullRequest', 'AwaitingCi',
    ]);
    expect(sessions.map(step)).toEqual(['plan', 'implement', 'review', 'conflict', 'review']);
    const settle = sessions[3]!;
    expect(settle.role.readOnly).toBe(false);
    expect(settle.prompt).toContain('started a rebase of your\nbranch on `main`');
    expect(settle.prompt).toContain('At this stop, these files hold a conflict:\n\n- `feature.ts`\n');
    expect((await scenario.store.sessions(job.id))[3]).toMatchObject({ label: 'resolve_conflict', role: 'engineer' });
    const worktree = job.worktreePath!;
    expect(git(worktree, 'rev-list', '--merges', 'HEAD')).toBe('');
    expect(git(worktree, 'rev-parse', 'HEAD~1')).toBe(git(remote, 'rev-parse', 'main'));
    expect(readFileSync(join(worktree, 'feature.ts'), 'utf8')).toBe('export {};\nexport const fromBase = 1;\n');
    expect(pushed).toHaveLength(1);
  });

  it('park the job when the session left the rebase before the first push unfinished', async () => {
    dryRun = false;
    sessionEnv = { PATH: '/usr/bin:/bin', HOME: home };
    const settle = afterFirstReview(() => landOnBase('feature.ts'));
    agent = (request) => (step(request) === 'conflict' ? OK : settle(request));
    const parked = await run();

    expect(parked).toMatchObject({
      state: 'NeedsHuman',
      reason: 'the resolve_conflict session ended without finishing the rebase on main: 1 file(s) still hold a conflict, starting with: feature.ts',
    });
    expect(pushed).toEqual([]);
  });

  /** The well-behaved agent, whose conflict session runs `then` once it has settled the rebase. */
  const settlingThen = (then: (cwd: string) => void) => {
    const settle = afterFirstReview(() => landOnBase('feature.ts'));
    return (request: SessionRequest): SessionResult => {
      const result = settle(request);
      if (step(request) === 'conflict') then(request.cwd);
      return result;
    };
  };

  it('take a rebase finished on a base that moved meanwhile as settled, and rebase again before the push', async () => {
    dryRun = false;
    sessionEnv = { PATH: '/usr/bin:/bin', HOME: home };
    // Another pull request merges while the session works, and another job's fetch brings it into the clone.
    agent = settlingThen((cwd) => {
      landOnBase('other.ts');
      git(cwd, 'fetch', '--quiet', remote, '+refs/heads/*:refs/remotes/origin/*');
    });
    const job = await run();

    expect(job).toMatchObject({ state: 'AwaitingCi', counters: { conflict_resolutions: 1 } });
    expect(await scenario.path(job.id)).not.toContain('NeedsHuman');
    expect(sessions.map(step)).toEqual(['plan', 'implement', 'review', 'conflict', 'review']);
    const settled = (await executed(job)).find((detail) => detail.kind === 'session' && detail.baseMovedMeanwhile === true);
    expect(settled).toMatchObject({ rebased: 'main' });
    // The push step rebased once more, cleanly: on top of the base as it is now, with both of its files.
    const worktree = job.worktreePath!;
    expect(git(worktree, 'rev-parse', 'HEAD~1')).toBe(git(remote, 'rev-parse', 'main'));
    expect(existsSync(join(worktree, 'other.ts'))).toBe(true);
    expect(existsSync(join(worktree, '.agent', 'rebase-onto'))).toBe(false);
    expect(pushed).toHaveLength(1);
  });

  it('park the job when the session abandoned the rebase before the first push', async () => {
    dryRun = false;
    sessionEnv = { PATH: '/usr/bin:/bin', HOME: home };
    const settle = afterFirstReview(() => landOnBase('feature.ts'));
    agent = (request) => {
      if (step(request) !== 'conflict') return settle(request);
      git(request.cwd, 'rebase', '--abort');
      return OK;
    };
    const parked = await run();

    expect(parked).toMatchObject({ state: 'NeedsHuman', reason: 'the resolve_conflict session ended with the rebase on main abandoned: main is not under the branch' });
  });

  it('park the job when the base moved and the commit the rebase was made onto is not on record', async () => {
    dryRun = false;
    sessionEnv = { PATH: '/usr/bin:/bin', HOME: home };
    agent = settlingThen((cwd) => {
      landOnBase('other.ts');
      git(cwd, 'fetch', '--quiet', remote, '+refs/heads/*:refs/remotes/origin/*');
      rmSync(join(cwd, '.agent', 'rebase-onto'));
    });
    const parked = await run();

    expect(parked).toMatchObject({
      state: 'NeedsHuman',
      reason: 'the resolve_conflict session ended with main not under the branch, and the commit the rebase was made onto was not recorded, so whether it finished cannot be told',
    });
  });

  it('push a rebased branch that is already on the code host with a lease on where it stood', async () => {
    dryRun = false;
    pushForReal = true;
    sessionEnv = { PATH: '/usr/bin:/bin', HOME: home };
    let published = '';
    agent = afterFirstReview((cwd) => {
      // As a park would have published it.
      git(cwd, 'push', '--quiet', remote, `HEAD:refs/heads/${BRANCH}`);
      published = git(cwd, 'rev-parse', 'HEAD');
      landOnBase('other.ts');
    });
    const job = await run();

    expect(job.state).toBe('AwaitingCi');
    expect(leases).toEqual([{ expected: published }]);
    expect(git(remote, 'rev-parse', `refs/heads/${BRANCH}`)).toBe(git(job.worktreePath!, 'rev-parse', 'HEAD'));
  });

  it("push over the job's own published work after a rebase the conflict session settled, and take nothing in", async () => {
    dryRun = false;
    pushForReal = true;
    sessionEnv = { PATH: '/usr/bin:/bin', HOME: home };
    const job = await create();
    let published = '';
    let recorded: Promise<unknown> = Promise.resolve();
    agent = afterFirstReview((cwd) => {
      // As a park would have published it: pushed, and on record as the job's own.
      git(cwd, 'push', '--quiet', remote, `HEAD:refs/heads/${BRANCH}`);
      published = git(cwd, 'rev-parse', 'HEAD');
      recorded = scenario.db
        .insertInto('job_events')
        .values({ job_id: job.id, at: new Date().toISOString(), kind: 'EffectExecuted', event_type: null, from_state: null, to_state: null, detail: JSON.stringify({ kind: 'publish-work', published: `https://example.test/${BRANCH}`, head: published }) })
        .execute();
      // The base moves in the same file, so the rebase stops and the conflict session settles it.
      landOnBase('feature.ts');
    });
    const done = await carry(job);
    await recorded;

    expect(done.state).toBe('AwaitingCi');
    expect(sessions.map(step)).toEqual(['plan', 'implement', 'review', 'conflict', 'review']);
    expect((await scenario.path(job.id))).not.toContain('NeedsHuman');
    expect(leases).toEqual([{ expected: published }]);
    expect(git(remote, 'rev-parse', `refs/heads/${BRANCH}`)).toBe(git(done.worktreePath!, 'rev-parse', 'HEAD'));
    expect(git(done.worktreePath!, 'rev-list', '--merges', 'HEAD')).toBe('');
  });

  it('take in what a person pushed to the published branch before the first push, then build and review it before pushing', async () => {
    dryRun = false;
    pushForReal = true;
    sessionEnv = { PATH: '/usr/bin:/bin', HOME: home };
    agent = afterFirstReview((cwd) => {
      git(cwd, 'push', '--quiet', remote, `HEAD:refs/heads/${BRANCH}`);
      // A person's commit on the branch on the code host, which this worktree does not have.
      commitFiles(cwd, 'Add what the person wrote', 'person.ts');
      git(cwd, 'push', '--quiet', remote, `HEAD:refs/heads/${BRANCH}`);
      git(cwd, 'reset', '--quiet', '--hard', 'HEAD~1');
    });
    const job = await run();

    expect(job.state).toBe('AwaitingCi');
    expect((await scenario.path(job.id)).slice(-9)).toEqual(['Reviewing', 'ProvingTests', 'OpeningPullRequest', 'BuildGate', 'Migrating', 'Reviewing', 'ProvingTests', 'OpeningPullRequest', 'AwaitingCi']);
    expect(sessions.map(step)).toEqual(['plan', 'implement', 'review', 'review']);
    expect(existsSync(join(job.worktreePath!, 'person.ts'))).toBe(true);
    expect((await executed(job)).find((detail) => detail.tookIn !== undefined)).toMatchObject({ tookIn: 'fast-forward', commits: [expect.stringContaining('Add what the person wrote')] });
    expect(leases).toEqual([undefined]);
  });

  it('merge the base into the branch before a CI fix, so the session works on the code as it would be merged, and carry the review over', async () => {
    sessionEnv = { PATH: '/usr/bin:/bin', HOME: home };
    const job = await redOnCi();
    const reviewedBefore = (await scenario.store.get(job.id)).reviewedHead!;
    landOnBase('other.ts');
    await poll();
    const fixed = await carry(job);

    expect(fixed).toMatchObject({ state: 'AwaitingCi', counters: { ci_fixes: 1, conflict_resolutions: 0 } });
    const worktree = job.worktreePath!;
    // The fix sits on a merge commit of the base, made as the operator.
    const [author, subject, parents] = git(worktree, 'log', '-1', '--format=%an <%ae>|%s|%P', 'HEAD~1').split('|');
    expect(author).toBe('Operator <operator@example.com>');
    expect(subject).toBe(`Merge main into ${BRANCH}`);
    expect(parents!.split(' ')).toEqual([reviewedBefore, git(remote, 'rev-parse', 'main')]);
    const merge = git(worktree, 'rev-parse', 'HEAD~1');
    expect((await executed(fixed)).find((detail) => detail.baseMerged !== undefined)).toMatchObject({ kind: 'session', baseMerged: merge });
    // The merge brought only the base's reviewed code, so the next review sees the fix alone.
    expect(fixed.reviewedHead).toBe(merge);
  });

  it('settle a conflict of the base merged before a CI fix first, and let the checks run again before fixing', async () => {
    sessionEnv = { PATH: '/usr/bin:/bin', HOME: home };
    const job = await redOnCi();
    landOnBase('feature.ts');
    await poll();
    const after = await carry(job);

    expect(after).toMatchObject({ state: 'AwaitingCi', counters: { ci_fixes: 1, conflict_resolutions: 1 } });
    expect((await scenario.path(job.id)).slice(-7)).toEqual(['AwaitingCi', 'CheckingBase', 'FixingCi', 'ResolvingConflict', 'BuildGate', 'ProvingTests', 'AwaitingCi']);
    expect(sessions.map(step).slice(-2)).toEqual(['review', 'conflict']);
    expect(pushed).toHaveLength(2);
  });

  describe('in the proof that the tests check the change (decided 2026-11-23)', () => {
    /** A test, as a shell script the repository's test_files command runs, that fails without `file` and names its check. */
    const checks = (file: string, name: string) => `if test -f ${file}; then echo "ok 1 - ${name}"; else echo "not ok 1 - ${name}"; exit 1; fi\n`;
    /** A test that passes whatever the code does. */
    const passes = (name: string) => `echo "ok 1 - ${name}"\n`;
    /** The repository: a build that passes with or without the change, and a test_files command that runs the scripts. */
    const proving = (build = 'true') =>
      setRepoConfig(repoConfig({ commands: `{ build: "${build}", test: "true", test_files: "cat {files} | sh", timeout_min: 1, whole_suite_in_session: true }` }));
    const writeTest = (cwd: string, name: string, text: string) => {
      mkdirSync(join(cwd, 'test'), { recursive: true });
      writeFileSync(join(cwd, 'test', name), text);
    };
    /** The well-behaved agent, whose implement session also writes `test`, and whose fix_proof session writes `fixed` in its place. */
    const testing =
      (test: string, fixed = checks('feature.ts', 'feature > exists')) =>
      (request: SessionRequest): SessionResult => {
        if (step(request) === 'implement') {
          writeTest(request.cwd, 'feature.sh', test);
          commitFiles(request.cwd, 'Add the feature', 'feature.ts');
          return OK;
        }
        if (step(request) === 'proof') {
          writeTest(request.cwd, 'feature.sh', fixed);
          git(request.cwd, 'add', '--all');
          git(request.cwd, 'commit', '--quiet', '-m', 'Check that the feature file exists');
          return OK;
        }
        if (step(request) === 'ci') {
          writeTest(request.cwd, 'fix.sh', checks('fix.ts', 'fix > exists'));
          commitFiles(request.cwd, 'Fix the build check', 'fix.ts');
          return OK;
        }
        return wellBehaved(request);
      };
    const proofs = async (job: Job) => (await executed(job)).filter((detail) => detail.kind === 'prove');
    const description = async (job: Job): Promise<string> =>
      ((await executed(job)).find((detail) => detail.kind === 'open-pull-request' && detail.wouldOpen !== undefined)!.wouldOpen as { body: string }).body;

    it('undo the code in a copy, keep the tests, see them fail on a named check, and say so in the description', async () => {
      proving();
      agent = testing(checks('feature.ts', 'feature > exists'));
      const job = await run();

      expect(job.state).toBe('AwaitingCi');
      expect(await proofs(job)).toMatchObject([{ result: 'proven', tests: ['feature > exists'], ran: ['test/feature.sh'], undone: ['feature.ts'], since: 'main' }]);
      expect(sessions.map(step)).toEqual(['plan', 'implement', 'review']);
      // The copy is gone, and the worktree still has the change.
      expect(existsSync(join(root, 'jobs', NAME, 'proof'))).toBe(false);
      expect(existsSync(join(job.worktreePath!, 'feature.ts'))).toBe(true);
      expect(git(job.worktreePath!, 'worktree', 'list')).not.toContain(join(root, 'jobs', NAME, 'proof'));
      expect(await description(job)).toContain('## Proof\n\n- The work before the pull request opened: its tests fail with its code undone, so they check the change: `feature > exists`.');
    });

    it('send tests that pass with the code undone to a fix_proof session, then build, review, and prove again', async () => {
      proving();
      agent = testing(passes('feature > exists'));
      const job = await run();

      expect(job).toMatchObject({ state: 'AwaitingCi', counters: { proof_fixes: 1 } });
      expect(await proofs(job)).toMatchObject([
        { result: 'not-proven', ran: ['test/feature.sh'], undone: ['feature.ts'] },
        { result: 'proven', tests: ['feature > exists'] },
      ]);
      expect(sessions.map(step)).toEqual(['plan', 'implement', 'review', 'proof', 'review']);
      const prompt = sessions[3]!.prompt;
      expect(prompt).toContain('The tests that were changed:\n\n- `test/feature.sh`\n');
      expect(prompt).toContain('The code that was undone:\n\n- `feature.ts`\n');
      expect(prompt).toContain('`.agent/proof-failure.log`');
      expect(sessions[3]!.role.readOnly).toBe(false);
      expect(readFileSync(join(job.worktreePath!, '.agent', 'proof-failure.log'), 'utf8')).toContain('ok 1 - feature > exists');
      // Only the round that settled is in the description: the work before the push is one round.
      expect(await description(job)).toContain('## Proof\n\n- The work before the pull request opened: its tests fail with its code undone');
    });

    it('park the job once the fix_proof sessions run out and the tests still pass with the code undone', async () => {
      proving();
      // Each session strengthens nothing: it renames the check, and the test still passes without the change.
      const weak = testing(passes('feature > exists'));
      agent = (request) => (step(request) === 'proof' ? testing('', passes(`feature > exists, take ${sessions.length}`))(request) : weak(request));
      const job = await run();

      expect(job).toMatchObject({ state: 'NeedsHuman', reason: 'cap reached: proof_fixes' });
      expect(sessions.map(step).filter((one) => one === 'proof')).toHaveLength(TEAMPACK.policy.caps.proof_fixes);
    });

    it('cannot tell, and carry on, when the build fails with the code undone', async () => {
      proving('test -f feature.ts');
      agent = testing(checks('feature.ts', 'feature > exists'));
      const job = await run();

      expect(job.state).toBe('AwaitingCi');
      expect(await proofs(job)).toMatchObject([{ result: 'cannot-tell', why: expect.stringContaining('the build failed with the code undone'), undone: ['feature.ts'] }]);
      expect(await description(job)).toContain('- The work before the pull request opened: the proof could not tell whether its tests check the change: the build failed with the code undone');
    });

    it('cannot tell, and carry on, when the tests fail with the code undone but name no failed test', async () => {
      proving();
      agent = testing('test -f feature.ts || exit 1\n');
      const job = await run();

      expect(job.state).toBe('AwaitingCi');
      expect(await proofs(job)).toMatchObject([{ result: 'cannot-tell', why: expect.stringContaining('without naming a failed test'), ran: ['test/feature.sh'] }]);
    });

    it('have nothing to check when the work changed no test, and say so', async () => {
      proving();
      const job = await run();

      expect(job.state).toBe('AwaitingCi');
      expect(await proofs(job)).toMatchObject([{ result: 'nothing-to-check', why: expect.stringContaining("changed no test, by the patterns in .agentsatwork.yml's test_paths") }]);
      expect(await description(job)).toContain('- The work before the pull request opened: nothing to prove: the round changed no test');
    });

    it('prove a later round by what changed since the last push only, and add its line to the description', async () => {
      proving();
      agent = testing(checks('feature.ts', 'feature > exists'));
      const job = await redOnCi();
      const opened = git(job.worktreePath!, 'rev-parse', 'HEAD');
      expect((await scenario.store.get(job.id)).provedHead).toBe(opened);
      await poll();
      const fixed = await carry(job);

      expect(fixed.state).toBe('AwaitingCi');
      expect((await proofs(fixed)).at(-1)).toMatchObject({ result: 'proven', tests: ['fix > exists'], ran: ['test/fix.sh'], undone: ['fix.ts'], start: opened });
      const head = git(job.worktreePath!, 'rev-parse', 'HEAD');
      expect(fixed.provedHead).toBe(head);
      expect(pullRequestText.body).toContain('- The work before the pull request opened: its tests fail with its code undone, so they check the change: `feature > exists`.');
      expect(pullRequestText.body).toContain(`- The round pushed at \`${head.slice(0, 7)}\`: its tests fail with its code undone, so they check the change: \`fix > exists\`.`);
    });

    it('leave out what a clean merge of the base brought in, and cannot tell after a merge whose conflict was settled', async () => {
      sessionEnv = { PATH: '/usr/bin:/bin', HOME: home };
      proving();
      agent = testing(checks('feature.ts', 'feature > exists'));
      const job = await redOnCi();
      landOnBase('other.ts');
      await poll();
      const fixed = await carry(job);

      // The merge made as the operator moved where the round starts, so only the fix is undone.
      const merge = git(job.worktreePath!, 'rev-parse', 'HEAD~1');
      expect((await proofs(fixed)).at(-1)).toMatchObject({ result: 'proven', ran: ['test/fix.sh'], undone: ['fix.ts'], start: merge });

      // A conflict on the code host: the merge is settled by hand, and its changes cannot be told from the round's.
      landOnBase('feature.ts');
      onHost = { ...onHost!, headSha: git(job.worktreePath!, 'rev-parse', 'HEAD'), checks: [{ name: 'build', status: 'SUCCESS' }], mergeable: 'CONFLICTING' };
      await scenario.store.pullRequestPushed(job.id, 'gone');
      await poll();
      const settled = await carry(job);
      expect((await scenario.path(job.id)).slice(-4)).toEqual(['ResolvingConflict', 'BuildGate', 'ProvingTests', 'AwaitingCi']);
      expect((await proofs(settled)).at(-1)).toMatchObject({ result: 'cannot-tell', why: expect.stringContaining('came into this round by a merge whose conflict was settled') });
    });
  });

  describe('a base branch that is itself red', () => {
    const MAIN_TEST = 'src/tasks.test.ts > tasks > lists them';
    const OWN_TEST = 'src/feature.test.ts > feature > works';
    let ciIds = 900;
    const baseRun = (headSha: string, fields: Partial<CiRun> = {}): CiRun => {
      const id = ciIds++;
      return { id, workflow: 'ci', event: 'push', headBranch: 'main', headSha, attempt: 1, status: 'completed', conclusion: 'failure', createdAt: scenario.store.time().toISOString(), url: `https://github.com/acme/api/actions/runs/${id}`, ...fields };
    };
    const baseJob = (name: string, conclusion: string): CiJob => {
      const id = ciIds++;
      return { id, name, status: 'completed', conclusion, url: `https://github.com/acme/api/actions/runs/1/job/${id}`, steps: [] };
    };
    /** The base's CI on `commit`: its test job failed `tests`. */
    const redRunOf = (commit: string, tests: string[]) => {
      const run = baseRun(commit);
      const test = baseJob('test', 'failure');
      onCi!.runs.push(run);
      onCi!.jobs[`${run.id}:1`] = [test, baseJob('build', 'success')];
      onCi!.logs![test.id] = tests.map((name) => ` FAIL  ${name}\nAssertionError: expected 1 to be 2\n`).join('');
      return test;
    };
    const failing = (...tests: string[]) => tests.map((name) => ` FAIL  ${name}\n`).join('');
    const told = (about: string) => posted.filter((event) => event.about === about);
    // The fixed base is merged in as the operator.
    beforeEach(() => {
      sessionEnv = { PATH: '/usr/bin:/bin', HOME: home };
    });

    it('wait for the base to pass instead of fixing it, telling the team once, then merge the fix in and push it', async () => {
      const job = await redOnCi();
      const m1 = git(remote, 'rev-parse', 'main');
      checkLog = failing(MAIN_TEST);
      // The base's run of the commit the branch contains has not ended: looked at again later.
      onCi = { runs: [baseRun(m1, { status: 'in_progress', conclusion: null })], jobs: {}, logs: {} };
      await poll();
      expect((await carry(job)).state).toBe('CheckingBase');

      onCi.runs = [];
      const red = redRunOf(m1, [MAIN_TEST]);
      scenario.advance(60_000);
      const waiting = await carry(job);
      expect(waiting).toMatchObject({ state: 'WaitingOnBase', counters: { ci_fixes: 0 } });
      expect(waiting.reason).toBe(`waiting: main is red: the test "${MAIN_TEST}" also fails there, in ci / test (${red.url})`);
      expect(told('base-red')).toHaveLength(1);
      expect(told('base-red')[0]!.redBase).toEqual({ branch: 'main', checks: [{ workflow: 'ci', job: 'test', url: red.url }], tests: [MAIN_TEST], jobs: [job.name] });
      expect(sessions.filter((request) => step(request) === 'ci')).toHaveLength(0);

      // Still red on a newer commit: it goes on waiting, and says nothing more.
      landOnBase('other.ts');
      const m2 = git(remote, 'rev-parse', 'main');
      onCi.contains = (ancestor, commit) => ancestor === commit || (ancestor === m1 && commit !== m1);
      redRunOf(m2, [MAIN_TEST]);
      scenario.advance(60_000);
      expect((await carry(job)).state).toBe('WaitingOnBase');

      // Fixed on a newer commit still: merged in and pushed, so the checks run again.
      landOnBase('fix.ts');
      const m3 = git(remote, 'rev-parse', 'main');
      const fixedRun = baseRun(m3, { conclusion: 'success' });
      const passed = baseJob('test', 'success');
      onCi.runs.push(fixedRun);
      onCi.jobs[`${fixedRun.id}:1`] = [passed];
      scenario.advance(60_000);
      const going = await carry(job);
      expect(going).toMatchObject({ state: 'AwaitingCi', reason: null, counters: { ci_fixes: 0 } });
      expect((await scenario.path(job.id)).slice(-4)).toEqual(['AwaitingCi', 'CheckingBase', 'WaitingOnBase', 'AwaitingCi']);
      expect(pushed).toHaveLength(2);
      expect(git(going.worktreePath!, 'merge-base', '--is-ancestor', m3, 'HEAD')).toBe('');
      expect(told('base-fixed')).toHaveLength(1);
      expect(told('base-fixed')[0]!.redBase).toMatchObject({ checks: [{ workflow: 'ci', job: 'test', url: passed.url }], jobs: [job.name] });
      expect((await executed(going)).find((detail) => detail.kind === 'take-in-base')).toMatchObject({ baseMerged: expect.any(String), pushed: expect.any(String) });
    });

    it('take the time spent waiting off the hours, so a long wait does not park the job', async () => {
      const job = await redOnCi();
      const m1 = git(remote, 'rev-parse', 'main');
      checkLog = failing(MAIN_TEST);
      onCi = { runs: [], jobs: {}, logs: {} };
      redRunOf(m1, [MAIN_TEST]);
      await poll();
      expect((await carry(job)).state).toBe('WaitingOnBase');
      scenario.advance(TEAMPACK.budget.job_hours * 3_600_000);

      // The base is fixed, and the check is still red for a reason of the job's own: the CI fix runs.
      landOnBase('fix.ts');
      const m2 = git(remote, 'rev-parse', 'main');
      onCi.contains = (ancestor, commit) => ancestor === commit || (ancestor === m1 && commit === m2);
      const fixedRun = baseRun(m2, { conclusion: 'success' });
      onCi.runs.push(fixedRun);
      onCi.jobs[`${fixedRun.id}:1`] = [baseJob('test', 'success')];
      expect((await carry(job)).state).toBe('AwaitingCi');
      checkLog = failing(OWN_TEST);
      onHost = { ...onHost!, headSha: git(job.worktreePath!, 'rev-parse', 'HEAD') };
      await poll();
      expect(await carry(job)).toMatchObject({ state: 'AwaitingCi', counters: { ci_fixes: 1 } });
      expect(sessions.filter((request) => step(request) === 'ci')).toHaveLength(1);
    });

    it('fix a check the base does not explain, told which of its failed tests fail on the base too', async () => {
      const job = await redOnCi();
      checkLog = failing(MAIN_TEST, OWN_TEST);
      onCi = { runs: [], jobs: {}, logs: {} };
      redRunOf(git(remote, 'rev-parse', 'main'), [MAIN_TEST]);
      await poll();
      expect(await carry(job)).toMatchObject({ state: 'AwaitingCi', counters: { ci_fixes: 1 } });
      expect(told('base-red')).toHaveLength(0);
      const session = sessions.filter((request) => step(request) === 'ci').at(-1)!;
      expect(session.prompt).toContain(`fail on \`main\` as well, so your branch did not cause them:\n\n- \`${MAIN_TEST}\`\n\nLeave those alone`);
      expect((await scenario.store.ledger(job.id)).find((entry) => entry.eventType === 'BaseNotRed')!.detail.event).toMatchObject({
        why: '1 of the 2 failed tests pass on main',
        alsoOnBase: [MAIN_TEST],
      });
    });

    it('fix the check as before when the base has no run of the commit the branch contains', async () => {
      const job = await redOnCi();
      checkLog = failing(MAIN_TEST);
      onCi = { runs: [baseRun('elsewhere')], jobs: {}, logs: {} };
      await poll();
      expect(await carry(job)).toMatchObject({ state: 'AwaitingCi', counters: { ci_fixes: 1 } });
      const session = sessions.filter((request) => step(request) === 'ci').at(-1)!;
      expect(session.prompt).toContain('so your branch did not cause them:\n\n(none)\n\n');
    });
  });

  it("bring the runtime's part of the description up to date after the fix and its review, and keep what a person wrote around it", async () => {
    const job = await redOnCi();
    const openedWith = pullRequestText.body;
    expect(openedWith.startsWith('<!-- agentsatwork -->\n')).toBe(true);
    // A person adds a note above the runtime's part.
    pullRequestText = { ...pullRequestText, body: `Deploy only after #88.\r\n\r\n${openedWith.replaceAll('\n', '\r\n')}` };
    await poll();
    await carry(job);

    // After the push: the fix is told, with its commit, and the note is kept.
    const fix = git(job.worktreePath!, 'rev-parse', 'HEAD');
    expect(edits).toHaveLength(1);
    expect(edits[0]!.title).toBeUndefined();
    expect(pullRequestText.body.startsWith('Deploy only after #88.\r\n\r\n<!-- agentsatwork -->\n')).toBe(true);
    expect(pullRequestText.body).toContain(`- CI check \`build\` failed and was fixed in [\`${fix.slice(0, 7)}\`](https://github.com/acme/api/pull/7/commits/${fix}).`);

    // After the review of the fix: the second round is counted.
    greenOnCi(job);
    await poll();
    await carry(job);
    expect(edits).toHaveLength(2);
    expect(pullRequestText.body).toContain('2 review rounds by: reviewer.');
    expect((await executed(await scenario.store.get(job.id))).filter((detail) => detail.kind === 'describe-pull-request').map((detail) => detail.described)).toEqual([true, true]);
  });

  it('stop updating the description once a person edits its part, say so once, and take it up again once the part is put back', async () => {
    const job = await redOnCi();
    const openedWith = pullRequestText.body;
    pullRequestText = { ...pullRequestText, body: openedWith.replace('## What was asked', '## What was asked (edited)') };
    await poll();
    await carry(job);

    expect(edits).toEqual([]);
    const said = comments.filter((one) => one.includes('stopped updating this description'));
    expect(said).toHaveLength(1);
    expect(said[0]).toContain(`\`\`\`markdown\n${openedWith.trim()}\n\`\`\``);
    expect((await scenario.store.pullRequestOf(job.id))!.descriptionStopped).not.toBeNull();

    // The next round finds it still edited: nothing more is said.
    greenOnCi(job);
    onHost = { ...onHost!, checks: [{ name: 'build', status: 'FAILURE', link: 'https://github.com/acme/api/actions/runs/56/job/10' }] };
    await poll();
    await carry(job);
    expect(comments.filter((one) => one.includes('stopped updating this description'))).toHaveLength(1);
    expect(edits).toEqual([]);

    // Put back as it was: the updates take up again.
    pullRequestText = { ...pullRequestText, body: openedWith };
    greenOnCi(job);
    await poll();
    await carry(job);
    expect(edits).toHaveLength(1);
    expect(pullRequestText.body).toContain('## After the pull request opened');
    expect((await scenario.store.pullRequestOf(job.id))!.descriptionStopped).toBeNull();
  });

  it("leave the title alone once a person changed it", async () => {
    const job = await redOnCi();
    pullRequestText = { ...pullRequestText, title: 'A better title' };
    await poll();
    await carry(job);
    expect(edits).toHaveLength(1);
    expect(edits[0]!.title).toBeUndefined();
    expect(pullRequestText.title).toBe('A better title');
  });

  /** Put the job's branch on the stand-in code host as the worktree has it, as the pipeline's push would. */
  const onRemote = (job: Job) => git(job.worktreePath!, 'push', '--quiet', remote, `HEAD:refs/heads/${BRANCH}`);

  it('take in commits a person pushed to the branch, review them, and approve the commit that was reviewed', async () => {
    dryRun = false;
    const job = await run();
    onRemote(job);
    git(remote, 'checkout', '--quiet', BRANCH);
    commitFiles(remote, 'A person adds a note', 'note.md');
    git(remote, 'checkout', '--quiet', 'main');
    onHost = { state: 'OPEN', headSha: git(remote, 'rev-parse', BRANCH), labels: ['llm-auto-merge'], checks: [{ name: 'build', status: 'SUCCESS' }], mergeable: 'MERGEABLE', autoMergeEnabled: false };
    const reviewedBefore = (await scenario.store.get(job.id)).reviewedHead!;
    await poll();
    const approvedJob = await carry(job);

    expect(approvedJob.state).toBe('Merging');
    expect((await scenario.path(job.id)).slice(-6)).toEqual(['AwaitingCi', 'Approving', 'Reviewing', 'Approving', 'ReadyToMerge', 'Merging']);
    expect(git(job.worktreePath!, 'rev-parse', 'HEAD')).toBe(onHost!.headSha);
    expect(existsSync(join(job.worktreePath!, 'note.md'))).toBe(true);
    const scoped = sessions.filter((request) => step(request) === 'review').at(-1)!;
    expect(scoped.prompt).toContain(`git diff ${reviewedBefore}..HEAD`);
    expect(approved).toHaveLength(1);
    expect(approved[0]!.startsWith(`7 ${onHost!.headSha} `)).toBe(true);
  });

  it('park the job instead of approving when the branch was rewritten, as by a force push', async () => {
    dryRun = false;
    const job = await run();
    git(remote, 'checkout', '--quiet', '-b', BRANCH);
    commitFiles(remote, 'Something else entirely', 'other.md');
    git(remote, 'checkout', '--quiet', 'main');
    onHost = { state: 'OPEN', headSha: git(remote, 'rev-parse', BRANCH), labels: ['llm-auto-merge'], checks: [{ name: 'build', status: 'SUCCESS' }], mergeable: 'MERGEABLE', autoMergeEnabled: false };
    await poll();
    const parked = await carry(job);

    expect(parked.state).toBe('NeedsHuman');
    expect(parked.reason).toContain('the branch was rewritten, as by a force push');
    expect(approved).toEqual([]);
  });

  /** A job approved on green and carried as far as it goes: the merge handed over, or not. */
  async function approvedOnGreen(): Promise<Job> {
    dryRun = false;
    const job = await run();
    greenOnCi(job);
    await poll();
    return carry(job);
  }

  it('hand the merge over by auto-merge with the method the repository prefers, and end the job when it merges', async () => {
    way = { kind: 'auto', method: 'rebase' };
    const job = await approvedOnGreen();
    expect(job.state).toBe('Merging');
    expect(handedOver).toEqual(['7 auto rebase']);
    expect(comments).toEqual([]);

    // Set to merge by itself, so nothing came back.
    onHost = { ...onHost!, autoMergeEnabled: true };
    await poll();
    expect((await scenario.store.get(job.id)).state).toBe('Merging');
    onHost = { ...onHost!, state: 'MERGED' };
    await poll();
    expect((await carry(job)).state).toBe('Merged');
  });

  it('put the pull request in the merge queue when the base branch has one, and hand it over again when it is thrown out with nothing wrong', async () => {
    way = { kind: 'queue' };
    const job = await approvedOnGreen();
    expect(handedOver).toEqual(['7 queue']);

    inQueue = true;
    await poll();
    expect((await scenario.store.get(job.id)).state).toBe('Merging');
    // Thrown out, still green, the label on.
    inQueue = false;
    await poll();
    const again = await carry(job);
    expect(again).toMatchObject({ state: 'Merging', counters: { merge_queue_evictions: 1 } });
    expect((await scenario.path(job.id)).slice(-3)).toEqual(['Merging', 'ReadyToMerge', 'Merging']);
    expect(handedOver).toEqual(['7 queue', '7 queue']);
  });

  it('send a pull request thrown out of the queue with a red check to a CI fix', async () => {
    way = { kind: 'queue' };
    const job = await approvedOnGreen();
    onHost = { ...onHost!, checks: [{ name: 'build', status: 'FAILURE', link: 'https://github.com/acme/api/actions/runs/57/job/2' }] };
    await poll();
    expect(await scenario.store.get(job.id)).toMatchObject({ state: 'CheckingBase', counters: { merge_queue_evictions: 0 } });
    expect(await carry(job)).toMatchObject({ state: 'AwaitingCi', counters: { ci_fixes: 1, merge_queue_evictions: 0 } });
  });

  it('park the job once the queue has thrown out its pull request more often than the cap allows', async () => {
    await scenario.close();
    await start({ ...TEAMPACK, policy: { ...TEAMPACK.policy, caps: { ...TEAMPACK.policy.caps, merge_queue_evictions: 1 } } });
    way = { kind: 'queue' };
    const job = await approvedOnGreen();
    await poll();
    await carry(job);
    await poll();
    expect(await scenario.store.get(job.id)).toMatchObject({ state: 'NeedsHuman', reason: 'cap reached: merge_queue_evictions' });
  });

  it('leave the merge to a person when the pull request changes a human-merge path, and say so on the pull request', async () => {
    setRepoConfig(repoConfig({ human_merge_paths: '[".github/workflows/"]' }));
    changed = ['feature.ts', '.GitHub/Workflows/ci.yml'];
    const job = await approvedOnGreen();

    expect(job.state).toBe('HumanDriven');
    expect(handedOver).toEqual([]);
    expect(comments).toHaveLength(1);
    expect(comments[0]).toContain(`7 AgentsAtWork does not merge job \`${NAME}\``);
    expect(comments[0]).toContain('- `.GitHub/Workflows/ci.yml`');
    expect(comments[0]).not.toContain('feature.ts');
    expect(comments[0]).toContain('`llm-auto-merge` label');
  });

  it('park a job whose change touches a protected path before review sees it, committed or not', async () => {
    setRepoConfig(repoConfig({ protected_paths: '[".github/workflows/"]' }));
    agent = (request) => {
      if (step(request) !== 'implement') return wellBehaved(request);
      mkdirSync(join(request.cwd, '.GitHub', 'Workflows'), { recursive: true });
      commitFiles(request.cwd, 'Add the feature', 'feature.ts', '.GitHub/Workflows/ci.yml');
      return OK;
    };
    const job = await run();
    expect(job).toMatchObject({ state: 'NeedsHuman', reason: 'the change touches protected paths, which the pipeline never changes: .GitHub/Workflows/ci.yml' });
    expect(sessions.map(step)).toEqual(['plan', 'implement']);
  });

  it('tell the channel when a job parks, with the reason and the dashboard, outside dry run only', async () => {
    setRepoConfig(repoConfig({ protected_paths: '["feature.ts"]' }));
    const quiet = await run();
    expect(quiet.state).toBe('NeedsHuman');
    expect(posted).toEqual([]);
    expect((await executed(quiet)).find((detail) => detail.kind === 'notify')).toMatchObject({ dryRun: true, about: 'parked' });

    dryRun = false;
    const job = await run();
    expect(posted).toEqual([
      {
        about: 'parked',
        job: { id: job.id, name: job.name, repo: 'acme/api', state: 'NeedsHuman', reason: 'the change touches protected paths, which the pipeline never changes: feature.ts' },
        pullRequest: null,
        explanation: { triage: JSON.parse(EXPLAINED) },
        dashboard: 'http://127.0.0.1:5199/dashboard',
      },
    ]);
  });

  it('leave the job as it is when the notification cannot be posted', async () => {
    setRepoConfig(repoConfig({ protected_paths: '["feature.ts"]' }));
    dryRun = false;
    notifyFails = true;
    const job = await run();
    expect(job.state).toBe('NeedsHuman');
    expect((await executed(job)).find((detail) => detail.kind === 'notify')).toMatchObject({ notifyFailed: 'the webhook answered 500 Internal Server Error', about: 'parked' });
  });

  it('refuse to push a fix that touches a protected path once the pull request is open', async () => {
    setRepoConfig(repoConfig({ protected_paths: '["deploy/"]' }));
    agent = (request) => {
      if (step(request) !== 'ci') return wellBehaved(request);
      mkdirSync(join(request.cwd, 'deploy'), { recursive: true });
      commitFiles(request.cwd, 'Fix the check', 'deploy/app.yml');
      return OK;
    };
    const job = await redOnCi();
    await poll();
    const after = await carry(job);
    expect(after).toMatchObject({ state: 'NeedsHuman', reason: 'the change touches protected paths, which the pipeline never changes: deploy/app.yml' });
    // Only the push that opened the pull request.
    expect(pushed).toHaveLength(1);
  });

  it('give the merge back to a person when the label was taken off by the time of the last look', async () => {
    dryRun = false;
    const job = await run();
    greenOnCi(job);
    await poll();
    // Off between the approval and the last look.
    onHost = { ...onHost!, labels: [] };
    const back = await carry(job);
    expect(back).toMatchObject({ state: 'HumanDriven', autoMerge: false });
    expect(handedOver).toEqual([]);
  });

  it('hand the merge over again when it was refused because the base branch moved at that moment', async () => {
    way = { kind: 'auto', method: 'squash' };
    baseMoves = 1;
    const job = await approvedOnGreen();
    // The refusal is an attempt of the effect, made again after its backoff.
    expect(job.state).toBe('Merging');
    expect(handedOver).toEqual([]);
    scenario.advance(5_000);
    const merged = await carry(job);
    expect(merged.state).toBe('Merging');
    expect(handedOver).toEqual(['7 auto squash']);
    const failed = (await scenario.store.ledger(job.id)).filter((e) => e.kind === 'EffectFailed' && e.detail.kind === 'enable-auto-merge');
    expect(failed).toHaveLength(1);
    expect(failed[0]!.detail.error).toContain('Base branch was modified');
  });

  it('end the job when the hand-over is refused because the pull request has just merged', async () => {
    handOverFails = true;
    const job = await approvedOnGreen();
    expect(job.state).toBe('Merged');
    expect(handedOver).toEqual([]);
    expect((await executed(job)).find((detail) => detail.kind === 'enable-auto-merge')).toMatchObject({ then: 'PullRequestMerged' });
  });

  /** A person's review on the stand-in code host. */
  const review = (id: number, state: string, author: string, body: string, comments: Review['comments'] = []): Review => ({ id, state, author, body, comments });
  const lineComment = (id: number, body: string, line = 1): Review['comments'][number] => ({ id, thread: id, path: 'feature.ts', line, body });
  /** An engineer that makes the requested change, and answers questions with `answer` without touching the code. */
  const personAware =
    (answer: string = JSON.stringify({ replies: [], summary: 'It is on purpose.' })) =>
    (request: SessionRequest): SessionResult => {
      if (step(request) === 'change-request') {
        commitFiles(request.cwd, 'Rename as asked', 'renamed.ts');
        return { ...OK, resultText: JSON.stringify({ outcome: 'changed', note: 'Renamed the export as you asked.' }) };
      }
      if (step(request) === 'question') return { ...OK, resultText: answer };
      return wellBehaved(request);
    };

  /** A job approved on green whose label was taken off before the last look: a person merges, and reviews are answered. */
  async function humanDriven(): Promise<Job> {
    dryRun = false;
    const job = await run();
    greenOnCi(job);
    await poll();
    onHost = { ...onHost!, labels: [] };
    return carry(job);
  }

  it('answer a question the poller has not seen yet at the last look, then look again and hand the merge over', async () => {
    dryRun = false;
    agent = personAware();
    const job = await run();
    // Written while the job was busy approving, so only the last look sees it.
    onReviews = [review(4, 'COMMENTED', 'bob', 'Why?')];
    greenOnCi(job);
    await poll();
    const merging = await carry(job);

    expect(merging).toMatchObject({ state: 'Merging', counters: { question_rounds: 1 } });
    expect((await scenario.path(job.id)).slice(-4)).toEqual(['ReadyToMerge', 'AnsweringQuestion', 'ReadyToMerge', 'Merging']);
    expect(sessions.filter((request) => step(request) === 'question')).toHaveLength(1);
    expect(comments).toEqual([expect.stringContaining('7 @bob, AgentsAtWork answers your questions:')]);
    expect(handedOver).toEqual(['7 auto squash']);
  });

  it('fix a change request the poller has not seen yet at the last look before the merge is handed over', async () => {
    dryRun = false;
    agent = personAware();
    const job = await run();
    onReviews = [review(5, 'CHANGES_REQUESTED', 'alice', 'Please rename the export.')];
    greenOnCi(job);
    await poll();
    const fixed = await carry(job);

    expect(fixed).toMatchObject({ state: 'AwaitingCi', awaitingReviewers: true, counters: { human_review_rounds: 1 } });
    expect(handedOver).toEqual([]);
  });

  it('tell people their reviews came after the merge was handed over, and act on none of them', async () => {
    const job = await approvedOnGreen();
    expect(job.state).toBe('Merging');
    onHost = { ...onHost!, autoMergeEnabled: true };
    onReviews = [
      review(1, 'APPROVED', 'reviewer-bot', 'AgentsAtWork approves'),
      review(5, 'CHANGES_REQUESTED', 'alice', 'Please rename the export.'),
      review(6, 'COMMENTED', 'bob', 'Why?'),
    ];
    agent = personAware();
    await poll();
    expect(await carry(job)).toMatchObject({ state: 'Merging', awaitingReviewers: false, counters: { human_review_rounds: 0 } });
    // The change request first, then the question, each with its own comment.
    await poll();
    expect(await carry(job)).toMatchObject({ state: 'Merging', counters: { question_rounds: 0 } });
    expect(comments).toEqual([
      `7 @alice, this pull request for job \`${NAME}\` was already handed over to merge, so AgentsAtWork does not act on your review. Please raise it as a new change.\n`,
      `7 @bob, this pull request for job \`${NAME}\` was already handed over to merge, so AgentsAtWork does not act on your review. Please raise it as a new change.\n`,
    ]);
    await poll();
    expect(comments).toHaveLength(2);
    expect(sessions.filter((request) => step(request) === 'change-request' || step(request) === 'question')).toEqual([]);
    onHost = { ...onHost!, state: 'MERGED' };
    await poll();
    expect((await carry(job)).state).toBe('Merged');
  });

  it("act on people's change requests while a person owns the merge: fix, push, say so, and merge once none stands", async () => {
    const job = await humanDriven();
    expect(job.state).toBe('HumanDriven');
    onReviews = [
      review(1, 'APPROVED', 'reviewer-bot', 'AgentsAtWork approves'),
      review(5, 'CHANGES_REQUESTED', 'alice', 'Please rename the export.', [lineComment(50, 'This name is unclear.')]),
      review(6, 'CHANGES_REQUESTED', 'bob', 'And add a comment.'),
    ];
    agent = personAware();
    await poll();
    expect(await scenario.store.get(job.id)).toMatchObject({ state: 'AddressingReview', autoMerge: false, awaitingReviewers: true });
    const fixed = await carry(job);

    expect(fixed).toMatchObject({ state: 'AwaitingCi', autoMerge: false, counters: { human_review_rounds: 1 } });
    const session = sessions.find((request) => step(request) === 'change-request')!;
    expect(session.prompt.startsWith('alice and bob reviewed the pull request')).toBe(true);
    expect(session.prompt).toContain('.agent/person-review.json');
    const left = JSON.parse(readFileSync(join(job.worktreePath!, '.agent', 'person-review.json'), 'utf8'));
    expect(left.reviews).toEqual([
      { review_id: 5, reviewer: 'alice', text: 'Please rename the export.', comments: [{ id: 50, thread: 50, path: 'feature.ts', line: 1, body: 'This name is unclear.' }] },
      { review_id: 6, reviewer: 'bob', text: 'And add a comment.', comments: [] },
    ]);
    expect(pushed).toHaveLength(2);
    expect(comments).toHaveLength(1);
    expect(comments[0]).toContain('7 @alice @bob, AgentsAtWork made the changes you requested');
    expect(comments[0]).toContain('Renamed the export as you asked.');
    expect(comments[0]).toContain('Please review again. Once you approve, it is ready for a person to merge.');
    expect(existsSync(join(job.worktreePath!, '.agent', 'review-note.json'))).toBe(false);

    // The same reviews are not acted on twice; green again, the merge waits for alice and bob.
    greenOnCi(job);
    await poll();
    const waiting = await carry(job);
    expect(waiting).toMatchObject({ state: 'AwaitingReviewer', counters: { human_review_rounds: 1 } });
    await poll();
    expect(sessions.filter((request) => step(request) === 'change-request')).toHaveLength(1);
    expect(handedOver).toEqual([]);
    // A person puts the label on while the job waits, as in the real run of 2026-11-01.
    onHost = { ...onHost!, labels: ['llm-auto-merge'] };
    await poll();
    expect(await scenario.store.get(job.id)).toMatchObject({ state: 'AwaitingReviewer', autoMerge: true });

    // Someone else approving, or alice alone, is not enough; bob's change request still stands.
    onReviews = [...onReviews, review(8, 'APPROVED', 'carol', 'Fine by me.'), review(9, 'APPROVED', 'Alice', 'Thanks.')];
    await poll();
    expect((await scenario.store.get(job.id)).state).toBe('AwaitingReviewer');
    // A maintainer dismisses bob's change request, since he is away.
    onReviews = onReviews.map((one) => (one.id === 6 ? { ...one, state: 'DISMISSED' } : one));
    await poll();
    const merging = await carry(job);
    expect(merging).toMatchObject({ state: 'Merging', awaitingReviewers: false });
    expect(handedOver).toEqual(['7 auto squash']);
  });

  it('park the job when the engineer says a change request needs a person', async () => {
    const job = await humanDriven();
    onReviews = [review(5, 'CHANGES_REQUESTED', 'alice', 'Drop the feature.')];
    agent = (request) =>
      step(request) === 'change-request' ? { ...OK, resultText: JSON.stringify({ outcome: 'needs_person', reason: 'The spec asks for the feature.' }) } : wellBehaved(request);
    await poll();
    const parked = await carry(job);
    expect(parked.state).toBe('NeedsHuman');
    expect(parked.reason).toBe('the change request of alice needs a person: The spec asks for the feature.');
    expect(comments).toEqual([]);
  });

  it("answer a person's question in its threads and one comment, change no code, and go back to where the job was", async () => {
    const job = await humanDriven();
    const head = git(job.worktreePath!, 'rev-parse', 'HEAD');
    onReviews = [
      // Not a person's, and not a question: nothing is said.
      review(2, 'COMMENTED', 'coder-bot', 'Note from the coder.'),
      review(3, 'COMMENTED', 'bob', ''),
      review(4, 'COMMENTED', 'bob', 'Why this way?', [lineComment(41, 'Why 1?')]),
      // Waiting at the same time: taken in the same session.
      review(5, 'COMMENTED', 'carol', '', [lineComment(42, 'And here?', 2)]),
    ];
    replyFails = [42];
    agent = personAware(JSON.stringify({ replies: [{ comment_id: 41, answer: 'The spec says 1.' }, { comment_id: 42, answer: 'Same reason.' }], summary: 'It follows the spec.' }));
    await poll();
    expect((await scenario.store.get(job.id)).state).toBe('AnsweringQuestion');
    const back = await carry(job);

    expect(back).toMatchObject({ state: 'HumanDriven', counters: { question_rounds: 1 } });
    expect((await scenario.store.pullRequestOf(job.id))!.handledQuestion).toBe(5);
    const session = sessions.find((request) => step(request) === 'question')!;
    expect(session.prompt.startsWith('bob and carol reviewed the pull request')).toBe(true);
    expect(session.prompt).toContain('The line comments you may reply to: `41`, `42`.');
    expect(replies).toEqual(['7 41 The spec says 1.']);
    expect(comments).toHaveLength(1);
    expect(comments[0]).toContain('7 @bob @carol, AgentsAtWork answers your questions:');
    expect(comments[0]).toContain('It follows the spec.');
    expect(comments[0]).toContain('On `feature.ts` line 2:\n\nSame reason.');
    expect(git(job.worktreePath!, 'rev-parse', 'HEAD')).toBe(head);

    await poll();
    expect(sessions.filter((request) => step(request) === 'question')).toHaveLength(1);
  });

  it('leave a review for the next round while the job has work queued, so the work is not lost', async () => {
    way = { kind: 'queue' };
    const job = await approvedOnGreen();
    agent = personAware();
    // Thrown out of the queue, and a question in the same round.
    onReviews = [review(4, 'COMMENTED', 'bob', 'Why?')];
    await poll();
    expect((await scenario.store.get(job.id)).state).toBe('ReadyToMerge');
    // The last look, queued first, finds the question and has it answered before the merge goes back.
    expect((await carry(job)).state).toBe('Merging');
    expect(sessions.filter((request) => step(request) === 'question')).toHaveLength(1);
    expect(handedOver).toEqual(['7 queue', '7 queue']);
    inQueue = true;
    await poll();
    expect((await carry(job)).state).toBe('Merging');
    expect(comments).toEqual([expect.stringContaining('7 @bob, AgentsAtWork answers your questions:')]);
  });

  it('park the job when the engineer changed the code while answering a question', async () => {
    const job = await humanDriven();
    onReviews = [review(4, 'COMMENTED', 'bob', 'Why this way?')];
    agent = (request) => {
      if (step(request) !== 'question') return wellBehaved(request);
      commitFiles(request.cwd, 'Change it anyway', 'changed.ts');
      return { ...OK, resultText: JSON.stringify({ replies: [], summary: 'Changed it.' }) };
    };
    await poll();
    const parked = await carry(job);
    expect(parked.state).toBe('NeedsHuman');
    expect(parked.reason).toBe('the engineer changed the code while answering the question of bob, which it must not do');
    expect(comments).toEqual([]);
  });

  it('say once on the pull request that no more questions are answered past the cap', async () => {
    await scenario.close();
    await start({ ...TEAMPACK, policy: { ...TEAMPACK.policy, caps: { ...TEAMPACK.policy.caps, question_rounds: 1 } } });
    const job = await humanDriven();
    agent = personAware();
    onReviews = [review(4, 'COMMENTED', 'bob', 'Why?')];
    await poll();
    await carry(job);
    onReviews = [...onReviews, review(6, 'COMMENTED', 'bob', 'And why that?')];
    await poll();
    await carry(job);
    onReviews = [...onReviews, review(8, 'COMMENTED', 'bob', 'And that?')];
    await poll();
    const after = await carry(job);

    expect(after).toMatchObject({ state: 'HumanDriven', counters: { question_rounds: 2 } });
    expect((await scenario.store.pullRequestOf(job.id))!.handledQuestion).toBe(8);
    expect(sessions.filter((request) => step(request) === 'question')).toHaveLength(1);
    expect(comments.filter((one) => one.includes('will not answer more'))).toEqual([`7 AgentsAtWork has reached its limit of 1 answered questions on job \`${NAME}\` and will not answer more. Requests for changes are still acted on.\n`]);
  });

  /**
   * A job whose pull request is open for real, after the base branch got a commit that changes
   * `file`. The code host says the pull request no longer merges.
   */
  async function conflicting(file = 'feature.ts'): Promise<Job> {
    dryRun = false;
    sessionEnv = { PATH: '/usr/bin:/bin', HOME: home };
    const job = await run();
    expect(job.state).toBe('AwaitingCi');
    writeFileSync(join(remote, file), 'export const fromBase = 1;\n');
    git(remote, 'add', '--all');
    git(remote, 'commit', '--quiet', '-m', `Change ${file} on main`);
    onHost = { state: 'OPEN', headSha: git(job.worktreePath!, 'rev-parse', 'HEAD'), labels: ['llm-auto-merge'], checks: [], mergeable: 'CONFLICTING', autoMergeEnabled: false };
    return job;
  }
  /** The parents of the branch's last commit, and who made it. */
  const lastCommit = (job: Job) => git(job.worktreePath!, 'log', '-1', '--format=%an <%ae>|%s|%P').split('|');

  it('merge the base branch with no session when git can do it alone, as the operator, then build and push', async () => {
    const job = await conflicting('other.ts');
    await poll();
    expect((await scenario.store.get(job.id)).state).toBe('ResolvingConflict');
    const merged = await carry(job);

    expect(merged).toMatchObject({ state: 'AwaitingCi', counters: { conflict_resolutions: 1 } });
    expect((await scenario.path(job.id)).slice(-5)).toEqual(['AwaitingCi', 'ResolvingConflict', 'BuildGate', 'ProvingTests', 'AwaitingCi']);
    expect(sessions.map(step)).toEqual(['plan', 'implement', 'review']);
    // A merge commit with two parents, by the name in the operator's git config, never a rebase.
    const [author, subject, parents] = lastCommit(job);
    expect(author).toBe('Operator <operator@example.com>');
    expect(subject).toBe(`Merge main into ${BRANCH}`);
    expect(parents!.split(' ')).toEqual([onHost!.headSha, git(remote, 'rev-parse', 'HEAD')]);
    expect(existsSync(join(job.worktreePath!, 'other.ts'))).toBe(true);
    expect((await executed(merged)).find((detail) => detail.merged !== undefined)).toMatchObject({ kind: 'session', merged: 'main', conflicted: [] });
    expect(pushed).toEqual([`acme/api ${BRANCH}`, `acme/api ${BRANCH}`]);
  });

  it('hand a merge git cannot do to the engineer, with the files that hold a conflict', async () => {
    const job = await conflicting();
    await poll();
    const merged = await carry(job);

    expect(merged).toMatchObject({ state: 'AwaitingCi', counters: { conflict_resolutions: 1 } });
    expect(sessions.map(step)).toEqual(['plan', 'implement', 'review', 'conflict']);
    const session = sessions.at(-1)!;
    expect(session.role.readOnly).toBe(false);
    expect(session.prompt).toContain('no longer merges into\n`main`');
    expect(session.prompt).toContain('These files hold a conflict:\n\n- `feature.ts`\n');
    expect(lastCommit(job)[2]!.split(' ')).toEqual([onHost!.headSha, git(remote, 'rev-parse', 'HEAD')]);
    expect((await scenario.store.sessions(job.id)).at(-1)).toMatchObject({ label: 'resolve_conflict', role: 'engineer' });
    expect(pushed).toHaveLength(2);
  });

  it('commit the merge itself when the engineer resolved every conflict and did not commit', async () => {
    const job = await conflicting();
    agent = (request) => {
      if (step(request) !== 'conflict') return wellBehaved(request);
      resolve(request.cwd);
      return OK;
    };
    await poll();

    expect((await carry(job)).state).toBe('AwaitingCi');
    expect(lastCommit(job)[0]).toBe('Operator <operator@example.com>');
    expect(pushed).toHaveLength(2);
  });

  it('park the job when the session left a conflict, and carry on with the same merge once it is resumed', async () => {
    const job = await conflicting();
    agent = (request) => (step(request) === 'conflict' ? OK : wellBehaved(request));
    await poll();
    expect(await carry(job)).toMatchObject({
      state: 'NeedsHuman',
      reason: 'the resolve_conflict session ended without concluding the merge of main: 1 file(s) still hold a conflict, starting with: feature.ts',
    });
    expect(pushed).toHaveLength(1);

    // The base branch moves on meanwhile. The merge under way is the one that is finished.
    const mergedFrom = git(remote, 'rev-parse', 'HEAD');
    writeFileSync(join(remote, 'later.ts'), 'export {};\n');
    git(remote, 'add', '--all');
    git(remote, 'commit', '--quiet', '-m', 'Later on main');
    agent = wellBehaved;
    await scenario.store.apply(job.id, { type: 'ResumeRequested', by: 'test' });
    expect((await carry(job)).state).toBe('AwaitingCi');
    await poll();
    expect((await carry(job)).state).toBe('AwaitingCi');
    expect(lastCommit(job)[2]!.split(' ')[1]).toBe(mergedFrom);
    expect(sessions.filter((request) => step(request) === 'conflict')).toHaveLength(2);
  });

  it('park the job when the session abandoned the merge', async () => {
    const job = await conflicting();
    agent = (request) => {
      if (step(request) !== 'conflict') return wellBehaved(request);
      git(request.cwd, 'merge', '--abort');
      return OK;
    };
    await poll();
    expect(await carry(job)).toMatchObject({
      state: 'NeedsHuman',
      reason: 'the resolve_conflict session ended without concluding the merge of main: the merge was abandoned, and main is not merged into the branch',
    });
  });

  it('park the job before any merge when the session environment gives git no name and address', async () => {
    const job = await conflicting('other.ts');
    sessionEnv = { PATH: '/usr/bin:/bin' };
    await poll();

    const parked = await carry(job);
    expect(parked.state).toBe('NeedsHuman');
    expect(parked.reason).toContain('git has no user.name and user.email in the environment a session gets (session_env)');
    expect(git(job.worktreePath!, 'rev-parse', 'HEAD')).toBe(onHost!.headSha);
    expect(git(job.worktreePath!, 'status', '--porcelain')).toBe('');
  });

  it('park the job when the code host reports a conflict and the base branch is already merged in', async () => {
    dryRun = false;
    const job = await run();
    onHost = { state: 'OPEN', headSha: git(job.worktreePath!, 'rev-parse', 'HEAD'), labels: ['llm-auto-merge'], checks: [], mergeable: 'CONFLICTING', autoMergeEnabled: false };
    await poll();
    expect(await carry(job)).toMatchObject({
      state: 'NeedsHuman',
      reason: `the code host says the pull request conflicts with main, and main as fetched just now is already merged into ${BRANCH}`,
    });
  });

  it('resume a conflict session that ran into its turn cap with the conflicts that are left, and need no session when it had finished', async () => {
    const job = await conflicting();
    let cuts = 0;
    agent = (request) => {
      if (step(request) !== 'conflict' || ++cuts > 1) return wellBehaved(request);
      return { ...OK, isError: true, errorKind: 'max-turns', resultText: '' };
    };
    await poll();
    const merged = await carry(job);

    expect(merged).toMatchObject({ state: 'AwaitingCi', counters: { session_recoveries: 1, conflict_resolutions: 1 } });
    expect(sessions.map(step).slice(-2)).toEqual(['conflict', 'recover']);
    const recovery = sessions.at(-1)!;
    expect(recovery.resumeSessionId).toBe(sessions.at(-2)!.sessionId);
    expect(recovery.prompt).toContain('These files hold a conflict:\n\n- `feature.ts`\n');
    expect(recovery.transcriptPath).toContain('resolve_conflict-recover-');
  });

  it('take a conflict session that was cut off after it concluded the merge as done, with no further session', async () => {
    const job = await conflicting();
    agent = (request) => {
      if (step(request) !== 'conflict') return wellBehaved(request);
      wellBehaved(request);
      return { ...OK, isError: true, errorKind: 'max-turns', resultText: '' };
    };
    await poll();
    const merged = await carry(job);

    expect(merged).toMatchObject({ state: 'AwaitingCi', counters: { session_recoveries: 1 } });
    expect(sessions.map(step).slice(-2)).toEqual(['review', 'conflict']);
    expect((await executed(merged)).find((detail) => detail.kind === 'recover-session')).toMatchObject({ recovery: 'none', merged: 'main' });
  });

  it('park the job when the engineer left work uncommitted, or committed nothing: only commits are pushed', async () => {
    agent = (request) => {
      if (step(request) !== 'implement') return wellBehaved(request);
      writeFileSync(join(request.cwd, 'feature.ts'), 'export {};\n');
      return OK;
    };
    const uncommitted = await run();
    expect(uncommitted).toMatchObject({ state: 'NeedsHuman', reason: 'the worktree has 1 uncommitted change(s), starting with: ?? feature.ts' });
    expect(pushed).toEqual([]);
  });

  it('park the job with the reason when the repository has no repo config', async () => {
    git(remote, 'rm', '--quiet', '.agentsatwork.yml');
    git(remote, 'commit', '--quiet', '-m', 'remove');
    const job = await run();
    expect(job.state).toBe('NeedsHuman');
    expect(job.reason).toBe('no .agentsatwork.yml at the root of acme/api on its default branch, main. Every target repository states its stack, base branch, and commands there.');
    expect(sessions).toEqual([]);
  });

  it('park the job naming the stack when the repo config asks for one this runtime does not have', async () => {
    setRepoConfig(repoConfig({ stack: 'cobol' }));
    const job = await run();
    expect(job.state).toBe('NeedsHuman');
    expect(job.reason).toContain('says stack: cobol, and this runtime has no such stack adapter. It has: node');
  });

  it('park for a rate limit with its reset time, and park with the reason for any other failed session', async () => {
    agent = () => ({ ...OK, isError: true, errorKind: 'rate-limit', rateLimitResetAt: '2026-10-03T18:00:00.000Z', resultText: 'usage limit' });
    const limited = await run();
    expect(limited.state).toBe('NeedsHuman');
    expect(limited.reason).toBe('rate limited until 2026-10-03T18:00:00.000Z');
    // Waiting for its time, which has not come.
    expect((await executed(limited)).map((detail) => detail.kind)).not.toContain('schedule-resume');

    await scenario.store.apply(limited.id, { type: 'CancelRequested', by: 'test' });
    await carry(limited);
    agent = () => ({ ...OK, isError: true, errorKind: 'timeout', resultText: '' });
    const failed = await run();
    expect(failed).toMatchObject({ state: 'NeedsHuman', reason: 'the plan session failed (timeout)' });
  });

  it('resume a job by itself a minute after the rate limit it parked on lifts', async () => {
    let limited = true;
    agent = (request) => (limited ? { ...OK, isError: true, errorKind: 'rate-limit', rateLimitResetAt: '2026-09-19T15:00:00.000Z', resultText: 'usage limit' } : wellBehaved(request));
    const job = await run();
    expect(job).toMatchObject({ state: 'NeedsHuman', reason: 'rate limited until 2026-09-19T15:00:00.000Z' });

    // At the reset time itself, the minute's margin has not passed.
    scenario.advance(Date.parse('2026-09-19T15:00:00Z') - Date.parse('2026-09-19T12:00:00Z'));
    expect((await carry(job)).state).toBe('NeedsHuman');

    limited = false;
    scenario.advance(61_000);
    const resumed = await carry(job);
    expect(resumed.state).toBe('AwaitingCi');
    expect((await executed(job)).find((detail) => detail.kind === 'schedule-resume')).toMatchObject({ resumed: '2026-09-19T15:00:00.000Z' });
  });

  it('leave a job alone when the rate limit lifts after a person resumed it', async () => {
    let limited = true;
    agent = (request) => (limited ? { ...OK, isError: true, errorKind: 'rate-limit', rateLimitResetAt: '2026-09-19T15:00:00.000Z', resultText: 'usage limit' } : wellBehaved(request));
    const job = await run();
    limited = false;
    await scenario.store.apply(job.id, { type: 'ResumeRequested', by: 'dashboard' });
    expect((await carry(job)).state).toBe('AwaitingCi');

    scenario.advance(4 * 3_600_000);
    expect((await carry(job)).state).toBe('AwaitingCi');
    expect((await executed(job)).find((detail) => detail.kind === 'schedule-resume')).toMatchObject({ skipped: expect.stringContaining('no longer parked on the rate limit') });
  });

  it('resume a session that ran into its turn cap, with the task it was on', async () => {
    let cut = false;
    agent = (request) => {
      if (step(request) !== 'implement' || cut) return wellBehaved(request);
      cut = true;
      return { ...OK, isError: true, errorKind: 'max-turns', resultText: '' };
    };
    const job = await run();

    expect(job).toMatchObject({ state: 'AwaitingCi', counters: { session_recoveries: 1 } });
    expect(sessions.map(step)).toEqual(['plan', 'implement', 'recover', 'review']);
    // The same session carries on, told what it was doing.
    expect(sessions[2]!.resumeSessionId).toBe(sessions[0]!.sessionId);
    expect(sessions[2]!.prompt).toContain('Implement the plan');
    expect(sessions[2]!.prompt).not.toContain('This is a new session');
    expect(sessions[2]!.transcriptPath).toContain('implement-recover-');
    expect((await executed(job)).find((detail) => detail.kind === 'recover-session')).toMatchObject({ recovery: 'resume' });
  });

  it('past the cap, hand the work to one fresh session that is told where it stands, then park', async () => {
    let cuts = 0;
    agent = (request) => {
      if (step(request) === 'plan' || step(request) === 'review' || cuts >= 2) return wellBehaved(request);
      cuts += 1;
      return { ...OK, isError: true, errorKind: 'max-turns', resultText: '' };
    };
    const job = await run();

    expect(job).toMatchObject({ state: 'AwaitingCi', counters: { session_recoveries: 2 } });
    expect(sessions.map(step)).toEqual(['plan', 'implement', 'recover', 'recover', 'review']);
    // The second recovery is a new session: it resumes nothing, and is given the plan and the changes so far.
    expect(sessions[3]!.resumeSessionId).toBeUndefined();
    expect(sessions[3]!.prompt).toContain('This is a new session');
    expect(sessions[3]!.prompt).toContain('# Plan');
    expect(sessions[3]!.prompt).toContain('No commits yet.');
    expect(sessions[3]!.transcriptPath).toContain('implement-reground-');

    // A session that keeps running into its cap stops after three, whatever the budget still allows.
    await scenario.store.apply(job.id, { type: 'CancelRequested', by: 'test' });
    sessions = [];
    agent = (request) => (step(request) === 'plan' ? wellBehaved(request) : { ...OK, isError: true, errorKind: 'max-turns', resultText: '' });
    await carry(job);
    expect(await run()).toMatchObject({ state: 'NeedsHuman', reason: 'cap reached: session_recoveries' });
    // A new job starts fresh, with no plan of the cancelled one, so it plans first.
    expect(sessions.map(step)).toEqual(['plan', 'implement', 'recover', 'recover']);
  });

  /** A job whose implement session was running when the runtime died: the work is queued, the run is open. */
  async function cutOff(): Promise<Job> {
    const job = await create();
    await scenario.settle();
    await scenario.settle();
    expect((await scenario.store.get(job.id)).state).toBe('Implementing');
    await scenario.store.sessionStarted({
      jobId: job.id,
      label: 'implement',
      role: 'engineer',
      harness: 'claude-code',
      sessionId: 'cut-1',
      transcriptPath: join(root, 'jobs', NAME, 'logs', 'implement-cut.jsonl'),
    });
    return job;
  }

  it('after a restart, resume the session the runtime died under when it left a plan', async () => {
    const job = await cutOff();
    mkdirSync(join(root, 'worktrees', NAME, '.agent'), { recursive: true });
    writeFileSync(join(root, 'worktrees', NAME, '.agent', 'plan.md'), PLAN);

    // What is left of the run's process is ended before anything resumes, by what names it.
    await scenario.store.sessionProcess(join(root, 'jobs', NAME, 'logs', 'implement-cut.jsonl'), { pid: 4242, startedAt: 'Sun Oct  4 15:59:32 2026' });
    const ended: unknown[] = [];
    const endLeftover = async (leftover: unknown) => {
      ended.push(leftover);
      expect((await scenario.store.sessions(job.id))[0]!.endedAt).toBeNull();
      return true;
    };
    expect(await scenario.store.recoverInterrupted(endLeftover)).toEqual([job.id]);
    expect(ended).toEqual([{ pid: 4242, startedAt: 'Sun Oct  4 15:59:32 2026' }]);
    const recovered = await carry(job);

    expect(recovered).toMatchObject({ state: 'AwaitingCi', counters: { session_recoveries: 1 } });
    // The work that was under way is not done a second time beside its recovery.
    expect(sessions.map(step)).toEqual(['recover', 'review']);
    expect(sessions[0]!.resumeSessionId).toBe('cut-1');
    expect((await scenario.store.sessions(job.id))[0]).toMatchObject({ label: 'implement', isError: true, errorKind: 'interrupted' });
    expect((await executed(recovered)).find((detail) => detail.interrupted !== undefined)).toMatchObject({ kind: 'session' });
    // Nothing is left open, so a second start finds nothing to recover.
    expect(await scenario.store.recoverInterrupted()).toEqual([]);
  });

  it('after a restart, start the phase again when the session left nothing worth keeping', async () => {
    const job = await cutOff();
    await scenario.store.recoverInterrupted();
    const recovered = await carry(job);

    expect(recovered).toMatchObject({ state: 'AwaitingCi', counters: { session_recoveries: 1 } });
    expect(sessions.map(step)).toEqual(['plan', 'implement', 'review']);
    expect(sessions[0]!.resumeSessionId).toBeUndefined();
    expect((await executed(recovered)).find((detail) => detail.kind === 'recover-session')).toMatchObject({ recovery: 'restart' });
  });

  it('after a restart, only close the open run of a job that has since been cancelled', async () => {
    const job = await cutOff();
    await scenario.store.apply(job.id, { type: 'CancelRequested', by: 'test' });
    await scenario.store.recoverInterrupted();

    expect(await carry(job)).toMatchObject({ state: 'Cancelled', counters: { session_recoveries: 0 } });
    expect(sessions).toEqual([]);
    expect((await scenario.store.sessions(job.id))[0]).toMatchObject({ errorKind: 'interrupted' });
  });

  it('carry two jobs on the same repository at the same time, each in its own worktree', async () => {
    // Sessions overlap for real: each takes a moment, so the other job's session starts meanwhile.
    let atOnce = 0;
    let most = 0;
    agent = async (request) => {
      atOnce += 1;
      most = Math.max(most, atOnce);
      await new Promise((resolve) => setTimeout(resolve, 20));
      atOnce -= 1;
      return wellBehaved(request);
    };
    // The same spec twice: as a job made with no spec hash, it is not refused as a copy.
    const one = await create();
    const two = await create();

    const scheduler = createScheduler(scenario.store, worker, 2);
    while ((await scenario.store.pendingEffects()).length > 0) {
      await scheduler.dispatch();
      await scheduler.idle();
    }

    expect(most).toBe(2);
    for (const [job, name] of [[one, 'job00001'], [two, 'job00002']] as const) {
      expect(await scenario.store.get(job.id)).toMatchObject({ state: 'AwaitingCi', worktreePath: join(root, 'worktrees', name), branch: `agentsatwork/${name}-add-the-feature-file` });
      expect(git(join(root, 'worktrees', name), 'log', '--format=%s', 'origin/main..HEAD')).toBe('Add the feature');
      expect((await scenario.store.sessions(job.id)).map((run) => run.label)).toEqual(['plan', 'implement', 'review-reviewer']);
    }
  });

  it('do no work for a job that was cancelled before its turn came', async () => {
    const job = await create();
    await scenario.store.apply(job.id, { type: 'CancelRequested', by: 'test' });
    const ended = await carry(job);

    expect(ended).toMatchObject({ state: 'Cancelled', reason: 'cancelled by test' });
    expect(sessions).toEqual([]);
    expect(existsSync(join(root, 'worktrees', NAME))).toBe(false);
    expect((await executed(ended)).find((detail) => detail.kind === 'preflight')).toMatchObject({ skipped: 'the job is Cancelled' });
  });

  it('stop a running session at once when the job is cancelled, and start no further one', async () => {
    // This agent works until it is stopped, as a session that is killed does.
    agent = (request, signal) =>
      new Promise((resolve) => {
        signal!.addEventListener('abort', () => resolve({ ...OK, isError: true, errorKind: 'other', resultText: 'killed' }));
      });
    const job = await create();
    const carried = carry(job);
    while (sessions.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));

    expect(worker.abort('no-such-job')).toBe(false);
    await scenario.store.apply(job.id, { type: 'CancelRequested', by: 'test' });
    expect(worker.abort(job.id)).toBe(true);

    expect(await carried).toMatchObject({ state: 'Cancelled', reason: 'cancelled by test' });
    expect(sessions.map(step)).toEqual(['plan']);
    expect(worker.abort(job.id)).toBe(false);
  });

  it('take a parked job up again where it stopped when it is resumed, with the plan it already has', async () => {
    agent = (request) => (step(request) === 'implement' ? { ...OK, isError: true, errorKind: 'other', resultText: 'API error' } : wellBehaved(request));
    const parked = await run();
    expect(parked).toMatchObject({ state: 'NeedsHuman', reason: 'the implement session failed (other): API error' });

    agent = wellBehaved;
    await scenario.store.apply(parked.id, { type: 'ResumeRequested', by: 'test' });
    const resumed = await carry(parked);

    expect(resumed.state).toBe('AwaitingCi');
    // The plan is on disk, so the resumed job implements in a fresh session and does not plan again.
    expect(sessions.map(step)).toEqual(['plan', 'implement', 'implement', 'review']);
    expect(sessions[2]!.resumeSessionId).toBeUndefined();
  });

  it('park the job when its spec file is gone', async () => {
    const job = await run('');
    expect(job.state).toBe('NeedsHuman');
    expect(job.reason).toContain('spec.md is not valid');
  });
});

describe('the checks after a merge', () => {
  let start: number;
  beforeEach(() => {
    start = scenario.store.time().getTime();
  });
  const at = (minutes: number) => new Date(start + minutes * 60_000).toISOString();
  let ids = 100;
  const ciRun = (fields: Partial<CiRun> = {}): CiRun => {
    const id = ids++;
    return { id, workflow: 'ci', event: 'push', headBranch: 'main', headSha: 'merge', attempt: 1, status: 'completed', conclusion: 'success', createdAt: at(1), url: `https://github.com/acme/api/actions/runs/${id}`, ...fields };
  };
  const ciJob = (name: string, conclusion: string | null, fields: Partial<CiJob> = {}): CiJob => {
    const id = ids++;
    return { id, name, status: 'completed', conclusion, url: `https://github.com/acme/api/actions/jobs/${id}`, steps: [], ...fields };
  };
  const check = async (job: Job, kind: string) => (await executed(job)).find((detail) => detail.kind === kind);
  const toldRed = () => posted.filter((event) => event.about === 'base-ci-red');

  /** Run a job up to its pull request, then merge it; `dryRun` is what holds from the merge on. */
  async function merge(options: { dryRun?: boolean; issueNumber?: number } = {}): Promise<Job> {
    dryRun = false;
    const job = await carry(await create(SPEC, options.issueNumber));
    dryRun = options.dryRun ?? false;
    await scenario.store.apply(job.id, { type: 'PullRequestMerged' });
    return carry(job);
  }

  const FLAKY_TEST = 'src/user.test.ts > UserService > saves profile';
  /** A run of the pull request's branch whose test job failed and then passed when run again. */
  const flakyOn = (branch: string) => {
    const rerun = ciRun({ event: 'pull_request', headBranch: branch, headSha: 'head', attempt: 2, createdAt: at(-10) });
    const failedJob = ciJob('test', 'failure');
    onCi!.runs.push(rerun);
    onCi!.jobs[`${rerun.id}:1`] = [failedJob];
    onCi!.jobs[`${rerun.id}:2`] = [ciJob('test', 'success')];
    onCi!.logs![failedJob.id] = ` FAIL  ${FLAKY_TEST}\nAssertionError: expected 1 to be 2\n`;
  };

  it('skip when the code host reports no CI runs, and leave the merged job as it is', async () => {
    const job = await merge();
    expect(job.state).toBe('Merged');
    expect(await check(job, 'follow-base-ci')).toMatchObject({ skipped: 'the code host does not report CI runs' });
    expect(await check(job, 'flaky-tests')).toMatchObject({ skipped: 'the code host does not report CI runs' });
    expect(await check(job, 'slow-tests')).toMatchObject({ skipped: 'the code host does not report CI runs' });
  });

  it("follow the base branch's CI that contains the merge, looking again each minute, and tell the team once when it ends red", async () => {
    onCi = { runs: [], jobs: {}, logs: {} };
    const job = await merge();
    // No run yet: it looks again in a minute, and writes nothing while it waits.
    expect(await check(job, 'follow-base-ci')).toBeUndefined();
    expect(await check(job, 'flaky-tests')).toMatchObject({ flaky: [], issues: [], machine: [], unread: [] });
    expect(await check(job, 'slow-tests')).toMatchObject({ skipped: "the repository's .agentsatwork.yml has no slow_tests" });

    const red = ciRun({ conclusion: 'failure' });
    const failedJob = ciJob('test', 'failure');
    onCi.runs.push(red);
    onCi.jobs[`${red.id}:1`] = [failedJob, ciJob('build', 'success')];
    scenario.advance(60_000);
    await carry(job);

    const failed = [{ workflow: 'ci', job: 'test', url: failedJob.url }];
    expect(await check(job, 'follow-base-ci')).toMatchObject({ outcome: 'red', branch: 'main', commit: 'merge', failed, notified: true });
    expect(toldRed()).toEqual([
      {
        about: 'base-ci-red',
        job: { id: job.id, name: job.name, repo: 'acme/api', state: 'Merged', reason: job.reason },
        pullRequest: 'https://github.com/acme/api/pull/7',
        baseCi: { branch: 'main', commit: 'merge', failed },
        dashboard: 'http://127.0.0.1:5199/dashboard',
      },
    ]);
    // Nothing else is done about it, and the job stays merged.
    expect(filed).toEqual([]);
    expect((await scenario.store.get(job.id)).state).toBe('Merged');
  });

  it('tell nobody of a red base branch in dry run, and give up following two hours after the merge', async () => {
    const red = ciRun({ status: 'in_progress', conclusion: null });
    onCi = { runs: [red], jobs: { [`${red.id}:1`]: [ciJob('test', 'failure')] }, logs: {} };
    const dry = await merge({ dryRun: true });
    expect(await check(dry, 'follow-base-ci')).toBeUndefined();
    red.status = 'completed';
    red.conclusion = 'failure';
    scenario.advance(60_000);
    await carry(dry);
    expect(await check(dry, 'follow-base-ci')).toMatchObject({ outcome: 'red', notify: 'dry run' });
    expect(toldRed()).toEqual([]);

    // A run that never ends.
    onCi = { runs: [ciRun({ status: 'in_progress', conclusion: null, createdAt: new Date(scenario.store.time().getTime() + 60_000).toISOString() })], jobs: {}, logs: {} };
    const job = await merge();
    expect(await check(job, 'follow-base-ci')).toBeUndefined();
    scenario.advance(2 * 3_600_000);
    await carry(job);
    expect(await check(job, 'follow-base-ci')).toMatchObject({ gaveUp: 'gave up 2 hours after the merge: ci on main has not ended' });
  });

  it('file a flaky test as an issue assigned to the coder, say it again on that issue while it is open, and file anew once it is closed', async () => {
    onCi = { runs: [], jobs: {}, logs: {} };
    flakyOn(BRANCH);
    const first = await merge();
    expect(filed).toEqual([{ repo: 'acme/api', number: 40, title: expect.stringContaining('saves profile'), body: expect.stringContaining('auto_merge: true'), assignee: 'coder-bot' }]);
    expect(await check(first, 'flaky-tests')).toMatchObject({ flaky: [FLAKY_TEST], issues: [{ scope: FLAKY_TEST, filed: 40, url: 'https://github.com/acme/api/issues/40' }] });

    flakyOn('agentsatwork/job00002-add-the-feature-file');
    const second = await merge();
    expect(filed).toHaveLength(1);
    expect(issueComments).toEqual([expect.stringMatching(/^40 /)]);
    expect(await check(second, 'flaky-tests')).toMatchObject({ issues: [{ scope: FLAKY_TEST, toldAgain: 40 }] });

    closedIssues.push(40);
    flakyOn('agentsatwork/job00003-add-the-feature-file');
    await merge();
    expect(filed.map((issue) => issue.number)).toEqual([40, 41]);
  });

  it('file nothing in dry run, and never check a job a check started', async () => {
    onCi = { runs: [], jobs: {}, logs: {} };
    flakyOn(BRANCH);
    const dry = await merge({ dryRun: true });
    expect(filed).toEqual([]);
    expect(await check(dry, 'flaky-tests')).toMatchObject({ issues: [{ scope: FLAKY_TEST, dryRun: expect.stringContaining('saves profile') }] });

    // Issue 40 was filed by a check after an earlier merge, and job00002 is taken from it.
    await scenario.store.issueFiled({ repo: 'acme/api', check: 'flaky-tests', scope: 'another test', issueNumber: 40, jobId: dry.id });
    flakyOn('agentsatwork/job00002-add-the-feature-file');
    const fix = await merge({ issueNumber: 40 });
    expect(await check(fix, 'flaky-tests')).toMatchObject({ skipped: 'the job was started by a check after an earlier merge' });
    expect(filed).toEqual([]);
  });

  it("file a test step over its limit once the merge's CI has ended, by the step the repository names", async () => {
    setRepoConfig(repoConfig({ slow_tests: '{ step: Test, ceiling_seconds: 480, trend_percent: 25, min_rise_seconds: 45, max_trend_findings: 3 }' }));
    const push = ciRun();
    const slowJob = ciJob('test', 'success', { steps: [{ name: 'Test', conclusion: 'success', startedAt: at(2), completedAt: at(12) }] });
    onCi = { runs: [push], jobs: { [`${push.id}:1`]: [slowJob] }, logs: {} };
    const job = await merge();

    expect(await check(job, 'slow-tests')).toMatchObject({
      timed: [{ workflow: 'ci', job: 'test', seconds: 600, url: slowJob.url }],
      slow: [{ workflow: 'ci', job: 'test', seconds: 600, limit: 480 }],
      issues: [{ scope: 'ci / test', filed: 40 }],
    });
    expect(filed).toEqual([expect.objectContaining({ number: 40, assignee: 'coder-bot', body: expect.stringContaining('auto_merge: true') })]);
    expect(await check(job, 'follow-base-ci')).toMatchObject({ outcome: 'green' });
  });
});

describe('the cleanup of an ended job', () => {
  const clone = () => join(root, 'repos', 'acme', 'api');
  const branches = () => git(clone(), 'branch', '--list', '--format=%(refname:short)', 'agentsatwork/*');
  const cleanedUp = async (job: Job) => (await executed(job)).find((detail) => detail.kind === 'cleanup-worktree');
  const OPEN_ON_HOST: PullRequestStatus = { state: 'OPEN', headSha: 'abc', labels: [], checks: [], mergeable: 'MERGEABLE', autoMergeEnabled: false };

  it('removes the worktree and the branch of a merged job, and moves its folder to the archive', async () => {
    dryRun = false;
    const job = await run();
    const before = (await scenario.store.sessions(job.id)).map((run) => run.transcriptPath);
    expect(before.length).toBeGreaterThan(0);

    await scenario.store.apply(job.id, { type: 'PullRequestMerged' });
    const merged = await carry(job);

    const archived = join(root, 'jobs', 'archive', NAME);
    expect(merged.state).toBe('Merged');
    expect(existsSync(join(root, 'worktrees', NAME))).toBe(false);
    expect(branches()).toBe('');
    expect(existsSync(join(root, 'jobs', NAME))).toBe(false);
    expect(existsSync(join(archived, 'spec.md'))).toBe(true);
    // The transcripts are found where they went.
    expect((await scenario.store.sessions(job.id)).map((run) => run.transcriptPath)).toEqual(before.map((path) => path.replace(join(root, 'jobs', NAME), archived)));
    expect(await cleanedUp(merged)).toMatchObject({ removedWorktree: true, deletedBranch: BRANCH, archived });
    // Nothing is closed for a merged job.
    expect(closed).toEqual([]);
  });

  it('closes the open pull request of a cancelled job, and keeps its branch', async () => {
    dryRun = false;
    const job = await run();
    onHost = OPEN_ON_HOST;
    await scenario.store.apply(job.id, { type: 'CancelRequested', by: 'dashboard' });
    const cancelled = await carry(job);

    expect(cancelled).toMatchObject({ state: 'Cancelled', reason: 'cancelled by dashboard' });
    expect(closed).toEqual([`7 Closed by AgentsAtWork: job ${NAME} was cancelled by dashboard. The branch is kept, so this pull request can be reopened.`]);
    expect((await scenario.store.pullRequestOf(job.id))!.state).toBe('closed');
    expect(branches()).toBe(BRANCH);
    expect(existsSync(join(root, 'worktrees', NAME))).toBe(false);
    expect(existsSync(join(root, 'jobs', 'archive', NAME))).toBe(true);
  });

  it('leaves a pull request alone that a person merged or closed after the job was cancelled', async () => {
    dryRun = false;
    const job = await run();
    onHost = { ...OPEN_ON_HOST, state: 'MERGED' };
    await scenario.store.apply(job.id, { type: 'CancelRequested', by: 'dashboard' });
    const cancelled = await carry(job);

    expect(closed).toEqual([]);
    expect((await scenario.store.pullRequestOf(job.id))!.state).toBe('merged');
    expect(await cleanedUp(cancelled)).toMatchObject({ pullRequestWas: 'MERGED', removedWorktree: true });
  });

  it('closes nothing in dry run, and cleans up the rest', async () => {
    dryRun = false;
    const job = await run();
    dryRun = true;
    await scenario.store.apply(job.id, { type: 'CancelRequested', by: 'dashboard' });
    const cancelled = await carry(job);

    expect(closed).toEqual([]);
    expect((await scenario.store.pullRequestOf(job.id))!.state).toBe('open');
    expect(await cleanedUp(cancelled)).toMatchObject({ wouldClose: 'https://github.com/acme/api/pull/7', removedWorktree: true });
  });

  it('keeps everything when the pull request cannot be closed, and the job stays cancelled', async () => {
    dryRun = false;
    const job = await run();
    onHost = OPEN_ON_HOST;
    closeFails = true;
    await scenario.store.apply(job.id, { type: 'CancelRequested', by: 'dashboard' });
    const cancelled = await carry(job);

    expect(cancelled.state).toBe('Cancelled');
    expect(await cleanedUp(cancelled)).toMatchObject({ closeFailed: 'gh pr close 7 failed: HTTP 502' });
    // Still there for the next start of the runtime to try again.
    expect(existsSync(join(root, 'worktrees', NAME))).toBe(true);
    expect(existsSync(join(root, 'jobs', NAME))).toBe(true);
    expect((await scenario.store.pullRequestOf(job.id))!.state).toBe('open');
    expect(await scenario.store.queueCleanup(job.id)).toBe(true);
    // Queued once only.
    expect(await scenario.store.queueCleanup(job.id)).toBe(false);

    closeFails = false;
    await carry(cancelled);
    expect(closed).toHaveLength(1);
    expect(existsSync(join(root, 'jobs', NAME))).toBe(false);
  });

  it('lets a new job for the same spec start fresh, under names of its own, with the work of the cancelled one kept', async () => {
    const old = await run();
    // Work only the cancelled job has.
    commitFiles(join(root, 'worktrees', NAME), 'Work of the cancelled job', 'cancelled-only.ts');
    const oldHead = git(join(root, 'worktrees', NAME), 'rev-parse', 'HEAD');
    await scenario.store.apply(old.id, { type: 'CancelRequested', by: 'test' });
    await carry(old);
    expect(await cleanedUp(old)).toMatchObject({ removedWorktree: true });
    const next = await run();

    expect(next).toMatchObject({ state: 'AwaitingCi', name: 'job00002', branch: 'agentsatwork/job00002-add-the-feature-file' });
    const worktree = join(root, 'worktrees', 'job00002');
    // Its branch is new from the base branch, and the cancelled job's commits are on its own branch.
    expect(() => git(worktree, 'merge-base', '--is-ancestor', oldHead, 'HEAD')).toThrow();
    expect(existsSync(join(worktree, 'cancelled-only.ts'))).toBe(false);
    expect(git(clone(), 'rev-parse', BRANCH)).toBe(oldHead);
    await expect(scenario.store.queueCleanup(next.id)).rejects.toThrow('has not ended');
  });
});

describe('a pull request taken over', () => {
  /** The branch a person opened the pull request from, on the code host, and the pull request. */
  const PR_BRANCH = 'feature/add-the-file';
  const PR_URL = 'https://github.com/acme/api/pull/7';
  const TAKEN_SPEC = `---
title: "Add the feature file"
repo: acme/api
flow: brownfield
auto_merge: true
approval: not_required
---

## A pull request a person opened: #7

The change is already on the branch \`${PR_BRANCH}\`. There is no plan.
`;
  /** A requirement of the pull request's closed issue that the reviewer says the change does not meet, and its finding. */
  const UNMET = { id: 'S1', status: 'missing', text: 'Closes #3: the feature file is documented', note: 'No documentation.' };
  const ABOUT_UNMET = { ...WRONG('High'), title: 'Undocumented', requirement: 'S1' };
  /**
   * A verdict for a job with no plan, so with no numbered requirements: every earlier finding is
   * resolved, and these are new. The scripted verdicts of the other tests tick off requirement 1, which
   * such a job does not have.
   */
  const takenVerdict =
    (findings: unknown[], requirements: unknown[] = []): Scripted =>
    (earlier) =>
      JSON.stringify({ earlier: earlier.map((id) => ({ id, status: 'resolved' })), findings, requirements });

  const poll = () => pollPullRequests({ store: scenario.store, forge, runtimeRoot: root, dryRun: false, pipelineLogins: ['coder-bot', 'reviewer-bot'], logger: silentLogger });
  const onHostAt = (head: string, status: 'SUCCESS' | 'FAILURE') => {
    onHost = {
      state: 'OPEN',
      headSha: head,
      labels: ['llm-auto-merge'],
      checks: [{ name: 'build', status, ...(status === 'FAILURE' ? { link: 'https://github.com/acme/api/actions/runs/55/job/9' } : {}) }],
      mergeable: 'MERGEABLE',
      autoMergeEnabled: false,
    };
  };
  const detailOf = async (job: Job, kind: string) => (await executed(job)).find((detail) => detail.kind === kind);

  beforeEach(() => {
    dryRun = false;
  });

  /**
   * A person's pull request from its own branch, which adds the feature file, taken over as the
   * takeover scan does it: the job made with its pull request on record, and its spec filed.
   */
  async function takeOver(): Promise<{ job: Job; base: string; head: string }> {
    const base = git(remote, 'rev-parse', 'main');
    git(remote, 'checkout', '--quiet', '-b', PR_BRANCH);
    commitFiles(remote, 'Add the feature file', 'feature.ts');
    const head = git(remote, 'rev-parse', 'HEAD');
    git(remote, 'checkout', '--quiet', 'main');
    const job = await scenario.store.createTakenOver({
      repo: 'acme/api',
      person: 'dana@acme.example',
      title: 'Add the feature file',
      labelEvent: 'LE_1',
      pullRequest: { number: 7, url: PR_URL, baseBranch: 'main', headBranch: PR_BRANCH, headSha: head, requiredChecks: ['build'] },
    });
    mkdirSync(join(root, 'jobs', job.name), { recursive: true });
    writeFileSync(join(root, 'jobs', job.name, 'spec.md'), TAKEN_SPEC);
    return { job, base, head };
  }

  it("check out the pull request's own branch as the code host has it, and wait on its checks with no session", async () => {
    const { job, head } = await takeOver();
    const ready = await carry(job);

    expect(await scenario.path(job.id)).toEqual(['Received', 'PreparingWorktree', 'AwaitingCi']);
    expect(ready).toMatchObject({ state: 'AwaitingCi', takenOver: true, published: true, branch: PR_BRANCH, worktreePath: join(root, 'worktrees', job.name) });
    expect(git(ready.worktreePath!, 'rev-parse', 'HEAD')).toBe(head);
    expect(git(ready.worktreePath!, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(PR_BRANCH);
    expect(existsSync(join(ready.worktreePath!, 'feature.ts'))).toBe(true);
    expect(sessions).toEqual([]);
    expect(pushed).toEqual([]);
    expect(opened).toEqual([]);
  });

  it("park the job when the pull request's branch is gone from the code host", async () => {
    const { job } = await takeOver();
    git(remote, 'branch', '--quiet', '-D', PR_BRANCH);
    const parked = await carry(job);

    expect(parked.state).toBe('NeedsHuman');
    expect(parked.reason).toContain(`acme/api has no branch named ${PR_BRANCH}, the branch of the pull request the job took over`);
    expect(sessions).toEqual([]);
  });

  it('review the whole change at green with no plan, prove it whole from the base, and push nothing when nothing was added', async () => {
    const { job, base, head } = await takeOver();
    await carry(job);
    onHostAt(head, 'SUCCESS');
    verdicts = [takenVerdict([])];
    await poll();
    const proved = await carry(job);

    expect(proved).toMatchObject({ state: 'AwaitingCi', wholeReviewed: true, wholeProved: true, provedHead: head });
    expect((await scenario.path(job.id)).slice(2)).toEqual(['AwaitingCi', 'Approving', 'Reviewing', 'ProvingTests', 'AwaitingCi']);
    expect(sessions.map(step)).toEqual(['review']);
    expect(sessions[0]!.prompt).toContain('git diff origin/main...HEAD');
    // From where the branch left the base, not from the head the pull request had when it was taken.
    expect(await detailOf(proved, 'prove')).toMatchObject({ result: 'nothing-to-check', start: base, since: 'main' });
    expect(await detailOf(proved, 'push')).toMatchObject({ unchanged: head });
    expect(pushed).toEqual([]);
  });

  it('park a taken-over job as before when a CI fix commits nothing, and ask for no engineer\'s account', async () => {
    const { job, head } = await takeOver();
    await carry(job);
    onHostAt(head, 'FAILURE');
    writesAccount = false;
    agent = (request) => (step(request) === 'ci' ? OK : wellBehaved(request));
    await poll();
    const parked = await carry(job);

    expect(parked.state).toBe('NeedsHuman');
    expect(parked.reason).toContain(`there is nothing to push: ${PR_URL} is already at ${head.slice(0, 7)}`);
    // The build gate passed without asking the session for an account it was never told to leave.
    expect(sessions.map(step)).toEqual(['ci']);
    expect(await detailOf(parked, 'build')).toMatchObject({ passed: true });
    expect(pushed).toEqual([]);
  });

  it('build and push a CI fix of a taken-over job with no account asked, its proof starting where the pull request was taken', async () => {
    const { job, head } = await takeOver();
    await carry(job);
    onHostAt(head, 'FAILURE');
    writesAccount = false;
    await poll();
    const fixed = await carry(job);

    expect(fixed).toMatchObject({ state: 'AwaitingCi', wholeReviewed: false, wholeProved: false, counters: { ci_fixes: 1 } });
    expect(sessions.map(step)).toEqual(['ci']);
    const build = await detailOf(fixed, 'build');
    expect(build).toMatchObject({ passed: true });
    expect(build).not.toHaveProperty('account');
    expect(await detailOf(fixed, 'prove')).toMatchObject({ start: head });
    expect(await detailOf(fixed, 'prove')).not.toHaveProperty('since');
    expect(pushed).toEqual([`acme/api ${PR_BRANCH}`]);
    expect(await detailOf(fixed, 'push')).toMatchObject({ pushed: git(fixed.worktreePath!, 'rev-parse', 'HEAD'), replaced: head });
  });

  it('note a requirement the pull request does not meet for its author, send it to nobody, and approve with it listed as blocking nothing', async () => {
    const { job, head } = await takeOver();
    await carry(job);
    onHostAt(head, 'SUCCESS');
    verdicts = [takenVerdict([ABOUT_UNMET], [UNMET])];
    await poll();
    const proved = await carry(job);

    expect(proved).toMatchObject({ state: 'AwaitingCi', wholeReviewed: true, wholeProved: true });
    expect(await scenario.path(job.id)).not.toContain('Fixing');
    expect(sessions.map(step)).toEqual(['review']);
    expect(await detailOf(proved, 'review')).toMatchObject({ fixable: 0, plan: [], findings: { reviewer: [{ id: 'reviewer-1-1', requirement: 'S1', advisory: true }] } });
    expect(await scenario.store.findings(job.id)).toMatchObject([{ id: 'reviewer-1-1', status: 'open', advisory: true, title: 'Undocumented' }]);
    // Not in the engineer's list of findings to fix.
    const kept = JSON.parse(readFileSync(join(proved.worktreePath!, '.agent', 'findings', 'reviewer.json'), 'utf8')) as { findings: unknown[] };
    expect(kept.findings).toEqual([]);

    await poll();
    const merging = await carry(job);
    expect(merging.state).toBe('Merging');
    expect(approved).toHaveLength(1);
    expect(approved[0]).toContain('Noted for the author, and blocking nothing: requirements the change may not meet:\n\n- **High** `feature.ts:1`: Undocumented (reviewer-1-1)');
    expect(approved[0]).toContain('The last review left nothing open.');
  });

  it('send a finding of a taken-over pull request that names no requirement to the engineer, as for any job, and only that one', async () => {
    const { job, head } = await takeOver();
    await carry(job);
    onHostAt(head, 'SUCCESS');
    verdicts = [takenVerdict([ABOUT_UNMET, WRONG('High')], [UNMET])];
    let toFix: unknown[] = [];
    agent = (request) => {
      // What the engineer is given to fix, as it stands when its session starts.
      if (step(request) === 'fix') toFix = (JSON.parse(readFileSync(join(request.cwd, '.agent', 'findings', 'reviewer.json'), 'utf8')) as { findings: unknown[] }).findings;
      return wellBehaved(request);
    };
    await poll();
    const fixed = await carry(job);

    expect((await scenario.path(job.id)).slice(2)).toEqual(['AwaitingCi', 'Approving', 'Reviewing', 'Fixing', 'BuildGate', 'ProvingTests', 'AwaitingCi']);
    expect(fixed).toMatchObject({ state: 'AwaitingCi', wholeReviewed: false, wholeProved: false });
    expect(sessions.map(step)).toEqual(['review', 'fix']);
    expect(await detailOf(fixed, 'review')).toMatchObject({ fixable: 1 });
    expect(await scenario.store.findings(job.id)).toMatchObject([
      { id: 'reviewer-1-1', advisory: true },
      { id: 'reviewer-1-2', advisory: false },
    ]);
    // The requirement is the author's: the engineer is asked to answer the other finding only.
    expect(answerIds(sessions[1]!.prompt)).toEqual(['reviewer-1-2']);
    expect(toFix).toMatchObject([{ id: 'reviewer-1-2', title: 'Wrong' }]);
    expect(pushed).toEqual([`acme/api ${PR_BRANCH}`]);
  });

  it("leave the pull request open, as its author's, when the label is taken off, and clean up the rest", async () => {
    const { job } = await takeOver();
    await carry(job);
    onHost = { state: 'OPEN', headSha: 'abc', labels: [], checks: [], mergeable: 'MERGEABLE', autoMergeEnabled: false };
    await scenario.store.apply(job.id, { type: 'AutoMergeLabelRemoved' });
    const cancelled = await carry(job);

    expect(cancelled).toMatchObject({ state: 'Cancelled', reason: 'the auto-merge label was removed from the pull request' });
    expect(closed).toEqual([]);
    expect((await scenario.store.pullRequestOf(job.id))!.state).toBe('open');
    expect(await detailOf(cancelled, 'cleanup-worktree')).toMatchObject({ removedWorktree: true });
    expect(existsSync(join(root, 'worktrees', job.name))).toBe(false);
    expect(existsSync(join(root, 'jobs', 'archive', job.name, 'spec.md'))).toBe(true);
    // The branch is the author's, and kept.
    expect(git(join(root, 'repos', 'acme', 'api'), 'branch', '--list', '--format=%(refname:short)', PR_BRANCH)).toBe(PR_BRANCH);
  });
});

describe('a parked job', () => {
  /** The prompt as the teampack wrote it, without what people wrote since the park put before it. */
  const asWritten = (request: SessionRequest): SessionRequest =>
    request.prompt.startsWith('The job stopped') ? { ...request, prompt: request.prompt.slice(request.prompt.indexOf('\n\n---\n\n') + 7) } : request;

  /** An engineer whose implementing step leaves a file uncommitted and crashes, once; after that it works as asked. */
  let crashed: boolean;
  const crashesOnce = (request: SessionRequest): SessionResult => {
    const asked = asWritten(request);
    if (step(asked) === 'implement' && !crashed) {
      crashed = true;
      writeFileSync(join(request.cwd, 'half.ts'), 'export const half = 1;\n');
      return { ...OK, isError: true, errorKind: 'other', resultText: 'the tool crashed' };
    }
    return wellBehaved(asked);
  };

  /** A job taken from issue 3, carried until it parks with its implementing step crashed. */
  async function parked(): Promise<Job> {
    const made = await scenario.store.create({ ...NEW_JOB, issueNumber: 3 });
    mkdirSync(join(root, 'jobs', made.name), { recursive: true });
    writeFileSync(join(root, 'jobs', made.name, 'spec.md'), SPEC);
    const job = await carry(made);
    expect(job).toMatchObject({ state: 'NeedsHuman', reason: 'the implement session failed (other): the tool crashed' });
    return job;
  }

  /** A person fetches the job's branch from the code host, commits `file` with `text`, and pushes it, without force. */
  function personPushes(file: string, text: string, message: string): void {
    const person = realpathSync(mkdtempSync(join(tmpdir(), 'agentsatwork-person-')));
    git(person, 'clone', '--quiet', '--branch', BRANCH, remote, '.');
    writeFileSync(join(person, file), text);
    git(person, 'add', '--all');
    git(person, 'commit', '--quiet', '-m', message);
    git(person, 'push', '--quiet', 'origin', BRANCH);
  }

  /** When something was written, a minute after the job parked. */
  const afterPark = async (job: Job): Promise<string> => {
    const park = (await scenario.store.ledger(job.id)).findLast((entry) => entry.to === 'NeedsHuman')!;
    return new Date(Date.parse(park.at) + 60_000).toISOString();
  };

  beforeEach(() => {
    crashed = false;
    agent = crashesOnce;
    dryRun = false;
    pushForReal = true;
    sessionEnv = { PATH: '/usr/bin:/bin', HOME: home };
  });

  it('publish the work of a job that parks before its pull request, what was not committed as one checkpoint commit', async () => {
    const job = await parked();

    const published = (await executed(job)).find((detail) => detail.kind === 'publish-work')!;
    expect(published).toMatchObject({ published: `https://github.com/acme/api/tree/${BRANCH}` });
    expect(git(remote, 'rev-parse', BRANCH)).toBe(published.head);
    expect(published.checkpoint).toBe(published.head);
    expect(git(remote, 'log', '-1', '--format=%s%n%an', BRANCH)).toBe(`Checkpoint: unfinished work of parked job ${NAME}\nOperator`);
    expect(git(remote, 'show', `${BRANCH}:half.ts`)).toBe('export const half = 1;');
    // The runtime's own files never go to the code host.
    expect(git(remote, 'ls-tree', '-r', '--name-only', BRANCH).split('\n')).toEqual(['.agentsatwork.yml', 'half.ts']);
    // The notification of the park says where the work is: the publication ran first.
    expect(posted.find((event) => event.about === 'parked')).toMatchObject({ workBranch: `https://github.com/acme/api/tree/${BRANCH}` });
    expect(opened).toEqual([]);
  });

  it('publish nothing in dry run, and commit nothing either', async () => {
    dryRun = true;
    const job = await parked();

    expect((await executed(job)).find((detail) => detail.kind === 'publish-work')).toMatchObject({ dryRun: true, wouldPublish: BRANCH });
    expect(pushed).toEqual([]);
    expect(git(job.worktreePath!, 'status', '--porcelain')).toBe('?? half.ts');
  });

  it('take in what a person pushed to the published branch, and give the next session that and what people wrote since', async () => {
    const job = await parked();
    personPushes('person.ts', 'export const fixed = 1;\n', 'Fix the parked job');
    const at = await afterPark(job);
    onIssue = [
      { author: 'ada', bot: false, at, where: 'a comment', body: 'Keep half.ts, and use the feature flag.' },
      { author: 'coder-bot', bot: false, at, where: 'a comment', body: 'AgentsAtWork job stopped and needs a person.' },
      { author: 'dependabot[bot]', bot: true, at, where: 'a comment', body: 'Bump left-pad.' },
    ];
    agent = (request) => wellBehaved(asWritten(request));
    const before = sessions.length;

    await scenario.store.apply(job.id, { type: 'ResumeRequested', by: 'dashboard' });
    const resumed = await carry(job);

    expect((await executed(job)).find((detail) => detail.kind === 'take-in')).toMatchObject({ tookIn: 'fast-forward', written: ['ada, a comment on the issue'] });
    expect(readFileSync(join(job.worktreePath!, 'person.ts'), 'utf8')).toBe('export const fixed = 1;\n');
    const first = sessions[before]!.prompt;
    expect(first).toContain('A person pushed these commits to the job\'s branch');
    expect(first).toContain('Fix the parked job');
    expect(first).toContain('### ada, a comment on the issue');
    expect(first).toContain('Keep half.ts, and use the feature flag.');
    expect(first).not.toContain('needs a person');
    expect(first).not.toContain('left-pad');
    // Handed to the work right after the resume, and then done with.
    expect(existsSync(join(root, 'jobs', job.name, 'since-park.md'))).toBe(false);
    expect(sessions.at(-1)!.prompt).not.toContain('use the feature flag');
    expect(resumed.state).toBe('AwaitingCi');
  });

  it('park again, changing nothing, when the published branch is gone from the code host', async () => {
    const job = await parked();
    git(remote, 'branch', '--quiet', '-D', BRANCH);
    const head = git(job.worktreePath!, 'rev-parse', 'HEAD');

    await scenario.store.apply(job.id, { type: 'ResumeRequested', by: 'dashboard' });
    const again = await carry(job);

    expect(again.state).toBe('NeedsHuman');
    expect(again.reason).toBe(`the job's work was published to ${BRANCH}, and that branch is gone from the code host. Push the branch again, or cancel the job.`);
    expect(git(job.worktreePath!, 'rev-parse', 'HEAD')).toBe(head);
  });

  it('park again, changing nothing, when what a person pushed conflicts with the job\'s own commits', async () => {
    const job = await parked();
    personPushes('half.ts', 'export const half = "person";\n', 'Change half.ts');
    // A commit only the worktree has, as when the publication's push was refused.
    writeFileSync(join(job.worktreePath!, 'half.ts'), 'export const half = "local";\n');
    git(job.worktreePath!, 'commit', '--quiet', '-am', 'Change half.ts here');
    const head = git(job.worktreePath!, 'rev-parse', 'HEAD');

    await scenario.store.apply(job.id, { type: 'ResumeRequested', by: 'dashboard' });
    const again = await carry(job);

    expect(again.state).toBe('NeedsHuman');
    expect(again.reason).toBe(`the commits on ${BRANCH} conflict with the job's own in half.ts; nothing was changed`);
    expect(git(job.worktreePath!, 'rev-parse', 'HEAD')).toBe(head);
    expect(git(job.worktreePath!, 'status', '--porcelain')).toBe('');
  });

  describe('a park only a person can lift', () => {
    /** A job taken from issue 3 whose engineer declines the reviewer's finding twice. */
    async function disagreed(): Promise<Job> {
      dryRun = true;
      pushForReal = false;
      verdicts = [finding('High'), verdict([], { 'reviewer-1-1': 'The number is in the branch name.' })];
      agent = (request) => (step(request) === 'fix' ? { ...OK, resultText: answers(answerIds(request.prompt), { 'reviewer-1-1': 'The number does not exist yet.' }) } : wellBehaved(request));
      const made = await scenario.store.create({ ...NEW_JOB, issueNumber: 3 });
      mkdirSync(join(root, 'jobs', made.name), { recursive: true });
      writeFileSync(join(root, 'jobs', made.name, 'spec.md'), SPEC);
      const job = await carry(made);
      expect(job.state).toBe('NeedsHuman');
      return job;
    }

    const refusal = async (job: Job): Promise<string | null> =>
      resumeRefusal({ forge, tracker, pipelineLogins: ['coder-bot', 'reviewer-bot'], cwd: root, ledger: await scenario.store.ledger(job.id), pullRequest: null }, await scenario.store.get(job.id));

    it('refuse a resume while nothing is new, and let it go once a person writes on the issue', async () => {
      const job = await disagreed();
      expect((await scenario.store.ledger(job.id)).findLast((entry) => entry.to === 'NeedsHuman')!.eventType).toBe('PersonNeeded');

      expect(await refusal(job)).toBe(
        'nothing has changed since the job stopped, so it would stop again the same way. ' +
          'the engineer declined finding reviewer-1-1 a second time, after the reviewer kept it open: Wrong. The engineer: The number does not exist yet. The reviewer: The number is in the branch name. ' +
          'Write who is right on the issue, then resume the job.',
      );
      // The pipeline's own accounts and bots are not a person.
      const at = await afterPark(job);
      onIssue = [
        { author: 'coder-bot', bot: false, at, where: 'a comment', body: 'AgentsAtWork job stopped.' },
        { author: 'renovate[bot]', bot: true, at, where: 'a comment', body: 'Update node.' },
      ];
      expect(await refusal(job)).not.toBeNull();
      onIssue.push({ author: 'ada', bot: false, at, where: 'a comment', body: 'The reviewer is right.' });
      expect(await refusal(job)).toBeNull();
    });

    it('let a resume go once the issue was edited, or the branch has a new commit', async () => {
      const job = await disagreed();
      expect(await refusal(job)).not.toBeNull();

      issueText = { title: 'Add the feature file', body: 'Please. The reviewer is right.' };
      expect(await refusal(job)).toBeNull();
      issueText = { title: 'Add the feature file', body: 'Please.' };
      expect(await refusal(job)).not.toBeNull();

      git(remote, 'branch', '--quiet', BRANCH, 'main');
      expect(await refusal(job)).toBeNull();
    });

    it('never guard a park for any other reason', async () => {
      const job = await parked();
      expect(await refusal(job)).toBeNull();
    });
  });
});

describe('a greenfield job', () => {
  const GREENFIELD = SPEC.replace('flow: brownfield', 'flow: greenfield').replace('Add the feature file.', 'Add a notes module.');
  const MANIFEST = { slices: [{ name: 'create-note', folders: ['src/notes/create'], dependsOn: [] }] };

  /** An engineer that builds the foundation, the slice, the tests, and the wiring, each committed. */
  const builds = (request: SessionRequest): SessionResult => {
    const cwd = request.cwd;
    if (request.prompt.startsWith('Build the foundation')) {
      writeFileSync(join(cwd, '.agent', 'manifest.json'), JSON.stringify(MANIFEST));
      writeFileSync(join(cwd, '.agent', 'plan.md'), PLAN);
      commitFiles(cwd, 'Add the foundation', 'store.ts');
    } else if (request.prompt.startsWith('Write the `create-note` slice')) {
      mkdirSync(join(cwd, 'src', 'notes', 'create'), { recursive: true });
      commitFiles(cwd, 'Add create-note', 'src/notes/create/create.ts');
    } else if (/Look at\s+the tests as a whole/.test(request.prompt)) {
      commitFiles(cwd, 'Test the module', 'module.test.ts');
    } else if (request.prompt.startsWith('Finish the new service')) {
      commitFiles(cwd, 'Wire the module in', 'feature.ts');
    } else return wellBehaved(request);
    return OK;
  };

  it('generates in passes with the teampack\'s sample at hand, then goes on as any job does', async () => {
    agent = builds;
    const job = await carry(await scenario.store.create({ ...NEW_JOB, flow: 'greenfield' }).then((made) => {
      mkdirSync(join(root, 'jobs', made.name), { recursive: true });
      writeFileSync(join(root, 'jobs', made.name, 'spec.md'), GREENFIELD);
      return made;
    }));

    expect(job.state).toBe('AwaitingCi');
    const path = await scenario.path(job.id);
    expect(path.slice(0, 3)).toEqual(['Received', 'PreparingWorktree', 'Generating']);
    expect(path.slice(path.lastIndexOf('Generating') + 1)).toEqual(['BuildGate', 'Migrating', 'Reviewing', 'CoverageGate', 'ProvingTests', 'OpeningPullRequest', 'AwaitingCi']);
    expect(sessions.map((one) => one.prompt.split('\n')[0]!.slice(0, 24))).toEqual([
      'Build the foundation of ',
      'Write the `create-note` ',
      'The new service or modul',
      'Finish the new service o',
      'Review the changes on br',
    ]);
    expect(readFileSync(join(job.worktreePath!, '.agent', 'sample', 'README.md'), 'utf8')).toContain('# Reference sample');
    const passes = (await scenario.store.ledger(job.id)).filter((entry) => entry.eventType === 'GenerationPassCompleted');
    expect(passes.map((entry) => (entry.detail.event as { pass: string }).pass)).toEqual(['foundation', 'slice:create-note', 'tests', 'finalize']);
  });

  it('parks the job when the teampack has no reference sample for the repository\'s stack', async () => {
    scenario.close();
    const bare = realpathSync(mkdtempSync(join(tmpdir(), 'agentsatwork-bare-teampack-')));
    await start({ ...TEAMPACK, dir: bare });
    agent = builds;
    const made = await scenario.store.create({ ...NEW_JOB, flow: 'greenfield' });
    mkdirSync(join(root, 'jobs', made.name), { recursive: true });
    writeFileSync(join(root, 'jobs', made.name, 'spec.md'), GREENFIELD);
    const job = await carry(made);

    expect(job.state).toBe('NeedsHuman');
    expect(job.reason).toBe(`the teampack has no reference sample for the node stack: there is no folder ${join(bare, 'samples', 'node')}. A greenfield job builds to that sample.`);
    expect(sessions).toEqual([]);
  });
});

describe('the park triage', () => {
  const PROTECTED = 'the change touches protected paths, which the pipeline never changes: feature.ts';

  it('explains a park before anyone is told, as a read-only role with the web, from what the job did, and reads its transcripts', async () => {
    setRepoConfig(repoConfig({ protected_paths: '["feature.ts"]' }));
    // The stand-in tool writes a transcript, as a real one does.
    agent = (request) => {
      mkdirSync(dirname(request.transcriptPath), { recursive: true });
      writeFileSync(request.transcriptPath, '{"type":"result"}\n');
      return wellBehaved(request);
    };
    let copied: string[] = [];
    triageAnswers = [
      (request) => {
        copied = existsSync(join(request.cwd, '.agent', 'transcripts')) ? readdirSync(join(request.cwd, '.agent', 'transcripts')) : [];
        return EXPLAINED;
      },
    ];
    const job = await run();
    expect(job).toMatchObject({ state: 'NeedsHuman', reason: PROTECTED });

    expect(triages).toHaveLength(1);
    const asked = triages[0]!;
    expect(asked).toMatchObject({ web: true, cwd: join(root, 'worktrees', NAME), role: { readOnly: true } });
    expect(asked.transcriptPath.startsWith(join(root, 'jobs', NAME, 'logs', 'triage-'))).toBe(true);
    expect(asked.prompt).toContain(`> ${PROTECTED}`);
    expect(asked.prompt).toContain('## What a person can do with a parked job');
    expect(asked.prompt).toContain(`- The job's page on the dashboard: http://127.0.0.1:5199/dashboard/jobs/${job.id}`);
    expect(asked.prompt).toMatch(/plan \(engineer on claude-code\): \$0\.10, 5 turns/);
    expect(asked.prompt).toContain('-> NeedsHuman on Fault: the change touches protected paths');
    expect(asked.prompt).toContain('Add the feature file.');
    // Every transcript of the job was there to read, and is taken away again afterwards.
    expect(copied.some((file) => file.startsWith('plan-'))).toBe(true);
    expect(existsSync(join(root, 'worktrees', NAME, '.agent', 'transcripts'))).toBe(false);

    // The explanation is kept, before the notification that carries it.
    const done = await executed(job);
    const explained = done.findIndex((detail) => detail.kind === 'triage');
    expect(done[explained]).toMatchObject({ triage: JSON.parse(EXPLAINED), sessions: [{ label: 'triage', costUsd: 0.1 }] });
    expect(explained).toBeLessThan(done.findIndex((detail) => detail.kind === 'notify'));
  });

  it('works in a folder of its own for a job that parked before it had a worktree', async () => {
    harnessLines = [fail('Harness', 'claude-code: not logged in, as seen from the environment a session gets', 'Run "claude auth login".')];
    const job = await run();
    expect(job.state).toBe('NeedsHuman');
    expect(triages[0]!.cwd).toBe(join(root, 'jobs', NAME, 'triage'));
    expect(triages[0]!.prompt).toContain('The job ran no session.');
    expect((await executed(job)).find((detail) => detail.kind === 'triage')).toMatchObject({ triage: JSON.parse(EXPLAINED) });
  });

  it('asks once more for an answer it cannot read, then tells of the park without one, saying why', async () => {
    setRepoConfig(repoConfig({ protected_paths: '["feature.ts"]' }));
    dryRun = false;
    triageAnswers = ['I am not sure.', 'Still not sure.'];
    const job = await run();
    expect(triages).toHaveLength(2);
    expect(triages[1]!.prompt).toBe('Your last answer could not be read: the answer is not one JSON object. Answer again with exactly one JSON object in the shape you were given, and nothing else.');
    expect(triages[1]!.resumeSessionId).toBe(triages[0]!.sessionId);
    expect(job).toMatchObject({ state: 'NeedsHuman', reason: PROTECTED });
    expect(posted).toMatchObject([{ about: 'parked', explanation: { missing: "the triage's answer could not be read, twice: the answer is not one JSON object" } }]);
  });

  it('tells of the park all the same when the triage session fails, and parks nothing anew for it', async () => {
    setRepoConfig(repoConfig({ protected_paths: '["feature.ts"]' }));
    dryRun = false;
    triageAnswers = [{ ...OK, isError: true, errorKind: 'rate-limit', rateLimitResetAt: '2026-09-19T18:00:00Z', resultText: 'usage limit reached' }];
    const job = await run();
    expect(triages).toHaveLength(1);
    // The park keeps its own reason: the triage's usage limit is not the job's.
    expect(job).toMatchObject({ state: 'NeedsHuman', reason: PROTECTED });
    expect(posted).toMatchObject([{ about: 'parked', explanation: { missing: 'the triage session failed (rate-limit): usage limit reached' } }]);
  });

  it('tells nobody of a park a person ended while it was being explained', async () => {
    setRepoConfig(repoConfig({ protected_paths: '["feature.ts"]' }));
    dryRun = false;
    triageAnswers = [
      async () => {
        const [made] = await scenario.store.list();
        await scenario.store.apply(made!.id, { type: 'CancelRequested', by: 'dashboard' });
        return EXPLAINED;
      },
    ];
    const job = await run();
    expect(job.state).toBe('Cancelled');
    expect(posted.map((event) => event.about)).toEqual(['cancelled']);
    expect((await executed(job)).find((detail) => detail.kind === 'notify' && detail.about === 'parked')).toMatchObject({ skipped: 'the job is Cancelled, no longer parked' });
  });
});
