import { describe, expect, it } from 'vitest';
import { ForgeError } from '../../../src/adapters/forge/forge.js';
import { githubTracker } from '../../../src/adapters/tracker/github/github.js';
import type { ExecRequest, ExecResult, Executor } from '../../../src/runtime/executor/executor.js';

const TOKEN = 'ghp_coder_secret';

/** A stand-in for the gh program: answers each call, in order, with what the test scripted. */
function scripted(...replies: Partial<ExecResult>[]): { executor: Executor; calls: ExecRequest[] } {
  const calls: ExecRequest[] = [];
  const executor: Executor = {
    id: 'host',
    endLeftover: async () => false,
    async run(request) {
      calls.push(request);
      const reply = replies[calls.length - 1];
      if (reply === undefined) throw new Error('gh was called more often than the test scripted');
      return { exitCode: 0, ended: 'exited', stdout: '', stderr: '', durationMs: 1, ...reply };
    },
  };
  return { executor, calls };
}

const tracker = (executor: Executor) => githubTracker({ executor, coderToken: TOKEN, path: '/usr/bin' });
const argv = (request: ExecRequest) => ('argv' in request.command ? request.command.argv : []);

describe('the GitHub Issues tracker', () => {
  it('lists the open issues assigned to an account, oldest first, with the token in the environment', async () => {
    const listed = [
      { number: 14, title: 'Second', body: 'b', author: { login: 'klpcrap' }, url: 'https://github.com/acme/api/issues/14' },
      { number: 12, title: 'First', body: null, author: { login: 'someone' }, url: 'https://github.com/acme/api/issues/12' },
    ];
    const { executor, calls } = scripted({ stdout: JSON.stringify(listed) });
    const issues = await tracker(executor).assignedIssues('acme/api', 'klind');

    expect(issues).toEqual([
      { number: 12, title: 'First', body: '', author: 'someone', url: 'https://github.com/acme/api/issues/12' },
      { number: 14, title: 'Second', body: 'b', author: 'klpcrap', url: 'https://github.com/acme/api/issues/14' },
    ]);
    expect(argv(calls[0]!)).toEqual(['gh', 'issue', 'list', '--repo', 'acme/api', '--assignee', 'klind', '--state', 'open', '--limit', '1000', '--json', 'number,title,body,author,url']);
    expect(calls[0]!.env.GH_TOKEN).toBe(TOKEN);
  });

  it('reads whether an issue is open or closed, and fails when gh does not say', async () => {
    const { executor } = scripted({ stdout: '{"state":"CLOSED"}' }, { stdout: '{}' });
    expect(await tracker(executor).issueState('acme/api', 12)).toBe('closed');
    await expect(tracker(executor).issueState('acme/api', 12)).rejects.toThrow(ForgeError);
  });

  it('comments with the text on standard input, unassigns, and closes', async () => {
    const { executor, calls } = scripted({}, {}, {});
    const issues = tracker(executor);
    await issues.comment('acme/api', 12, 'Taken.');
    await issues.unassign('acme/api', 12, 'klind');
    await issues.close('acme/api', 12);

    expect(calls.map(argv)).toEqual([
      ['gh', 'issue', 'comment', '12', '--repo', 'acme/api', '--body-file', '-'],
      ['gh', 'issue', 'edit', '12', '--repo', 'acme/api', '--remove-assignee', 'klind'],
      ['gh', 'issue', 'close', '12', '--repo', 'acme/api'],
    ]);
    expect(calls[0]!.stdin).toBe('Taken.');
  });

  it('reads an issue\'s labels, edits them in one command, and makes a label or updates it', async () => {
    const { executor, calls } = scripted({ stdout: '{"labels":[{"name":"bug"},{"name":"agentsatwork: in progress"}]}' }, {}, {});
    const issues = tracker(executor);
    expect(await issues.labels('acme/api', 12)).toEqual(['bug', 'agentsatwork: in progress']);
    await issues.editLabels('acme/api', 12, ['agentsatwork: in review'], ['agentsatwork: in progress']);
    await issues.editLabels('acme/api', 12, [], []);
    await issues.createLabel('acme/api', { name: 'agentsatwork: in review', color: 'fbca04', description: 'Waits' });

    expect(calls.map(argv)).toEqual([
      ['gh', 'issue', 'view', '12', '--repo', 'acme/api', '--json', 'labels'],
      ['gh', 'issue', 'edit', '12', '--repo', 'acme/api', '--add-label', 'agentsatwork: in review', '--remove-label', 'agentsatwork: in progress'],
      ['gh', 'label', 'create', 'agentsatwork: in review', '--repo', 'acme/api', '--color', 'fbca04', '--description', 'Waits', '--force'],
    ]);
  });

  it('files an issue assigned to an account with the body on standard input, and reads its number from the address', async () => {
    const { executor, calls } = scripted({ stdout: 'Creating issue in acme/api\n\nhttps://github.com/acme/api/issues/40\n' }, { stdout: 'something else\n' });
    const issues = tracker(executor);
    expect(await issues.createIssue!('acme/api', { title: 'Flaky test: saves profile', body: 'What failed.\n', assignee: 'coder-bot' })).toEqual({
      number: 40,
      url: 'https://github.com/acme/api/issues/40',
    });
    expect(argv(calls[0]!)).toEqual(['gh', 'issue', 'create', '--repo', 'acme/api', '--title', 'Flaky test: saves profile', '--assignee', 'coder-bot', '--body-file', '-']);
    expect(calls[0]!.stdin).toBe('What failed.\n');
    await expect(issues.createIssue!('acme/api', { title: 't', body: 'b', assignee: 'coder-bot' })).rejects.toThrow('gh issue create printed no issue: something else');
  });

  it('never puts the token in an error', async () => {
    const { executor } = scripted({ exitCode: 1, stderr: `bad credentials ${TOKEN}` });
    await expect(tracker(executor).close('acme/api', 12)).rejects.toThrow('bad credentials <token>');
  });

  it("reads an issue's sub-issues in their order, each with its repository, state, and assignees, and its blockers", async () => {
    const subs = [
      { number: 21, title: 'Toggle', body: 'Add it.', state: 'open', user: { login: 'ada' }, assignees: [{ login: 'klind' }], html_url: 'https://github.com/acme/api/issues/21', repository_url: 'https://api.github.com/repos/acme/api' },
      { number: 4, title: 'Show it', body: null, state: 'closed', user: null, assignees: [], html_url: 'https://github.com/acme/web/issues/4', repository_url: 'https://api.github.com/repos/acme/web' },
    ];
    const blockers = [{ number: 9, state: 'open', repository_url: 'https://api.github.com/repos/acme/web' }];
    const { executor, calls } = scripted({ stdout: JSON.stringify([subs]) }, { stdout: JSON.stringify([blockers]) }, {});
    const issues = tracker(executor);

    expect(await issues.subIssues('acme/api', 20)).toEqual([
      { repo: 'acme/api', number: 21, state: 'open', title: 'Toggle', body: 'Add it.', author: 'ada', url: 'https://github.com/acme/api/issues/21', assignees: ['klind'] },
      { repo: 'acme/web', number: 4, state: 'closed', title: 'Show it', body: '', author: '', url: 'https://github.com/acme/web/issues/4', assignees: [] },
    ]);
    expect(await issues.blockedBy('acme/api', 21)).toEqual([{ repo: 'acme/web', number: 9, state: 'open' }]);
    await issues.assign('acme/api', 21, 'klind');
    expect(calls.map(argv)).toEqual([
      ['gh', 'api', 'repos/acme/api/issues/20/sub_issues?per_page=100', '--paginate', '--slurp'],
      ['gh', 'api', 'repos/acme/api/issues/21/dependencies/blocked_by?per_page=100', '--paginate', '--slurp'],
      ['gh', 'issue', 'edit', '21', '--repo', 'acme/api', '--add-assignee', 'klind'],
    ]);
  });

  describe('attachments', () => {
    const IMAGE_ID = '0a1b2c3d-4e5f-6789-abcd-ef0123456789';
    const SIGNED = `https://private-user-images.githubusercontent.com/1/2-${IMAGE_ID}.png?jwt=abc&amp;x=1`;
    const body = [
      'See the screen:',
      `<img width="300" alt="screen" src="https://github.com/user-attachments/assets/${IMAGE_ID}" />`,
      'and [the notes](https://github.com/user-attachments/files/123/meeting%20notes.md).',
      `Again: https://github.com/user-attachments/assets/${IMAGE_ID}`,
    ].join('\n');
    const bodyHtml = `<p>See the screen:</p><a href="${SIGNED}"><img width="300" alt="screen" src="${SIGNED}" /></a><p>and <a href="https://github.com/user-attachments/files/123/meeting%20notes.md">the notes</a></p>`;
    const issueView = JSON.stringify({ body, body_html: bodyHtml });

    /** A stand-in for downloads: each address answers with what the test gave it, and every request is kept. */
    function web(answers: Record<string, () => Response>) {
      const requests: { url: string; authorization: string | null }[] = [];
      const fetch = (async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        requests.push({ url, authorization: new Headers(init?.headers).get('authorization') });
        const answer = answers[url];
        if (answer === undefined) throw new Error(`no answer for ${url}`);
        return answer();
      }) as typeof globalThis.fetch;
      return { fetch, requests };
    }

    const all = () => 1024;

    it('lists the files and images of the issue in the order they appear, each once, an image named by its id and rendered extension', async () => {
      const { executor, calls } = scripted({ stdout: issueView });
      expect(await tracker(executor).attachments('acme/api', 12)).toEqual([
        { name: `${IMAGE_ID}.png`, url: `https://github.com/user-attachments/assets/${IMAGE_ID}` },
        { name: 'meeting notes.md', url: 'https://github.com/user-attachments/files/123/meeting%20notes.md' },
      ]);
      expect(argv(calls[0]!)).toEqual(['gh', 'api', '-H', 'Accept: application/vnd.github.full+json', 'repos/acme/api/issues/12']);
    });

    it('downloads a file with the token on github.com only, following the redirect to the storage without it', async () => {
      const { executor } = scripted();
      const { fetch, requests } = web({
        'https://github.com/user-attachments/files/123/meeting%20notes.md': () => new Response(null, { status: 302, headers: { location: 'https://objects.githubusercontent.com/x?sig=1' } }),
        'https://objects.githubusercontent.com/x?sig=1': () => new Response('# Notes', { headers: { 'content-type': 'text/markdown' } }),
      });
      const issues = githubTracker({ executor, coderToken: TOKEN, path: '/usr/bin', fetch });
      const got = await issues.download('acme/api', 12, { name: 'meeting notes.md', url: 'https://github.com/user-attachments/files/123/meeting%20notes.md' }, all);

      expect(got).toEqual({ name: 'meeting notes.md', bytes: new TextEncoder().encode('# Notes') });
      expect(requests).toEqual([
        { url: 'https://github.com/user-attachments/files/123/meeting%20notes.md', authorization: `Bearer ${TOKEN}` },
        { url: 'https://objects.githubusercontent.com/x?sig=1', authorization: null },
      ]);
    });

    it('downloads an image from its signed address in the rendered issue, reading it again once when the address has run out', async () => {
      const signed = SIGNED.replaceAll('&amp;', '&');
      let tries = 0;
      const { executor } = scripted({ stdout: issueView }, { stdout: issueView });
      const { fetch, requests } = web({ [signed]: () => (++tries === 1 ? new Response('expired', { status: 403 }) : new Response(new Uint8Array([1, 2]), { headers: { 'content-type': 'image/png' } })) });
      const issues = githubTracker({ executor, coderToken: TOKEN, path: '/usr/bin', fetch });

      expect(await issues.download('acme/api', 12, { name: `${IMAGE_ID}.png`, url: `https://github.com/user-attachments/assets/${IMAGE_ID}` }, all)).toEqual({ name: `${IMAGE_ID}.png`, bytes: new Uint8Array([1, 2]) });
      expect(requests).toEqual([
        { url: signed, authorization: null },
        { url: signed, authorization: null },
      ]);
    });

    it('refuses a kind not taken before downloading, a file larger than its room, and one GitHub does not have; and fails for a passing error', async () => {
      const url = 'https://github.com/user-attachments/files/9/f.md';
      const answers: Record<string, () => Response> = {};
      const { executor } = scripted();
      const { fetch, requests } = web(answers);
      const issues = githubTracker({ executor, coderToken: TOKEN, path: '/usr/bin', fetch });
      const attachment = { name: 'f.md', url };

      expect(await issues.download('acme/api', 12, attachment, () => undefined)).toEqual({ refused: 'kind', extension: 'md' });
      expect(requests).toEqual([]);

      answers[url] = () => new Response('0123456789');
      expect(await issues.download('acme/api', 12, attachment, () => 5)).toEqual({ refused: 'size', name: 'f.md', extension: 'md' });
      answers[url] = () => new Response('0123456789', { headers: { 'content-length': '10' } });
      expect(await issues.download('acme/api', 12, attachment, () => 5)).toEqual({ refused: 'size', name: 'f.md', extension: 'md' });
      answers[url] = () => new Response('gone', { status: 404 });
      expect(await issues.download('acme/api', 12, attachment, all)).toEqual({ refused: 'gone' });
      answers[url] = () => new Response('busy', { status: 502 });
      await expect(issues.download('acme/api', 12, attachment, all)).rejects.toThrow('the attachment f.md could not be downloaded: GitHub answered HTTP 502');
    });

    it('names an image without an extension by the type GitHub serves it as', async () => {
      const plain = `https://github.com/user-attachments/assets/${IMAGE_ID}`;
      const view = JSON.stringify({ body: `![x](${plain})`, body_html: `<p><img src="${plain}" alt="x"></p>` });
      const { executor } = scripted({ stdout: view }, { stdout: view });
      const { fetch } = web({ [plain]: () => new Response(new Uint8Array([7]), { headers: { 'content-type': 'image/jpeg' } }) });
      const issues = githubTracker({ executor, coderToken: TOKEN, path: '/usr/bin', fetch });

      const [image] = await issues.attachments('acme/api', 12);
      expect(image).toEqual({ name: IMAGE_ID, url: plain });
      expect(await issues.download('acme/api', 12, image!, (extension) => (extension === 'jpg' ? 10 : undefined))).toEqual({ name: `${IMAGE_ID}.jpg`, bytes: new Uint8Array([7]) });
    });
  });
});
