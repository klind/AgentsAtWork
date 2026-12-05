import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ForgeError, RateLimited } from '../../../src/adapters/forge/forge.js';
import { AccountCalls, asSource } from '../../../src/adapters/forge/github/calls.js';
import { githubForge } from '../../../src/adapters/forge/github/github.js';
import type { ExecRequest, ExecResult, Executor } from '../../../src/runtime/executor/executor.js';
import { GitError, pushHead } from '../../../src/runtime/git.js';

const TOKEN = 'ghp_coder_secret';

type Reply = Partial<ExecResult> | ((request: ExecRequest) => Partial<ExecResult>);

/** A stand-in for the gh program: answers each call, in order, with what the test scripted. */
function scripted(...replies: Reply[]): { executor: Executor; calls: ExecRequest[] } {
  const calls: ExecRequest[] = [];
  const executor: Executor = {
    id: 'host',
    endLeftover: async () => false,
    async run(request) {
      calls.push(request);
      const reply = replies[calls.length - 1];
      if (reply === undefined) throw new Error(`gh was called more often than the test scripted: ${JSON.stringify(request.command)}`);
      return { exitCode: 0, ended: 'exited', stdout: '', stderr: '', durationMs: 1, ...(typeof reply === 'function' ? reply(request) : reply) };
    },
  };
  return { executor, calls };
}

const forge = (executor: Executor) => githubForge({ executor, coderToken: TOKEN, path: '/opt/homebrew/bin:/usr/bin' });
const argv = (request: ExecRequest) => ('argv' in request.command ? request.command.argv : []);

const NEW_PR = { repo: 'acme/api', baseBranch: 'develop', branch: 'agentsatwork/S-1', title: 'Add the endpoint', body: 'What and why.\n', labels: ['llm-auto-merge'] };

describe('the GitHub forge adapter', () => {
  it('hands gh the token in its environment for each command, and nothing else of the machine', async () => {
    const { executor, calls } = scripted({ stdout: '[]' });
    await forge(executor).requiredChecks('acme/api', 'main');
    expect(calls[0]!.env).toEqual({ PATH: '/opt/homebrew/bin:/usr/bin', GH_TOKEN: TOKEN, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' });
  });

  it('builds the fetch and push address with the token, for one command at a time', () => {
    expect(forge(scripted().executor).remoteUrl('acme/api')).toBe(`https://x-access-token:${TOKEN}@github.com/acme/api.git`);
  });

  it('opens a pull request with the body on standard input, and reads its number from the address', async () => {
    const { executor, calls } = scripted({ stdout: 'Creating pull request...\nhttps://github.com/acme/api/pull/42\n' });
    const pr = await forge(executor).openPullRequest(NEW_PR);

    expect(pr).toEqual({ repo: 'acme/api', number: 42, url: 'https://github.com/acme/api/pull/42' });
    expect(argv(calls[0]!)).toEqual([
      'gh', 'pr', 'create', '--repo', 'acme/api', '--base', 'develop', '--head', 'agentsatwork/S-1',
      '--title', 'Add the endpoint', '--body-file', '-', '--label', 'llm-auto-merge',
    ]);
    expect(calls[0]!.stdin).toBe('What and why.\n');
  });

  it('approves a pull request at the commit that was reviewed, with the review text on standard input', async () => {
    const { executor, calls } = scripted({ stdout: '{"id":1}' });
    await forge(executor).approvePullRequest({ repo: 'acme/api', number: 42, url: 'https://github.com/acme/api/pull/42' }, 'abc123', 'Looks right.\n');
    expect(argv(calls[0]!)).toEqual(['gh', 'api', 'repos/acme/api/pulls/42/reviews', '--method', 'POST', '-f', 'event=APPROVE', '-f', 'commit_id=abc123', '-F', 'body=@-']);
    expect(calls[0]!.stdin).toBe('Looks right.\n');
  });

  it('takes the open pull request of the branch when creating fails but one exists', async () => {
    const { executor, calls } = scripted(
      { exitCode: 1, stderr: 'a pull request for branch "agentsatwork/S-1" already exists' },
      { stdout: '[{"number":42,"url":"https://github.com/acme/api/pull/42"}]' },
    );
    expect(await forge(executor).openPullRequest(NEW_PR)).toEqual({ repo: 'acme/api', number: 42, url: 'https://github.com/acme/api/pull/42' });
    expect(argv(calls[1]!).slice(0, 3)).toEqual(['gh', 'pr', 'list']);
  });

  it('reports the failure of creating when no pull request exists, without the token', async () => {
    const { executor } = scripted({ exitCode: 1, stderr: `HTTP 401: Bad credentials (${TOKEN})` }, { stdout: '[]' });
    const failed = forge(executor).openPullRequest(NEW_PR);
    await expect(failed).rejects.toThrow(ForgeError);
    await expect(forge(scripted({ exitCode: 1, stderr: `Bad credentials (${TOKEN})` }, { stdout: '[]' }).executor).openPullRequest(NEW_PR)).rejects.toThrow(
      'Bad credentials (<token>)',
    );
  });

  it('reads a pull request: state, labels, checks of both kinds, conflicts, auto-merge', async () => {
    const view = {
      state: 'OPEN',
      headRefOid: 'abc123',
      mergeable: 'CONFLICTING',
      autoMergeRequest: { enabledAt: '2026-10-03T12:00:00Z' },
      labels: [{ name: 'llm-auto-merge' }],
      statusCheckRollup: [
        { name: 'build', conclusion: 'SUCCESS', detailsUrl: 'https://github.com/acme/api/actions/runs/7' },
        { name: 'test', conclusion: '', status: 'IN_PROGRESS' },
        { context: 'ci/legacy', state: 'FAILURE', targetUrl: 'https://ci.example/9' },
      ],
    };
    const { executor, calls } = scripted({ stdout: JSON.stringify(view) });
    const status = await forge(executor).status({ repo: 'acme/api', number: 42, url: 'https://github.com/acme/api/pull/42' });

    expect(status).toEqual({
      state: 'OPEN',
      headSha: 'abc123',
      labels: ['llm-auto-merge'],
      checks: [
        { name: 'build', status: 'SUCCESS', link: 'https://github.com/acme/api/actions/runs/7' },
        { name: 'test', status: 'PENDING' },
        { name: 'ci/legacy', status: 'FAILURE', link: 'https://ci.example/9' },
      ],
      mergeable: 'CONFLICTING',
      autoMergeEnabled: true,
    });
    expect(argv(calls[0]!).slice(0, 6)).toEqual(['gh', 'pr', 'view', '42', '--repo', 'acme/api']);
  });

  it('refuses a pull request state it does not know, and output that is not JSON', async () => {
    const pr = { repo: 'acme/api', number: 42, url: '' };
    await expect(forge(scripted({ stdout: '{"state":"DRAFTED"}' }).executor).status(pr)).rejects.toThrow('a state this version does not know: DRAFTED');
    await expect(forge(scripted({ stdout: 'oops' }).executor).status(pr)).rejects.toThrow('not JSON');
  });

  it('collects the required checks of every ruleset on the base branch, each once', async () => {
    const rules = [
      { type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'build' }, { context: 'test' }] } },
      { type: 'pull_request', parameters: {} },
      { type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'test' }, { context: ' ' }] } },
    ];
    const { executor, calls } = scripted({ stdout: JSON.stringify(rules) });
    expect(await forge(executor).requiredChecks('acme/api', 'release/1.0')).toEqual(['build', 'test']);
    expect(argv(calls[0]!)).toEqual(['gh', 'api', 'repos/acme/api/rules/branches/release%2F1.0']);
  });

  it('answers no required checks when the rules name none, and fails when gh fails', async () => {
    expect(await forge(scripted({ stdout: '[]' }).executor).requiredChecks('acme/api', 'main')).toEqual([]);
    await expect(forge(scripted({ exitCode: 1, stderr: 'HTTP 404: Not Found' }).executor).requiredChecks('acme/api', 'main')).rejects.toThrow(
      'gh api repos/acme/api/rules/branches/main failed: HTTP 404: Not Found',
    );
  });

  it('answers what doctor asks: whose token it is, what a repository allows, a file on a branch, a label', async () => {
    const repository = { default_branch: 'main', allow_auto_merge: true, permissions: { pull: true, push: true } };
    const { executor, calls } = scripted(
      { stdout: '{"login": "coder-bot", "id": 42}' },
      { stdout: JSON.stringify(repository) },
      { stdout: 'stack: node\n' },
      { stdout: '{"name": "llm-auto-merge"}' },
    );
    const github = forge(executor);

    expect(await github.identity()).toEqual({ login: 'coder-bot', id: 42 });
    expect(await github.repository('acme/api')).toEqual({ defaultBranch: 'main', canPush: true, autoMergeAllowed: true });
    expect(await github.fileOnBranch('acme/api', 'release/1', '.agentsatwork.yml')).toBe('stack: node\n');
    expect(await github.hasLabel('acme/api', 'llm-auto-merge')).toBe(true);
    expect(calls.map(argv)).toEqual([
      ['gh', 'api', 'user'],
      ['gh', 'api', 'repos/acme/api'],
      ['gh', 'api', 'repos/acme/api/contents/.agentsatwork.yml?ref=release%2F1', '-H', 'Accept: application/vnd.github.raw+json'],
      ['gh', 'api', 'repos/acme/api/labels/llm-auto-merge'],
    ]);
  });

  it('tells a thing that is not there from a refusal, and leaves out what the code host does not say', async () => {
    const missing = { exitCode: 1, stderr: 'gh: Not Found (HTTP 404)' };
    expect(await forge(scripted(missing).executor).fileOnBranch('acme/api', 'main', '.agentsatwork.yml')).toBeNull();
    expect(await forge(scripted(missing).executor).hasLabel('acme/api', 'llm-auto-merge')).toBe(false);

    const refused = { exitCode: 1, stderr: 'gh: Bad credentials (HTTP 401)' };
    await expect(forge(scripted(refused).executor).identity()).rejects.toThrow(ForgeError);
    await expect(forge(scripted(refused).executor).hasLabel('acme/api', 'x')).rejects.toThrow('HTTP 401');

    // A token that only reads is not shown the merge settings.
    const readOnly = { stdout: '{"default_branch": "main", "permissions": {"pull": true, "push": false}}' };
    expect(await forge(scripted(readOnly).executor).repository('acme/api')).toEqual({ defaultBranch: 'main', canPush: false });
  });

  it('tells a branch with a merge queue from one that takes auto-merge, and picks the method squash first', async () => {
    const queue = scripted({ stdout: JSON.stringify([{ type: 'required_status_checks' }, { type: 'merge_queue', parameters: {} }]) });
    expect(await forge(queue.executor).mergeWay('acme/api', 'release/1')).toEqual({ kind: 'queue' });
    expect(queue.calls.map(argv)).toEqual([['gh', 'api', 'repos/acme/api/rules/branches/release%2F1']]);

    const both = scripted({ stdout: '[]' }, { stdout: '{"allow_squash_merge": true, "allow_merge_commit": true, "allow_rebase_merge": true}' });
    expect(await forge(both.executor).mergeWay('acme/api', 'main')).toEqual({ kind: 'auto', method: 'squash' });
    expect(both.calls.map(argv)[1]).toEqual(['gh', 'api', 'repos/acme/api']);
    const merge = scripted({ stdout: '[]' }, { stdout: '{"allow_squash_merge": false, "allow_merge_commit": true}' });
    expect(await forge(merge.executor).mergeWay('acme/api', 'main')).toEqual({ kind: 'auto', method: 'merge' });

    // No assumed method when the repository does not say.
    const silent = scripted({ stdout: '[]' }, { stdout: '{"default_branch": "main"}' });
    await expect(forge(silent.executor).mergeWay('acme/api', 'main')).rejects.toThrow('does not say which merge methods the repository allows');
  });

  it('reads the changed files, comments, and hands the merge over by auto-merge or the merge queue', async () => {
    const pr = { repo: 'acme/api', number: 7, url: 'https://github.com/acme/api/pull/7' };
    const { executor, calls } = scripted(
      { stdout: 'src/a.ts\n.github/workflows/ci.yml\n' },
      { stdout: '' },
      { stdout: '' },
      { stdout: '{"id": "PR_kwDO"}' },
      { stdout: '{"data": {"enqueuePullRequest": {}}}' },
      { stdout: '{"data": {"repository": {"pullRequest": {"isInMergeQueue": true}}}}' },
    );
    const github = forge(executor);

    expect(await github.changedFiles(pr)).toEqual(['src/a.ts', '.github/workflows/ci.yml']);
    await github.comment(pr, 'A person merges this.\n');
    await github.enableAutoMerge(pr, 'squash');
    await github.enqueue(pr);
    expect(await github.inMergeQueue(pr)).toBe(true);
    expect(calls.map(argv)).toEqual([
      ['gh', 'api', 'repos/acme/api/pulls/7/files', '--paginate', '--jq', '.[].filename'],
      ['gh', 'pr', 'comment', '7', '--repo', 'acme/api', '--body-file', '-'],
      ['gh', 'pr', 'merge', '7', '--repo', 'acme/api', '--squash', '--auto'],
      ['gh', 'pr', 'view', '7', '--repo', 'acme/api', '--json', 'id'],
      ['gh', 'api', 'graphql', '-f', expect.stringContaining('enqueuePullRequest(input: {pullRequestId: $id})'), '-f', 'id=PR_kwDO'],
      ['gh', 'api', 'graphql', '-f', expect.stringContaining('isInMergeQueue'), '-F', 'owner=acme', '-F', 'name=api', '-F', 'number=7'],
    ]);
    expect(calls[1]!.stdin).toBe('A person merges this.\n');
  });

  it('leaves a pull request in the queue that is in it already, and does not guess whether one is', async () => {
    const pr = { repo: 'acme/api', number: 7, url: 'https://github.com/acme/api/pull/7' };
    const already = scripted({ stdout: '{"id": "PR_kwDO"}' }, { exitCode: 1, stderr: 'gh: Pull request is already in the merge queue' });
    await forge(already.executor).enqueue(pr);
    const refused = scripted({ stdout: '{"id": "PR_kwDO"}' }, { exitCode: 1, stderr: 'gh: Required status checks are expected' });
    await expect(forge(refused.executor).enqueue(pr)).rejects.toThrow('Required status checks');

    const silent = scripted({ stdout: '{"data": {"repository": {"pullRequest": {}}}}' });
    await expect(forge(silent.executor).inMergeQueue(pr)).rejects.toThrow('did not say whether pull request 7 is in the merge queue');
  });

  it("reads every page of a pull request's reviews with their line comments, and leaves out a comment on no line", async () => {
    const pr = { repo: 'acme/api', number: 7, url: 'https://github.com/acme/api/pull/7' };
    const comments = [
      [
        { id: 50, pull_request_review_id: 5, path: 'src/a.ts', line: 3, body: 'Unclear name.' },
        // On a line that has changed since.
        { id: 51, pull_request_review_id: 5, path: 'src/a.ts', line: null, body: 'Old.' },
      ],
      [{ id: 60, pull_request_review_id: 6, path: 'src/b.ts', line: 9, body: 'Still?', in_reply_to_id: 52 }],
    ];
    const reviews = [
      [{ id: 5, state: 'CHANGES_REQUESTED', user: { login: 'alice' }, body: 'Please rename.' }],
      [
        { id: 6, state: 'COMMENTED', user: { login: 'bob' }, body: '' },
        { id: 7, state: 'APPROVED', user: null, body: null },
      ],
    ];
    const { executor, calls } = scripted({ stdout: JSON.stringify(comments) }, { stdout: JSON.stringify(reviews) });

    expect(await forge(executor).reviews(pr)).toEqual([
      { id: 5, state: 'CHANGES_REQUESTED', author: 'alice', body: 'Please rename.', comments: [{ id: 50, thread: 50, path: 'src/a.ts', line: 3, body: 'Unclear name.' }] },
      { id: 6, state: 'COMMENTED', author: 'bob', body: '', comments: [{ id: 60, thread: 52, path: 'src/b.ts', line: 9, body: 'Still?' }] },
      { id: 7, state: 'APPROVED', author: '', body: '', comments: [] },
    ]);
    expect(calls.map(argv)).toEqual([
      ['gh', 'api', 'repos/acme/api/pulls/7/comments', '--paginate', '--slurp'],
      ['gh', 'api', 'repos/acme/api/pulls/7/reviews', '--paginate', '--slurp'],
    ]);
  });

  it('reads what was written on a pull request after a moment: comments, review texts, and line comments, oldest first', async () => {
    const pr = { repo: 'acme/api', number: 7, url: 'https://github.com/acme/api/pull/7' };
    const since = new Date('2026-11-21T10:00:00Z');
    const reviews = [
      [
        { id: 5, state: 'CHANGES_REQUESTED', user: { login: 'alice', type: 'User' }, body: 'Before.', submitted_at: '2026-11-21T09:00:00Z' },
        { id: 6, state: 'CHANGES_REQUESTED', user: { login: 'alice', type: 'User' }, body: 'Rename it.', submitted_at: '2026-11-21T10:05:00Z' },
        // Says what it says in its line comments.
        { id: 7, state: 'COMMENTED', user: { login: 'bob', type: 'User' }, body: '', submitted_at: '2026-11-21T10:06:00Z' },
      ],
    ];
    const lines = [[{ id: 70, path: 'src/a.ts', line: 3, body: 'This one.', user: { login: 'bob', type: 'User' }, created_at: '2026-11-21T10:06:00Z' }]];
    const comments = [
      [
        // Edited after the moment, written before it.
        { id: 80, body: 'Old.', user: { login: 'carol', type: 'User' }, created_at: '2026-11-21T08:00:00Z' },
        { id: 81, body: 'Use the flag.', user: { login: 'carol', type: 'User' }, created_at: '2026-11-21T10:01:00Z' },
        { id: 82, body: 'Coverage 80%.', user: { login: 'codecov', type: 'Bot' }, created_at: '2026-11-21T10:02:00Z' },
      ],
    ];
    const { executor, calls } = scripted({ stdout: JSON.stringify(reviews) }, { stdout: JSON.stringify(lines) }, { stdout: JSON.stringify(comments) });

    expect(await forge(executor).writtenSince(pr, since)).toEqual([
      { author: 'carol', bot: false, at: '2026-11-21T10:01:00Z', where: 'a comment', body: 'Use the flag.' },
      { author: 'codecov', bot: true, at: '2026-11-21T10:02:00Z', where: 'a comment', body: 'Coverage 80%.' },
      { author: 'alice', bot: false, at: '2026-11-21T10:05:00Z', where: 'a review (changes requested)', body: 'Rename it.' },
      { author: 'bob', bot: false, at: '2026-11-21T10:06:00Z', where: 'a comment on src/a.ts line 3', body: 'This one.' },
    ]);
    expect(calls.map(argv)).toEqual([
      ['gh', 'api', 'repos/acme/api/pulls/7/reviews', '--paginate', '--slurp'],
      ['gh', 'api', 'repos/acme/api/pulls/7/comments?since=2026-11-21T10:00:00.000Z', '--paginate', '--slurp'],
      ['gh', 'api', 'repos/acme/api/issues/7/comments?since=2026-11-21T10:00:00.000Z', '--paginate', '--slurp'],
    ]);
  });

  it('reads a pull request\'s title and description, and names where a branch is seen', async () => {
    const { executor, calls } = scripted({ stdout: JSON.stringify({ title: 'Add it', body: 'Why.' }) });
    const adapter = forge(executor);
    expect(await adapter.pullRequestText({ repo: 'acme/api', number: 7, url: '' })).toEqual({ title: 'Add it', body: 'Why.' });
    expect(argv(calls[0]!)).toEqual(['gh', 'pr', 'view', '7', '--repo', 'acme/api', '--json', 'title,body']);
    expect(adapter.branchUrl('acme/api', 'agentsatwork/job1-add')).toBe('https://github.com/acme/api/tree/agentsatwork/job1-add');
  });

  it("edits a pull request's title and description through the REST API, as JSON on standard input, and does nothing with nothing to change", async () => {
    const { executor, calls } = scripted({});
    const adapter = forge(executor);
    await adapter.editPullRequest({ repo: 'acme/api', number: 7, url: '' }, { body: '<!-- agentsatwork -->\n@x "y"\n<!-- /agentsatwork -->\n' });
    await adapter.editPullRequest({ repo: 'acme/api', number: 7, url: '' }, {});
    expect(calls.map(argv)).toEqual([['gh', 'api', 'repos/acme/api/pulls/7', '--method', 'PATCH', '--input', '-']]);
    expect(JSON.parse(calls[0]!.stdin!)).toEqual({ body: '<!-- agentsatwork -->\n@x "y"\n<!-- /agentsatwork -->\n' });
  });

  it('replies in a thread', async () => {
    const pr = { repo: 'acme/api', number: 7, url: 'https://github.com/acme/api/pull/7' };
    const { executor, calls } = scripted({ stdout: '{}' });
    const github = forge(executor);

    await github.replyToReviewComment(pr, 50, 'The spec says so.\n');
    expect(calls.map(argv)).toEqual([['gh', 'api', 'repos/acme/api/pulls/7/comments/50/replies', '--method', 'POST', '-F', 'body=@-']]);
    expect(calls[0]!.stdin).toBe('The spec says so.\n');
  });

  it('asks for the collaborators to see whether the token is let in beyond what anyone may read', async () => {
    const admitted = scripted({ stdout: '[]' });
    await forge(admitted.executor).admitted('acme/api');
    expect(admitted.calls.map(argv)).toEqual([['gh', 'api', 'repos/acme/api/collaborators?per_page=1']]);

    const pending = { exitCode: 1, stderr: 'gh: Resource not accessible by personal access token (HTTP 403)' };
    await expect(forge(scripted(pending).executor).admitted('acme/api')).rejects.toThrow('HTTP 403');
  });

  it("fetches the failed steps of a failed check's job, the whole log of a cancelled one, and nothing for a check without a run", async () => {
    const { executor, calls } = scripted({ stdout: 'build\tRun npm test\tnot ok 3 - renames a task\n' }, { stdout: 'e2e\tRun\tstarted\n' }, { stdout: 'lint\tRun\tfailed\n' });
    const github = forge(executor);
    const failed = { name: 'build', status: 'FAILURE', link: 'https://github.com/acme/api/actions/runs/1234567/job/89' };

    // The job's log can be read once the job has ended, while the run's other jobs may still go on.
    expect(await github.failedCheckLog('acme/api', failed)).toBe('build\tRun npm test\tnot ok 3 - renames a task\n');
    expect(argv(calls[0]!)).toEqual(['gh', 'run', 'view', '--job', '89', '--repo', 'acme/api', '--log-failed']);
    // A cancelled job's steps did not fail: only its whole log shows where it stopped.
    await github.failedCheckLog('acme/api', { name: 'e2e', status: 'CANCELLED', link: 'https://github.com/acme/api/actions/runs/1234567/job/90' });
    expect(argv(calls[1]!)).toEqual(['gh', 'run', 'view', '--job', '90', '--repo', 'acme/api', '--log']);
    // A link to the run alone reads the run.
    await github.failedCheckLog('acme/api', { name: 'lint', status: 'FAILURE', link: 'https://github.com/acme/api/actions/runs/1234567' });
    expect(argv(calls[2]!)).toEqual(['gh', 'run', 'view', '1234567', '--repo', 'acme/api', '--log-failed']);
    // A status another service reports links elsewhere, or nowhere: gh is not asked.
    expect(await github.failedCheckLog('acme/api', { name: 'codecov/patch', status: 'FAILURE', link: 'https://codecov.io/gh/acme/api' })).toBeNull();
    expect(await github.failedCheckLog('acme/api', { name: 'legacy', status: 'ERROR' })).toBeNull();
    expect(calls).toHaveLength(3);
  });

  it('makes a call again after a passing failure on the code host, up to three more times, and never after a refusal for a reason', async () => {
    const pauses: number[] = [];
    const sleep = async (ms: number) => void pauses.push(ms);
    const bad = { exitCode: 1, stderr: 'gh: HTTP 502: Bad Gateway (https://api.github.com/graphql)' };

    const recovered = scripted(bad, { exitCode: 1, stderr: 'stream error: stream ID 7; INTERNAL_ERROR' }, { stdout: '[]' });
    await githubForge({ executor: recovered.executor, coderToken: TOKEN, path: '', sleep }).requiredChecks('acme/api', 'main');
    expect(recovered.calls).toHaveLength(3);
    expect(pauses).toEqual([1_000, 3_000]);

    pauses.length = 0;
    const down = scripted(bad, bad, bad, bad);
    await expect(githubForge({ executor: down.executor, coderToken: TOKEN, path: '', sleep }).requiredChecks('acme/api', 'main')).rejects.toThrow('HTTP 502');
    expect(down.calls).toHaveLength(4);
    expect(pauses).toEqual([1_000, 3_000, 6_000]);

    const refused = scripted({ exitCode: 1, stderr: 'gh: Validation Failed (HTTP 422)' });
    await expect(githubForge({ executor: refused.executor, coderToken: TOKEN, path: '', sleep }).requiredChecks('acme/api', 'main')).rejects.toThrow('HTTP 422');
    expect(refused.calls).toHaveLength(1);
  });

  it('waits out a rate limit for every adapter of the account: no call is made until it ends', async () => {
    let now = new Date('2026-11-21T10:00:00Z');
    const calls = new AccountCalls('acme-coder', () => now);
    const reset = Date.parse('2026-11-21T10:40:00Z') / 1000;
    const limited = scripted(
      { exitCode: 1, stderr: 'GraphQL: API rate limit exceeded for user ID 123.' },
      { stdout: JSON.stringify({ resources: { core: { remaining: 4000, reset: reset - 100 }, graphql: { remaining: 0, reset } } }) },
      { stdout: '[]' },
    );
    const github = githubForge({ executor: limited.executor, coderToken: TOKEN, path: '', calls });

    const met = await github.requiredChecks('acme/api', 'main').catch((error: unknown) => error);
    expect(met).toBeInstanceOf(RateLimited);
    expect((met as RateLimited).until.toISOString()).toBe('2026-11-21T10:40:00.000Z');
    expect(calls.waiting()).toEqual({ account: 'acme-coder', limit: 'hourly', until: new Date('2026-11-21T10:40:00Z') });
    // Another adapter of the same token, the tracker for one, is refused without calling.
    await expect(githubForge({ executor: limited.executor, coderToken: TOKEN, path: '', calls }).requiredChecks('acme/api', 'main')).rejects.toThrow('lasts until 2026-11-21T10:40:00.000Z');
    expect(limited.calls).toHaveLength(2);

    now = new Date('2026-11-21T10:40:01Z');
    expect(calls.waiting()).toBeNull();
    await github.requiredChecks('acme/api', 'main');
    expect(limited.calls).toHaveLength(3);
    // Counted: the call that met the limit and the one after it. Not the refused one, which never
    // reached the code host, nor the reading of the limit.
    expect(calls.takeCounts()).toEqual({ other: 2 });
  });

  it('waits a minute out for a secondary rate limit, which names no end', async () => {
    const calls = new AccountCalls('acme-coder');
    const { executor } = scripted({ exitCode: 1, stderr: 'gh: You have exceeded a secondary rate limit. Please wait a few minutes before you try again. (HTTP 403)' });
    const before = Date.now();
    const met = (await githubForge({ executor, coderToken: TOKEN, path: '', calls }).requiredChecks('acme/api', 'main').catch((error: unknown) => error)) as RateLimited;
    expect(met).toBeInstanceOf(RateLimited);
    expect(met.until.getTime() - before).toBeGreaterThanOrEqual(60_000);
    expect(calls.waiting()?.limit).toBe('secondary');
  });

  it('counts each call under the part of the runtime that made it', async () => {
    const calls = new AccountCalls('acme-coder');
    const { executor } = scripted({ stdout: '[]' }, { stdout: '[]' }, { stdout: '[]' });
    const github = githubForge({ executor, coderToken: TOKEN, path: '', calls });
    await asSource('poller', async () => {
      await github.requiredChecks('acme/api', 'main');
      await github.requiredChecks('acme/api', 'main');
    });
    await asSource('effect push', () => github.requiredChecks('acme/api', 'main'));
    expect(calls.takeCounts()).toEqual({ 'effect push': 1, poller: 2 });
    expect(calls.takeCounts()).toEqual({});
  });

  it('says so when gh ran out of time', async () => {
    const { executor } = scripted({ exitCode: null, ended: 'timeout' });
    await expect(forge(executor).requiredChecks('acme/api', 'main')).rejects.toThrow('no output (timeout, exit code null)');
  });
});

describe('reading CI runs for the checks after a merge', () => {
  const PR = { repo: 'acme/api', number: 42, url: 'https://github.com/acme/api/pull/42' };

  it('reads the merge commit, or none while GitHub names none, and the times of the commits, oldest first', async () => {
    const { executor, calls } = scripted(
      { stdout: '{"mergeCommit":{"oid":"abc123"}}' },
      { stdout: '{"mergeCommit":null}' },
      { stdout: JSON.stringify([[{ commit: { committer: { date: '2026-11-21T10:30:00Z' } } }], [{ commit: { committer: { date: '2026-11-21T10:00:00Z' } } }, { commit: {} }]]) },
    );
    const ci = forge(executor).ci!;
    expect(await ci.mergeCommit(PR)).toBe('abc123');
    expect(await ci.mergeCommit(PR)).toBeNull();
    expect(await ci.commitTimes(PR)).toEqual(['2026-11-21T10:00:00Z', '2026-11-21T10:30:00Z']);
    expect(argv(calls[0]!)).toEqual(['gh', 'pr', 'view', '42', '--repo', 'acme/api', '--json', 'mergeCommit']);
    expect(argv(calls[2]!)).toEqual(['gh', 'api', 'repos/acme/api/pulls/42/commits?per_page=100', '--paginate', '--slurp']);
  });

  it('asks for the runs the filter names, and reads each with its attempt', async () => {
    const run = { id: 7, name: 'ci', event: 'push', head_branch: 'main', head_sha: 'abc', run_attempt: 2, status: 'completed', conclusion: 'failure', created_at: '2026-11-21T10:00:00Z', html_url: 'https://github.com/acme/api/actions/runs/7' };
    const { executor, calls } = scripted({ stdout: JSON.stringify({ workflow_runs: [run, { id: 'not a number' }, { ...run, id: 8 }] }) });
    const runs = await forge(executor).ci!.runs('acme/api', { branch: 'main', event: 'push', headSha: 'abc', since: '2026-11-21T09:30:00Z', limit: 1 });
    expect(runs).toEqual([{ id: 7, workflow: 'ci', event: 'push', headBranch: 'main', headSha: 'abc', attempt: 2, status: 'completed', conclusion: 'failure', createdAt: '2026-11-21T10:00:00Z', url: 'https://github.com/acme/api/actions/runs/7' }]);
    expect(argv(calls[0]!)).toEqual(['gh', 'api', 'repos/acme/api/actions/runs?per_page=1&branch=main&event=push&head_sha=abc&created=%3E%3D2026-11-21T09%3A30%3A00Z']);
  });

  it("reads an attempt's jobs over every page with their steps, a job's log, and whether a commit holds another", async () => {
    const job = (id: number) => ({ id, name: `job ${id}`, status: 'completed', conclusion: null, html_url: `u${id}`, steps: [{ name: 'Test', conclusion: 'success', started_at: 's', completed_at: 'c' }, 'junk'] });
    const { executor, calls } = scripted(
      { stdout: JSON.stringify([{ total_count: 2, jobs: [job(1)] }, { total_count: 2, jobs: [job(2)] }]) },
      { stdout: 'the log\n' },
      { stdout: '{"status":"ahead"}' },
      { stdout: '{"status":"diverged"}' },
    );
    const ci = forge(executor).ci!;
    const jobs = await ci.jobs('acme/api', 7, 2);
    expect(jobs.map((one) => one.id)).toEqual([1, 2]);
    expect(jobs[0]).toEqual({ id: 1, name: 'job 1', status: 'completed', conclusion: null, url: 'u1', steps: [{ name: 'Test', conclusion: 'success', startedAt: 's', completedAt: 'c' }] });
    expect(await ci.jobLog('acme/api', 1)).toBe('the log\n');
    expect(await ci.contains('acme/api', 'abc', 'def')).toBe(true);
    expect(await ci.contains('acme/api', 'abc', 'xyz')).toBe(false);
    expect(calls.map(argv)).toEqual([
      ['gh', 'api', 'repos/acme/api/actions/runs/7/attempts/2/jobs?per_page=100', '--paginate', '--slurp'],
      ['gh', 'api', 'repos/acme/api/actions/jobs/1/logs'],
      ['gh', 'api', 'repos/acme/api/compare/abc...def'],
      ['gh', 'api', 'repos/acme/api/compare/abc...xyz'],
    ]);
  });
});

describe('pushing a branch', () => {
  function run(cwd: string, ...args: string[]): string {
    return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd, encoding: 'utf8' }).trim();
  }

  function repositories(): { remote: string; work: string } {
    const temp = realpathSync(mkdtempSync(join(tmpdir(), 'agentsatwork-push-')));
    const remote = join(temp, 'remote.git');
    const work = join(temp, 'work');
    mkdirSync(remote);
    mkdirSync(work);
    run(remote, 'init', '--quiet', '--bare');
    run(work, 'init', '--quiet', '-b', 'agentsatwork/S-1');
    writeFileSync(join(work, 'app.ts'), 'export {};\n');
    run(work, 'add', '--all');
    run(work, 'commit', '--quiet', '-m', 'first');
    return { remote, work };
  }

  it("puts the worktree's HEAD on the job's branch", async () => {
    const { remote, work } = repositories();
    await pushHead(work, remote, 'agentsatwork/S-1');
    expect(run(remote, 'rev-parse', 'refs/heads/agentsatwork/S-1')).toBe(run(work, 'rev-parse', 'HEAD'));
  });

  it('never forces: a branch that moved on the other side is refused, and the address stays out of the message', async () => {
    const { remote, work } = repositories();
    await pushHead(work, remote, 'agentsatwork/S-1');
    run(work, 'commit', '--quiet', '--amend', '-m', 'rewritten');

    const refused = pushHead(work, remote, 'agentsatwork/S-1');
    await expect(refused).rejects.toThrow(GitError);
    await expect(refused).rejects.not.toThrow(remote);
  });

  it('replaces a rewritten branch with a lease while the other side is where the lease says', async () => {
    const { remote, work } = repositories();
    await pushHead(work, remote, 'agentsatwork/S-1');
    const stood = run(work, 'rev-parse', 'HEAD');
    run(work, 'commit', '--quiet', '--amend', '-m', 'rebased');

    await pushHead(work, remote, 'agentsatwork/S-1', { expected: stood });
    expect(run(remote, 'rev-parse', 'refs/heads/agentsatwork/S-1')).toBe(run(work, 'rev-parse', 'HEAD'));
  });

  it('refuses a lease when someone pushed to the branch since, and when a branch that was not there now is', async () => {
    const { remote, work } = repositories();
    await pushHead(work, remote, 'agentsatwork/S-1');
    const stood = run(work, 'rev-parse', 'HEAD');
    // A person's commit lands on the branch on the code host.
    run(work, 'commit', '--quiet', '--allow-empty', '-m', 'person');
    await pushHead(work, remote, 'agentsatwork/S-1');
    const person = run(work, 'rev-parse', 'HEAD');
    run(work, 'reset', '--quiet', '--hard', stood);
    run(work, 'commit', '--quiet', '--amend', '-m', 'rebased');

    await expect(pushHead(work, remote, 'agentsatwork/S-1', { expected: stood })).rejects.toThrow(GitError);
    await expect(pushHead(work, remote, 'agentsatwork/S-1', { expected: null })).rejects.toThrow(GitError);
    expect(run(remote, 'rev-parse', 'refs/heads/agentsatwork/S-1')).toBe(person);
  });
});

describe('the calls that take over a labeled pull request', () => {
  const ref = { repo: 'acme/api', number: 7, url: 'https://github.com/acme/api/pull/7' };

  it('lists the open pull requests with the label, oldest first, with their branches and whether each is a fork or a draft', async () => {
    const listed = [
      { number: 9, url: 'u9', title: 'B', body: '', author: { login: 'dana' }, headRefName: 'b', baseRefName: 'main', headRefOid: 'f'.repeat(40), isCrossRepository: true, isDraft: false },
      { number: 7, url: 'u7', title: 'A', body: 'why', author: { login: 'kp' }, headRefName: 'a', baseRefName: 'main', headRefOid: 'e'.repeat(40), isCrossRepository: false, isDraft: true },
    ];
    const { executor, calls } = scripted({ stdout: JSON.stringify(listed) });
    const found = await forge(executor).takeOver!.labeledPullRequests('acme/api', 'llm-auto-merge');
    expect(argv(calls[0]!)).toEqual([
      'gh', 'pr', 'list', '--repo', 'acme/api', '--label', 'llm-auto-merge', '--state', 'open', '--limit', '1000',
      '--json', 'number,url,title,body,author,headRefName,baseRefName,headRefOid,isCrossRepository,isDraft',
    ]);
    expect(found).toEqual([
      { number: 7, url: 'u7', title: 'A', body: 'why', author: 'kp', headBranch: 'a', baseBranch: 'main', headSha: 'e'.repeat(40), fromFork: false, draft: true },
      { number: 9, url: 'u9', title: 'B', body: '', author: 'dana', headBranch: 'b', baseBranch: 'main', headSha: 'f'.repeat(40), fromFork: true, draft: false },
    ]);
  });

  it('names who added the label the last time, and that event, in any case of its name', async () => {
    const events = [
      [
        { id: 1, event: 'labeled', label: { name: 'llm-auto-merge' }, actor: { login: 'dana' } },
        { id: 2, event: 'unlabeled', label: { name: 'llm-auto-merge' }, actor: { login: 'dana' } },
        { id: 3, event: 'labeled', label: { name: 'bug' }, actor: { login: 'sam' } },
      ],
      [{ id: 4, event: 'labeled', label: { name: 'LLM-Auto-Merge' }, actor: { login: 'kp' } }],
    ];
    const { executor, calls } = scripted({ stdout: JSON.stringify(events) }, { stdout: '[[]]' });
    expect(await forge(executor).takeOver!.labelAddedBy(ref, 'llm-auto-merge')).toEqual({ login: 'kp', event: '4' });
    expect(argv(calls[0]!)).toEqual(['gh', 'api', 'repos/acme/api/issues/7/events?per_page=100', '--paginate', '--slurp']);
    expect(await forge(executor).takeOver!.labelAddedBy(ref, 'llm-auto-merge')).toBeNull();
  });

  it('reads the issues the pull request closes, each with its text', async () => {
    const { executor } = scripted(
      { stdout: JSON.stringify({ closingIssuesReferences: [{ url: 'https://github.com/acme/api/issues/3' }, { url: 'https://github.com/acme/web/issues/5' }] }) },
      { stdout: JSON.stringify({ title: 'Health', body: 'Needed.' }) },
      { stdout: JSON.stringify({ title: 'Web', body: null }) },
    );
    expect(await forge(executor).takeOver!.closingIssues(ref)).toEqual([
      { repo: 'acme/api', number: 3, title: 'Health', body: 'Needed.' },
      { repo: 'acme/web', number: 5, title: 'Web', body: '' },
    ]);
  });

  it('adds labels in one call and takes each off in its own, a label gone already being fine', async () => {
    const { executor, calls } = scripted({}, { exitCode: 1, stderr: 'gh: Not Found (HTTP 404)' }, {});
    await forge(executor).takeOver!.editLabels(ref, ['agentsatwork: in review'], ['agentsatwork: implementing', 'agentsatwork: merging']);
    expect(argv(calls[0]!)).toEqual(['gh', 'api', 'repos/acme/api/issues/7/labels', '--method', 'POST', '--input', '-']);
    expect(calls[0]!.stdin).toBe('{"labels":["agentsatwork: in review"]}');
    expect(argv(calls[1]!)).toEqual(['gh', 'api', 'repos/acme/api/issues/7/labels/agentsatwork%3A%20implementing', '--method', 'DELETE']);
    expect(calls).toHaveLength(3);
  });
});
