import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ForgeError, type ForgeAdapter, type PullRequestStatus } from '../../src/adapters/forge/forge.js';
import type { HarnessAdapter } from '../../src/adapters/harness/harness.js';
import type { Attachment, Issue, IssueRef, SubIssue, TrackerAdapter } from '../../src/adapters/tracker/tracker.js';
import { issueSpec, scanIssues, subIssueSpec, syncIssues, type IssueDeps } from '../../src/runtime/intake/issues.js';
import { createSpecReviews, fingerprintOf, type ReviewInput, type ReviewOutcome, type Reviewer, type SpecReviewGate, type SpecReviews } from '../../src/runtime/intake/spec-review.js';
import { silentLogger } from '../../src/runtime/log.js';
import { SpecReviewStore } from '../../src/runtime/store/spec-review-store.js';
import { parseSpec } from '../../src/runtime/spec/spec.js';
import { Scenario } from '../support/scenario.js';

const BLOCK = '```yaml\nflow: brownfield\nauto_merge: true\napproval: not_required\n```\n';

const issue = (overrides: Partial<Issue> = {}): Issue => ({
  number: 12,
  title: 'Toggle a task',
  body: `${BLOCK}\nAdd \`POST /tasks/:id/toggle\`.\n`,
  author: 'klpcrap',
  url: 'https://github.com/acme/api/issues/12',
  ...overrides,
});

const MB = 1024 * 1024;
const LIMITS = { maxFiles: 3, maxTotalBytes: 2 * MB, kinds: { png: 1 * MB, md: 1 * MB } };

/** The people list: klpcrap opens the issues. */
const PEOPLE = [{ email: 'KP@acme.example', github: 'KLPcrap' }];
/** The one agent tool the teampack uses: a person's login to it is a file named `login` in their folder. */
const TOOL = { id: 'claude-code', login: { kind: 'token', present: (folder: string) => existsSync(join(folder, 'login')), env: () => ({}) } } as unknown as HarnessAdapter;

const sub = (overrides: Partial<SubIssue> = {}): SubIssue => ({
  ...issue({ number: 21, title: 'Add the toggle', body: 'Add `POST /tasks/:id/toggle`.' }),
  repo: 'acme/api',
  state: 'open',
  assignees: [],
  ...overrides,
});

/**
 * A stand-in tracker: the issues assigned per repository, each issue's state and labels, every
 * comment, unassign, assign, and close in `writes`, and the labels made in the repository. `subs`,
 * `blockers`, and `files` hold each issue's sub-issues, blockers, and attachments; `contents` what
 * each attachment's address serves, or `fail` for a download that fails for now.
 */
/** A spec review that says ok at once, for the tests that are not about the review. */
const PASSING: SpecReviewGate = {
  busy: async () => false,
  check: async () => ({ verdict: 'ok', reviewId: 'passing' }),
  refusalSent: async () => {},
  accept: async () => {},
  acceptLeftOver: async () => {},
};

function fakeTracker(assigned: Record<string, Issue[]>) {
  const states = new Map<number, 'open' | 'closed'>();
  const labels = new Map<number, string[]>();
  const made: string[] = [];
  const writes: string[] = [];
  const subs = new Map<number, SubIssue[]>();
  const blockers = new Map<number, IssueRef[]>();
  const files = new Map<number, Attachment[]>();
  const contents = new Map<string, Uint8Array | 'fail'>();
  const tracker: TrackerAdapter = {
    id: 'fake',
    assignedIssues: async (repo) => assigned[repo] ?? [],
    issueState: async (_repo, n) => states.get(n) ?? 'open',
    comment: async (repo, n, body) => void writes.push(`comment ${repo}#${n}: ${body}`),
    unassign: async (repo, n, login) => void writes.push(`unassign ${repo}#${n} ${login}`),
    close: async (repo, n) => void writes.push(`close ${repo}#${n}`),
    labels: async (_repo, n) => labels.get(n) ?? [],
    editLabels: async (_repo, n, add, remove) => {
      for (const name of add) if (!made.includes(name)) throw new ForgeError(`'${name}' not found`);
      labels.set(n, [...(labels.get(n) ?? []).filter((name) => !remove.includes(name)), ...add]);
    },
    createLabel: async (_repo, label) => void made.push(label.name),
    writtenSince: async () => [],
    issueText: async () => ({ title: '', body: '' }),
    subIssues: async (_repo, n) => subs.get(n) ?? [],
    blockedBy: async (_repo, n) => blockers.get(n) ?? [],
    assign: async (repo, n, login) => void writes.push(`assign ${repo}#${n} ${login}`),
    attachments: async (_repo, n) => files.get(n) ?? [],
    download: async (_repo, _n, attachment, room) => {
      const content = contents.get(attachment.url);
      if (content === undefined) return { refused: 'gone' };
      if (content === 'fail') throw new ForgeError('the attachment could not be downloaded: GitHub answered HTTP 502');
      const extension = /\.([a-z0-9]+)$/.exec(attachment.name)?.[1] ?? '';
      const most = room(extension);
      if (most === undefined) return { refused: 'kind', extension };
      if (content.length > most) return { refused: 'size', name: attachment.name, extension };
      return { name: attachment.name, bytes: content };
    },
  };
  return { tracker, states, writes, labels, made, subs, blockers, files, contents };
}

const forgeSaying = (state: PullRequestStatus['state']) =>
  ({ status: async () => ({ state, headSha: 'abc', labels: [], checks: [], mergeable: 'MERGEABLE', autoMergeEnabled: false }) }) as unknown as ForgeAdapter;

describe('an issue as a spec', () => {
  it('takes the title, repository, author, and number from the issue, and the rest from its YAML block and text', () => {
    const made = issueSpec(issue(), 'acme/api');
    if (!('text' in made)) throw new Error(made.problems.join('\n'));
    expect(parseSpec(made.text, 'x')).toEqual({
      title: 'Toggle a task',
      repo: 'acme/api',
      flow: 'brownfield',
      autoMerge: true,
      approval: 'not_required',
      author: 'klpcrap',
      trackerRef: '#12',
      body: 'Add `POST /tasks/:id/toggle`.',
    });
  });

  it('refuses an issue that does not start with a YAML block', () => {
    expect(issueSpec(issue({ body: 'Add a toggle.' }), 'acme/api')).toEqual({
      problems: ['The issue must start with a ```yaml block that sets `flow`, `auto_merge`, and `approval`, with what to build after it.'],
    });
  });

  it('names every key that is missing or wrong at once, worded for the person who wrote the issue', () => {
    const made = issueSpec(issue({ body: '```yaml\nflow: sideways\n```\nAdd a toggle.' }), 'acme/api');
    expect(made).toEqual({
      problems: expect.arrayContaining(['`auto_merge`: is required.', '`approval`: is required.', expect.stringContaining('`flow`:')]),
    });
  });

  it('refuses a key the issue gives itself', () => {
    expect(issueSpec(issue({ body: '```yaml\ntitle: Other\nrepo: acme/web\n```\nText.' }), 'acme/api')).toEqual({
      problems: ['`title` comes from the issue itself. Remove it from the ```yaml block.', '`repo` comes from the issue itself. Remove it from the ```yaml block.'],
    });
  });

  it('refuses an issue with nothing to build after the block', () => {
    expect(issueSpec(issue({ body: BLOCK }), 'acme/api')).toEqual({ problems: ['The text: the spec has no text after the front matter.'] });
  });
});

describe('a sub-issue as a spec', () => {
  const parent = issue({ number: 20, title: 'Tasks', body: `${BLOCK}\nEverything about tasks.` });
  const siblings = [
    { repo: 'acme/api', number: 19, title: 'List tasks', state: 'closed' as const },
    { repo: 'acme/api', number: 21, title: 'Add the toggle', state: 'open' as const },
    { repo: 'acme/web', number: 4, title: 'Show the toggle', state: 'open' as const },
    { repo: 'acme/api', number: 22, title: 'Delete a task', state: 'being built' as const },
  ];

  it("builds the sub-issue's own text, with the parent's text as background and every sub-issue with how it stands", () => {
    const made = subIssueSpec(sub(), parent, siblings, 'acme/api');
    if (!('text' in made)) throw new Error(made.problems.join('\n'));
    const spec = parseSpec(made.text, 'x');
    expect(spec).toMatchObject({ title: 'Add the toggle', trackerRef: '#21', flow: 'brownfield', autoMerge: true });
    expect(spec.body).toBe(
      [
        '## What to build: #21 Add the toggle',
        '',
        'Add `POST /tasks/:id/toggle`.',
        '',
        '## Background: the parent issue #20 Tasks',
        '',
        "This job builds sub-issue #21 of #20. The parent's text below is background: build only what #21 asks for. Each other sub-issue is a job of its own.",
        '',
        'Everything about tasks.',
        '',
        '## The sub-issues of #20',
        '',
        '- #19 List tasks (closed)',
        '- #21 Add the toggle (this job)',
        '- acme/web#4 Show the toggle (open)',
        '- #22 Delete a task (being built)',
      ].join('\n'),
    );
  });

  it("takes the sub-issue's own block whole when it has one, and refuses one when neither has a block", () => {
    const own = subIssueSpec(sub({ body: '```yaml\nflow: brownfield\nauto_merge: false\napproval: required\n```\nToggle.' }), parent, siblings, 'acme/api');
    if (!('text' in own)) throw new Error(own.problems.join('\n'));
    expect(parseSpec(own.text, 'x')).toMatchObject({ autoMerge: false, approval: 'required' });
    expect(subIssueSpec(sub(), issue({ number: 20, body: 'No block.' }), siblings, 'acme/api')).toEqual({
      problems: ['The sub-issue must start with a ```yaml block that sets `flow`, `auto_merge`, and `approval`, or its parent issue #20 must, with what to build after it.'],
    });
    expect(subIssueSpec(sub({ body: '' }), parent, siblings, 'acme/api')).toEqual({ problems: ['The sub-issue says nothing to build: write what to build in its text.'] });
  });
});

describe('issue intake and sync', () => {
  let root: string;
  let scenario: Scenario;

  const deps = (tracker: TrackerAdapter, more: Partial<IssueDeps> = {}): IssueDeps => ({
    runtimeRoot: root,
    repos: ['acme/api'],
    store: scenario.store,
    tracker,
    forge: forgeSaying('OPEN'),
    coder: 'klind',
    people: { list: PEOPLE, dir: join(root, 'people'), harnesses: [TOOL] },
    attachments: LIMITS,
    dryRun: false,
    logger: silentLogger,
    specReviews: PASSING,
    ...more,
  });
  /** Put the job in a state directly, as the state machine would have. */
  const force = async (jobId: string, state: string, reason: string | null = null) => {
    const ended = state === 'Merged' || state === 'Cancelled' ? '2026-11-07T12:00:00Z' : null;
    await scenario.db.updateTable('jobs').set({ state, reason, ended_at: ended }).where('id', '=', jobId).execute();
  };

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'agentsatwork-issues-'));
    await mkdir(join(root, 'jobs'), { recursive: true });
    // klpcrap is on the list, with a login to the one tool the teampack uses.
    await mkdir(join(root, 'people', 'kp@acme.example', 'claude-code'), { recursive: true });
    await writeFile(join(root, 'people', 'kp@acme.example', 'claude-code', 'login'), '');
    scenario = await Scenario.start();
  });

  afterEach(async () => {
    await scenario.close();
    await rm(root, { recursive: true, force: true });
  });

  it('makes a job of an assigned issue, files its spec, and says so on the issue once', async () => {
    const { tracker, writes } = fakeTracker({ 'acme/api': [issue()] });
    await scanIssues(deps(tracker));
    await scanIssues(deps(tracker));

    const jobs = await scenario.store.list();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ repo: 'acme/api', issueNumber: 12, title: 'Toggle a task', autoMerge: true, approvalRequired: false, state: 'Received' });
    expect(await readFile(join(root, 'jobs', jobs[0]!.name, 'spec.md'), 'utf8')).toContain('tracker_ref: "#12"');

    await syncIssues(deps(tracker));
    await syncIssues(deps(tracker));
    expect(writes).toEqual([expect.stringMatching(new RegExp(`^comment acme/api#12: AgentsAtWork took this issue as job \`${jobs[0]!.name}\``))]);
  });

  it('refuses an issue with a bad spec in one comment and takes the coder off it', async () => {
    const { tracker, writes } = fakeTracker({ 'acme/api': [issue({ body: 'Just do it.' })] });
    await scanIssues(deps(tracker));

    expect(await scenario.store.list()).toEqual([]);
    expect(writes).toEqual([expect.stringContaining('comment acme/api#12: AgentsAtWork cannot take this issue:'), 'unassign acme/api#12 klind']);
    expect(writes[0]).toContain('assign @klind to it again');
  });

  describe('the spec review before an issue becomes a job', () => {
    let reviews: SpecReviewStore;
    let calls: ReviewInput[];
    let answer: ReviewOutcome;
    /** While true, a review runs until it is aborted. */
    let hold: boolean;
    let gate: SpecReviews;

    /** A review that books one run of a session, then gives `answer`. */
    const reviewer: Reviewer = async (input, signal) => {
      calls.push(input);
      const n = calls.length;
      const transcriptPath = join(root, `review-${n}.jsonl`);
      await reviews.startRun({ reviewId: input.review.id, person: input.review.person, label: 'spec-review', harness: 'claude-code', sessionId: `s${n}`, transcriptPath });
      if (hold && !signal.aborted) await new Promise((resolve) => signal.addEventListener('abort', resolve));
      await reviews.endRun(transcriptPath, { sessionId: `s${n}`, isError: false, costUsd: 0.02, tokens: 100, turns: 3 });
      return answer;
    };
    const scan = async (tracker: TrackerAdapter, more: Partial<IssueDeps> = {}) => {
      await scanIssues(deps(tracker, { specReviews: gate, ...more }));
      await gate.idle();
    };

    beforeEach(() => {
      reviews = new SpecReviewStore(scenario.db);
      calls = [];
      answer = { status: 'ok' };
      hold = false;
      gate = createSpecReviews({ store: reviews, reviewer, logger: silentLogger });
    });

    it('makes the job once the review says ok, with the review as its first session', async () => {
      const { tracker, writes } = fakeTracker({ 'acme/api': [issue()] });
      await scan(tracker);
      expect(await scenario.store.list()).toEqual([]);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.spec).toContain('Add `POST /tasks/:id/toggle`.');

      await scan(tracker);
      const [job] = await scenario.store.list();
      expect(job).toMatchObject({ issueNumber: 12, person: 'kp@acme.example' });
      expect(calls).toHaveLength(1);
      expect(writes).toEqual([]);
      // Counted in the job, and no longer on the People page.
      expect(await scenario.store.sessions(job!.id)).toMatchObject([{ label: 'spec-review', role: 'spec-reviewer', costUsd: 0.02 }]);
      expect(await reviews.spendByPerson(['2000-01-01T00:00:00Z'])).toEqual(new Map());
    });

    it('refuses the issue with what is missing, and says it again at no cost when the coder is assigned again', async () => {
      answer = { status: 'refused', problems: ['Four real filings. The tests run the parser on them. Attach them to the issue.'] };
      const { tracker, writes } = fakeTracker({ 'acme/api': [issue()] });
      await scan(tracker);
      await scan(tracker);
      expect(await scenario.store.list()).toEqual([]);
      expect(writes).toEqual([expect.stringContaining('- Four real filings. The tests run the parser on them. Attach them to the issue.'), 'unassign acme/api#12 klind']);
      expect(writes[0]).toContain('The same text of an issue is never reviewed again');
      // The refusal stays on the People page, as the person's spend.
      expect((await reviews.spendByPerson(['2000-01-01T00:00:00Z'])).get('kp@acme.example')).toMatchObject([{ reviews: 1, sessions: 1, costUsd: 0.02 }]);

      // The fake still lists the issue as assigned: that is the coder assigned again.
      await scan(tracker);
      expect(calls).toHaveLength(1);
      expect(writes.filter((write) => write.startsWith('comment'))).toHaveLength(2);
    });

    it('refuses an issue whose review gave no answer, and reviews it again when the coder is assigned again', async () => {
      answer = { status: 'failed', problems: ["AgentsAtWork's spec review of this issue gave no answer (the agent tool stopped with an error)."] };
      const { tracker, writes } = fakeTracker({ 'acme/api': [issue()] });
      await scan(tracker);
      await scan(tracker);
      expect(writes[0]).toContain('gave no answer');
      expect(writes[0]).toContain('Assign @klind to it again to review it again.');
      expect(calls).toHaveLength(1);

      answer = { status: 'ok' };
      await scan(tracker);
      expect(calls).toHaveLength(2);
      await scan(tracker);
      expect(await scenario.store.list()).toHaveLength(1);
    });

    it('in dry run, reviews a text once however often the issue is read, and writes nothing', async () => {
      answer = { status: 'refused', problems: ['A key. The tests call the service. Put fixtures in the issue.'] };
      const { tracker, writes } = fakeTracker({ 'acme/api': [issue()] });
      for (let round = 0; round < 3; round++) await scan(tracker, { dryRun: true });
      expect(calls).toHaveLength(1);
      expect(writes).toEqual([]);
      expect(await scenario.store.list()).toEqual([]);
    });

    it('throws away the review of a text the issue no longer has, and reviews the new text', async () => {
      hold = true;
      const first = issue();
      const assigned: Record<string, Issue[]> = { 'acme/api': [first] };
      const { tracker } = fakeTracker(assigned);
      await scanIssues(deps(tracker, { specReviews: gate }));
      expect(calls).toHaveLength(1);
      // Read again while it runs: nothing new starts.
      await scanIssues(deps(tracker, { specReviews: gate }));
      expect(calls).toHaveLength(1);

      hold = false;
      assigned['acme/api'] = [issue({ body: `${BLOCK}\nAdd \`POST /tasks/:id/toggle\`, and a test.\n` })];
      await scan(tracker);
      expect(calls).toHaveLength(2);
      expect(calls[1]!.spec).toContain('and a test');
      expect(await reviews.of('acme/api', 12, fingerprintOf(first))).toBeNull();
      await scan(tracker);
      expect(await scenario.store.list()).toHaveLength(1);
    });

    it('runs a review again that a restart cut off', async () => {
      hold = true;
      const { tracker } = fakeTracker({ 'acme/api': [issue()] });
      await scanIssues(deps(tracker, { specReviews: gate }));
      gate.abortAll();
      await gate.idle();
      await reviews.closeInterruptedRuns();

      // The runtime starts again: a new gate, the same store.
      hold = false;
      gate = createSpecReviews({ store: reviews, reviewer, logger: silentLogger });
      await scan(tracker);
      expect(calls).toHaveLength(2);
      await scan(tracker);
      const [job] = await scenario.store.list();
      expect((await scenario.store.sessions(job!.id)).map((run) => run.errorKind)).toEqual([null, null]);
    });

    it("takes over a review whose runtime is gone, and leaves one whose runtime is there", async () => {
      const elsewhere = new SpecReviewStore(scenario.db, { runnerId: 'other:/root' });
      const fingerprint = fingerprintOf(issue());
      const theirs = await elsewhere.start({ repo: 'acme/api', issueNumber: 12, fingerprint, person: 'kp@acme.example' });
      await elsewhere.startRun({ reviewId: theirs!.id, person: 'kp@acme.example', label: 'spec-review', harness: 'claude-code', sessionId: 'gone', transcriptPath: join(root, 'gone.jsonl') });
      // A second start of the same text, as by a runtime scanning the same issue, starts nothing.
      expect(await reviews.start({ repo: 'acme/api', issueNumber: 12, fingerprint, person: 'kp@acme.example' })).toBeNull();
      const { tracker } = fakeTracker({ 'acme/api': [issue()] });
      await scan(tracker);
      expect(calls).toEqual([]);

      await scenario.db.updateTable('spec_reviews').set({ lease_until: '2000-01-01T00:00:00Z' }).execute();
      await scan(tracker);
      expect(calls).toHaveLength(1);
      await scan(tracker);
      // The gone runtime's run is closed, so the job is not sent to session recovery for it.
      const [job] = await scenario.store.list();
      expect((await scenario.store.sessions(job!.id)).map((run) => [run.sessionId, run.endedAt === null, run.errorKind])).toEqual([
        ['gone', false, 'interrupted'],
        ['s1', false, null],
      ]);
    });

    it('keeps the same review of a sub-issue when a sibling starts being built', () => {
      const parentIssue = issue({ number: 20, title: 'Tasks' });
      expect(fingerprintOf(sub(), parentIssue)).toBe(fingerprintOf(sub(), parentIssue));
      expect(fingerprintOf(sub(), parentIssue)).not.toBe(fingerprintOf(sub({ body: 'Something else.' }), parentIssue));
      expect(fingerprintOf(sub(), parentIssue)).not.toBe(fingerprintOf(sub(), { ...parentIssue, body: 'Other background.' }));
    });
  });

  describe('whose agent logins run the job', () => {
    it("fixes the email of the person on the list who opened the issue on the job, whatever the case of their login", async () => {
      const { tracker } = fakeTracker({ 'acme/api': [issue({ author: 'klpcrap' })] });
      await scanIssues(deps(tracker));
      expect(await scenario.store.list()).toMatchObject([{ person: 'kp@acme.example' }]);
    });

    it('refuses an issue whose author is not on the list, naming no email, along with every other problem', async () => {
      const { tracker, writes } = fakeTracker({ 'acme/api': [issue({ author: 'stranger', body: 'Just do it.' })] });
      await scanIssues(deps(tracker));
      expect(await scenario.store.list()).toEqual([]);
      expect(writes[0]).toContain("@stranger is not on this AgentsAtWork's list of people");
      expect(writes[0]).toContain('agentsatwork people add <your email>');
      expect(writes[0]).toContain('must start with a ```yaml block');
      expect(writes[1]).toBe('unassign acme/api#12 klind');
    });

    it('refuses an issue whose author has no login to a tool the teampack uses, and names no email', async () => {
      await rm(join(root, 'people', 'kp@acme.example', 'claude-code', 'login'));
      const { tracker, writes } = fakeTracker({ 'acme/api': [issue()] });
      await scanIssues(deps(tracker));
      expect(await scenario.store.list()).toEqual([]);
      expect(writes[0]).toContain('@klpcrap has no claude-code login on the AgentsAtWork server');
      expect(writes[0]).not.toContain('kp@acme.example');
    });

    it('runs an issue the runtime filed as the coder on the person of the job it came from', async () => {
      const merged = await scenario.store.create({ specHash: null, repo: 'acme/api', flow: 'brownfield', autoMerge: true, approvalRequired: false, person: 'KP@acme.example' });
      await scenario.store.issueFiled({ repo: 'acme/api', check: 'flaky-tests', scope: 'a test', issueNumber: 40, jobId: merged.id });
      const { tracker } = fakeTracker({ 'acme/api': [issue({ number: 40, author: 'klind' })] });
      await scanIssues(deps(tracker));
      expect((await scenario.store.list()).find((job) => job.issueNumber === 40)).toMatchObject({ person: 'kp@acme.example' });
    });

    it('runs an issue a dashboard interview filed as the coder on the person the interview was for', async () => {
      const interviews = { personOfFiledIssue: async (repo: string, number: number) => (repo === 'acme/api' && number === 41 ? 'kp@acme.example' : null) };
      const { tracker } = fakeTracker({ 'acme/api': [issue({ number: 41, author: 'klind' })] });
      await scanIssues({ ...deps(tracker), interviews });
      expect((await scenario.store.list()).find((job) => job.issueNumber === 41)).toMatchObject({ person: 'kp@acme.example' });
    });

    it('refuses an issue a dashboard interview filed for a person no longer on the list', async () => {
      const interviews = { personOfFiledIssue: async () => 'gone@acme.example' };
      const { tracker, writes } = fakeTracker({ 'acme/api': [issue({ number: 41, author: 'klind' })] });
      await scanIssues({ ...deps(tracker), interviews });
      expect(await scenario.store.list()).toEqual([]);
      expect(writes[0]).toContain('AgentsAtWork filed this issue from an interview on its dashboard');
      expect(writes[0]).not.toContain('gone@acme.example');
    });

    it('leaves an issue the coder opened alone while the runtime has no record of filing it', async () => {
      const { tracker, writes } = fakeTracker({ 'acme/api': [issue({ author: 'klind' })] });
      await scanIssues(deps(tracker));
      expect(await scenario.store.list()).toEqual([]);
      expect(writes).toEqual([]);
    });

    it('refuses an issue filed from a job whose person is no longer on the list', async () => {
      const merged = await scenario.store.create({ specHash: null, repo: 'acme/api', flow: 'brownfield', autoMerge: true, approvalRequired: false, person: 'gone@acme.example' });
      await scenario.store.issueFiled({ repo: 'acme/api', check: 'slow-tests', scope: 'test', issueNumber: 40, jobId: merged.id });
      const { tracker, writes } = fakeTracker({ 'acme/api': [issue({ number: 40, author: 'klind' })] });
      await scanIssues(deps(tracker));
      expect(writes[0]).toContain(`AgentsAtWork filed this issue from job \`${merged.name}\``);
    });
  });

  it('writes nothing to an issue in dry run', async () => {
    const { tracker, writes } = fakeTracker({ 'acme/api': [issue(), issue({ number: 13, body: 'No block.' })] });
    await scanIssues(deps(tracker, { dryRun: true }));
    await syncIssues(deps(tracker, { dryRun: true }));
    expect(writes).toEqual([]);
    expect(await scenario.store.list()).toHaveLength(1);
  });

  it('tells the issue when the job parks, with the reason', async () => {
    const { tracker, writes } = fakeTracker({ 'acme/api': [issue()] });
    await scanIssues(deps(tracker));
    await syncIssues(deps(tracker));
    const [job] = await scenario.store.list();
    await force(job!.id, 'NeedsHuman', 'the build failed 10 times');
    await syncIssues(deps(tracker));

    expect(writes[1]).toContain('stopped and needs a person: the build failed 10 times');
  });

  it('tells the issue of a park once the job\'s work is published, with the branch, and that what people write goes to the job', async () => {
    const { tracker, writes } = fakeTracker({ 'acme/api': [issue()] });
    await scanIssues(deps(tracker));
    await syncIssues(deps(tracker));
    const [job] = await scenario.store.list();
    await scenario.store.apply(job!.id, { type: 'PreflightFailed', reason: 'the coder token expired' });

    // The publication has not run yet: the issue waits for it.
    await syncIssues(deps(tracker));
    expect(writes).toHaveLength(1);

    const publication = (await scenario.store.pendingEffects()).find((effect) => effect.spec.kind === 'publish-work')!;
    await scenario.store.effectSucceeded(publication, { published: 'https://github.com/acme/api/tree/agentsatwork/job00001-x', head: 'abc123' });

    // Nor is it told before the park is explained (decided 2026-11-21).
    await syncIssues(deps(tracker));
    expect(writes).toHaveLength(1);
    const triage = (await scenario.store.pendingEffects()).find((effect) => effect.spec.kind === 'triage')!;
    await scenario.store.effectSucceeded(triage, {
      triage: {
        headline: 'Log the coder account in again, then resume.',
        summary: 'The pipeline could not use its GitHub account: its token expired.',
        steps: [
          { kind: 'step', title: 'Renew the token', text: 'Make a new token for the coder account.' },
          { kind: 'resume', title: 'Resume', text: 'Press Resume on the job page. The job starts from the beginning (no session has cost anything yet).' },
        ],
      },
    });
    await syncIssues(deps(tracker));
    expect(writes[1]).toContain('stopped and needs a person: preflight failed: the coder token expired');
    expect(writes[1]).toContain('**Log the coder account in again, then resume.**\n\nThe pipeline could not use its GitHub account: its token expired.\n\n1. **Renew the token**. Make a new token for the coder account.\n2. **Resume**. Press Resume');
    expect(writes[1]).toContain('Its unfinished work is on the branch https://github.com/acme/api/tree/agentsatwork/job00001-x.');
    expect(writes[1]).toContain('Whatever you write on this issue or on the pull request from now on is given to the job when it resumes.');
    expect(writes[1]).not.toContain('only once someone has written');
  });

  it('after a cancel, says so, takes the coder off the open issue, and then takes the issue again once it is assigned again', async () => {
    const { tracker, writes } = fakeTracker({ 'acme/api': [issue()] });
    await scanIssues(deps(tracker));
    const [job] = await scenario.store.list();
    await force(job!.id, 'Cancelled', 'cancelled from the dashboard');

    // Not taken again while the issue has not heard of the cancel.
    await scanIssues(deps(tracker));
    expect(await scenario.store.list()).toHaveLength(1);

    await syncIssues(deps(tracker));
    expect(writes).toEqual([expect.stringContaining('was cancelled (cancelled from the dashboard). Assign @klind to this issue again'), 'unassign acme/api#12 klind']);

    // Assigned again: a new job.
    await scanIssues(deps(tracker));
    expect(await scenario.store.list()).toHaveLength(2);
  });

  it('cancels the job when its issue is closed, and says so without unassigning', async () => {
    const { tracker, states, writes } = fakeTracker({ 'acme/api': [issue()] });
    await scanIssues(deps(tracker));
    states.set(12, 'closed');
    await syncIssues(deps(tracker));

    const [job] = await scenario.store.list();
    expect(job).toMatchObject({ state: 'Cancelled' });
    expect(writes).toEqual([expect.stringMatching(/was cancelled \(.*\)\.$/)]);
  });

  it('does not cancel when the issue was closed by the merge of its pull request', async () => {
    const { tracker, states } = fakeTracker({ 'acme/api': [issue()] });
    await scanIssues(deps(tracker));
    const [job] = await scenario.store.list();
    await scenario.store.pullRequestOpened(job!.id, { repo: 'acme/api', number: 7, url: 'https://github.com/acme/api/pull/7', baseBranch: 'main', headBranch: 'agentsatwork/x', requiredChecks: ['build'] });
    states.set(12, 'closed');
    await syncIssues(deps(tracker, { forge: forgeSaying('MERGED') }));

    expect((await scenario.store.get(job!.id)).state).not.toBe('Cancelled');
  });

  it('closes the issue after the merge when GitHub did not', async () => {
    const { tracker, writes } = fakeTracker({ 'acme/api': [issue()] });
    await scanIssues(deps(tracker));
    await syncIssues(deps(tracker));
    const [job] = await scenario.store.list();
    await force(job!.id, 'Merged');
    await syncIssues(deps(tracker));
    expect(writes.at(-1)).toBe('close acme/api#12');

    // The issue has heard how the job ended: nothing more is done.
    await syncIssues(deps(tracker));
    expect(writes).toHaveLength(2);
  });

  it("shows the job's state in four groups, one label at a time, each made when first needed, and none once the job has ended", async () => {
    const { tracker, labels, made } = fakeTracker({ 'acme/api': [issue()] });
    await scanIssues(deps(tracker));
    const [job] = await scenario.store.list();
    const step = async (state: string, published = false) => {
      await scenario.db.updateTable('jobs').set({ state, published: published ? 1 : 0, ended_at: state === 'Merged' ? '2026-11-07T12:00:00Z' : null }).where('id', '=', job!.id).execute();
      // As on a pass between two looks at the issues: no question whether the issue is closed.
      await syncIssues(deps(tracker), { checkClosed: false });
      return labels.get(12);
    };

    await syncIssues(deps(tracker));
    expect(labels.get(12)).toEqual(['agentsatwork: implementing']);
    expect(await step('Implementing')).toEqual(['agentsatwork: implementing']);
    expect(await step('Reviewing')).toEqual(['agentsatwork: implementing']);
    expect(await step('AwaitingCi', true)).toEqual(['agentsatwork: in review']);
    expect(await step('FixingCi', true)).toEqual(['agentsatwork: in review']);
    expect(await step('HumanDriven', true)).toEqual(['agentsatwork: needs a person']);
    expect(await step('ReadyToMerge', true)).toEqual(['agentsatwork: merging']);
    expect(await step('Merging', true)).toEqual(['agentsatwork: merging']);
    expect(await step('Merged', true)).toEqual([]);
    // Each made once, the first time it is needed.
    expect(made).toEqual(['agentsatwork: implementing', 'agentsatwork: in review', 'agentsatwork: needs a person', 'agentsatwork: merging']);
  });

  it('takes a status label of an earlier name off the issue, and leaves the team\'s own labels', async () => {
    const { tracker, labels } = fakeTracker({ 'acme/api': [issue()] });
    labels.set(12, ['bug', 'agentsatwork: in progress', 'agentsatwork: BuildGate']);
    await scanIssues(deps(tracker));
    await syncIssues(deps(tracker));
    expect(labels.get(12)).toEqual(['bug', 'agentsatwork: implementing']);
  });

  it('leaves a status label alone that GitHub spells with other capitals, since it is the same label', async () => {
    const { tracker, labels } = fakeTracker({ 'acme/api': [issue()] });
    labels.set(12, ['bug', 'agentsatwork: Implementing']);
    const edits: string[][][] = [];
    const watched: TrackerAdapter = { ...tracker, editLabels: async (repo, n, add, remove) => (edits.push([add, remove]), tracker.editLabels(repo, n, add, remove)) };
    await scanIssues(deps(watched));
    await syncIssues(deps(watched));
    expect(labels.get(12)).toEqual(['bug', 'agentsatwork: Implementing']);
    expect(edits).toEqual([[[], []]]);
  });

  it('keeps going when one repository cannot be read', async () => {
    const { tracker } = fakeTracker({ 'acme/web': [issue()] });
    const failing: TrackerAdapter = { ...tracker, assignedIssues: async (repo) => (repo === 'acme/api' ? Promise.reject(new ForgeError('gh failed')) : tracker.assignedIssues(repo, 'klind')) };
    await scanIssues(deps(failing, { repos: ['acme/api', 'acme/web'] }));
    expect(await scenario.store.list()).toHaveLength(1);
  });

  describe('an issue with sub-issues', () => {
    const parent = issue({ number: 20, title: 'Tasks', body: `${BLOCK}\nEverything about tasks.` });

    it('is never a job: each open sub-issue in its repository is one, the coder added to it, side by side', async () => {
      const fake = fakeTracker({ 'acme/api': [parent] });
      fake.subs.set(20, [
        sub({ number: 19, title: 'List tasks', state: 'closed' }),
        sub({ number: 21 }),
        sub({ number: 22, title: 'Delete a task', assignees: ['ada', 'Klind'] }),
        sub({ number: 4, repo: 'acme/web', title: 'Show the toggle' }),
      ]);
      await scanIssues(deps(fake.tracker));
      await scanIssues(deps(fake.tracker));

      const jobs = await scenario.store.list();
      expect(jobs.map((job) => job.issueNumber).sort()).toEqual([21, 22]);
      // Only the one the coder was not on yet is assigned, once.
      expect(fake.writes).toEqual(['assign acme/api#21 klind']);
      const spec = await readFile(join(root, 'jobs', jobs.find((job) => job.issueNumber === 22)!.name, 'spec.md'), 'utf8');
      expect(spec).toContain('## What to build: #22 Delete a task');
      expect(spec).toContain('- #21 Add the toggle (being built)');
      expect(spec).toContain('- acme/web#4 Show the toggle (open)');
    });

    it('takes a sub-issue assigned on its own only through the parent', async () => {
      const own = sub({ number: 21, assignees: ['klind'] });
      const fake = fakeTracker({ 'acme/api': [own, parent] });
      fake.subs.set(20, [own]);
      await scanIssues(deps(fake.tracker));

      const jobs = await scenario.store.list();
      expect(jobs).toHaveLength(1);
      expect(await readFile(join(root, 'jobs', jobs[0]!.name, 'spec.md'), 'utf8')).toContain('## Background: the parent issue #20 Tasks');
      expect(fake.writes).toEqual([]);
    });

    it('closes the parent with a comment once every sub-issue is closed', async () => {
      const fake = fakeTracker({ 'acme/api': [parent] });
      fake.subs.set(20, [sub({ number: 21, state: 'closed' }), sub({ number: 22, state: 'closed' })]);
      await scanIssues(deps(fake.tracker));
      expect(fake.writes).toEqual(['comment acme/api#20: All sub-issues are closed.', 'close acme/api#20']);
      expect(await scenario.store.list()).toEqual([]);
    });

    it('refuses a bad sub-issue once and leaves it until the coder is assigned to it', async () => {
      const fake = fakeTracker({ 'acme/api': [issue({ number: 20, body: 'No block here.' })] });
      fake.subs.set(20, [sub()]);
      await scanIssues(deps(fake.tracker));
      await scanIssues(deps(fake.tracker));
      // Not unassigned: the coder was never on it.
      expect(fake.writes).toEqual([expect.stringContaining('comment acme/api#21: AgentsAtWork cannot take this issue:')]);

      fake.subs.set(20, [sub({ assignees: ['klind'] })]);
      await scanIssues(deps(fake.tracker));
      expect(fake.writes.slice(1)).toEqual([expect.stringContaining('comment acme/api#21: AgentsAtWork cannot take this issue:'), 'unassign acme/api#21 klind']);
    });

    it('takes a cancelled sub-issue again only once the coder is assigned to it again', async () => {
      const fake = fakeTracker({ 'acme/api': [parent] });
      fake.subs.set(20, [sub()]);
      await scanIssues(deps(fake.tracker));
      const [job] = await scenario.store.list();
      await force(job!.id, 'Cancelled', 'cancelled from the dashboard');
      await syncIssues(deps(fake.tracker));

      await scanIssues(deps(fake.tracker));
      expect(await scenario.store.list()).toHaveLength(1);
      fake.subs.set(20, [sub({ assignees: ['klind'] })]);
      await scanIssues(deps(fake.tracker));
      expect(await scenario.store.list()).toHaveLength(2);
    });

    it('does not take a sub-issue with sub-issues of its own', async () => {
      const fake = fakeTracker({ 'acme/api': [parent] });
      fake.subs.set(20, [sub()]);
      fake.subs.set(21, [sub({ number: 30 })]);
      await scanIssues(deps(fake.tracker));
      expect(await scenario.store.list()).toEqual([]);
      expect(fake.writes).toEqual([]);
    });
  });

  it('waits while an issue that blocks it is open, wherever it is', async () => {
    const fake = fakeTracker({ 'acme/api': [issue()] });
    fake.blockers.set(12, [
      { repo: 'acme/web', number: 3, state: 'open' },
      { repo: 'acme/api', number: 9, state: 'closed' },
    ]);
    await scanIssues(deps(fake.tracker));
    expect(await scenario.store.list()).toEqual([]);

    fake.blockers.set(12, [{ repo: 'acme/web', number: 3, state: 'closed' }]);
    await scanIssues(deps(fake.tracker));
    expect(await scenario.store.list()).toHaveLength(1);
  });

  describe('attachments', () => {
    const file = (name: string, url = `https://github.com/user-attachments/files/1/${name}`): Attachment => ({ name, url });

    it("files the issue's attachments, and a sub-issue's parent's, beside the spec, which lists them", async () => {
      const parent = issue({ number: 20, title: 'Tasks', body: `${BLOCK}\nEverything about tasks.` });
      const fake = fakeTracker({ 'acme/api': [parent] });
      fake.subs.set(20, [sub()]);
      fake.files.set(21, [file('screen.png', 'https://a/1')]);
      fake.files.set(20, [file('notes.md', 'https://a/2'), file('Screen.png', 'https://a/3')]);
      fake.contents.set('https://a/1', new Uint8Array([1, 2, 3]));
      fake.contents.set('https://a/2', new TextEncoder().encode('# Notes'));
      fake.contents.set('https://a/3', new Uint8Array([4]));
      await scanIssues(deps(fake.tracker));

      const [job] = await scenario.store.list();
      const dir = join(root, 'jobs', job!.name);
      expect([...(await readFile(join(dir, 'attachments', 'screen.png')))]).toEqual([1, 2, 3]);
      expect(await readFile(join(dir, 'attachments', 'notes.md'), 'utf8')).toBe('# Notes');
      // Two names alike but for case are kept apart.
      expect([...(await readFile(join(dir, 'attachments', 'Screen (2).png')))]).toEqual([4]);
      const spec = await readFile(join(dir, 'spec.md'), 'utf8');
      expect(spec).toContain('## Attachments');
      expect(spec).toContain('- `.agent/attachments/screen.png`\n- `.agent/attachments/notes.md` (from the parent issue #20)\n- `.agent/attachments/Screen (2).png` (from the parent issue #20)');
    });

    it('refuses an issue with an attachment too large or of a kind not taken, naming each', async () => {
      const fake = fakeTracker({ 'acme/api': [issue()] });
      fake.files.set(12, [file('big.png', 'https://a/1'), file('setup.exe', 'https://a/2')]);
      fake.contents.set('https://a/1', new Uint8Array(MB + 1));
      fake.contents.set('https://a/2', new Uint8Array(1));
      await scanIssues(deps(fake.tracker));

      expect(await scenario.store.list()).toEqual([]);
      expect(fake.writes[0]).toContain('- big.png is larger than 1 MB, the most a .png file may be.');
      expect(fake.writes[0]).toContain('- setup.exe is a .exe file, and a job takes only these kinds: .png, .md.');
      expect(fake.writes[1]).toBe('unassign acme/api#12 klind');
    });

    it('refuses an issue with more attachments than a job takes, or more bytes together', async () => {
      const many = fakeTracker({ 'acme/api': [issue()] });
      many.files.set(12, [file('a.md'), file('b.md'), file('c.md'), file('d.md')]);
      await scanIssues(deps(many.tracker));
      expect(many.writes[0]).toContain('- The issue has 4 attachments, and a job takes at most 3. Remove some, or put them in the repository.');

      const heavy = fakeTracker({ 'acme/api': [issue({ number: 13 })] });
      heavy.files.set(13, [file('a.png', 'https://a/1'), file('b.png', 'https://a/2'), file('c.png', 'https://a/3')]);
      for (const url of ['https://a/1', 'https://a/2', 'https://a/3']) heavy.contents.set(url, new Uint8Array(MB));
      await scanIssues(deps(heavy.tracker));
      expect(heavy.writes[0]).toContain('- c.png would take the attachments past 2 MB together, the most a job takes.');
    });

    it('leaves the issue for the next round when a download fails for now, and says nothing on it', async () => {
      const fake = fakeTracker({ 'acme/api': [issue()] });
      fake.files.set(12, [file('screen.png', 'https://a/1')]);
      fake.contents.set('https://a/1', 'fail');
      await scanIssues(deps(fake.tracker));
      expect(await scenario.store.list()).toEqual([]);
      expect(fake.writes).toEqual([]);

      fake.contents.set('https://a/1', new Uint8Array([1]));
      await scanIssues(deps(fake.tracker));
      expect(await scenario.store.list()).toHaveLength(1);
    });
  });
});
