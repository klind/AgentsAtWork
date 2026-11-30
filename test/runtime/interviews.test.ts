import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { HarnessAdapter, SessionRequest, SessionResult } from '../../src/adapters/harness/harness.js';
import { EXAMPLE_TEAMPACK } from '../../src/conversations/conversations.js';
import type { Config } from '../../src/runtime/config/config.js';
import { createDashboard } from '../../src/runtime/dashboard/server.js';
import { hostExecutor } from '../../src/runtime/executor/host.js';
import { createInterviewRunner, interviewDir, pathsOf } from '../../src/runtime/interviews/runner.js';
import { CHECK_DONE, INTERVIEWS_OFF, MAX_ISSUE_CHARS, issueOf } from '../../src/runtime/interviews/text.js';
import { silentLogger } from '../../src/runtime/log.js';
import { InterviewStore, type Interview } from '../../src/runtime/store/interview-store.js';
import { SpecReviewStore } from '../../src/runtime/store/spec-review-store.js';
import { loadTeampack, type Teampack } from '../../src/runtime/teampack/teampack.js';
import { fakeDashboardBuild } from '../support/dashboard-build.js';
import { Scenario } from '../support/scenario.js';

/** The interviews on the dashboard (DESIGN.md section 14, item 122): the turns, and the API behind the pages. */
let scenario: Scenario;
let store: InterviewStore;
let root: string;

const TRD = `---
title: "Shop: sells things"
repo: acme/api
flow: greenfield
auto_merge: false
approval: not_required
---

# Shop

## Overview
It sells things.
`;

const people = [{ email: 'kp@acme.example', github: 'klpcrap' }];
const config = (changes: Partial<Config> = {}) => ({ dryRun: false, dashboard: {}, repos: ['acme/api'], file: 'agentsatwork.yaml', people, ...changes }) as unknown as Config;

beforeEach(async () => {
  scenario = await Scenario.start();
  store = new InterviewStore(scenario.db);
  root = mkdtempSync(join(tmpdir(), 'agentsatwork-interviews-'));
});
afterEach(() => scenario.close());

/** An agent tool that answers each turn as `answer` says, and records what it was given. */
function fakeTool(answer: (request: SessionRequest) => Partial<SessionResult>): { tool: HarnessAdapter; requests: SessionRequest[] } {
  const requests: SessionRequest[] = [];
  const tool = {
    id: 'claude-code',
    capabilities: () => ({ resume: true, sessionId: true, systemPrompt: true, reportsCostUsd: true, reportsTokens: true }),
    login: { kind: 'token', how: '', renewAfterDays: 335, present: () => true, env: () => ({ TOKEN: 'x' }), save: () => {} },
    run: async (request: SessionRequest): Promise<SessionResult> => {
      requests.push(request);
      return { sessionId: request.sessionId ?? request.resumeSessionId ?? '', isError: false, turns: 2, resultText: 'ok', costUsd: 0.1 * requests.length, usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 }, ...answer(request) };
    },
  } as unknown as HarnessAdapter;
  return { tool, requests };
}

function runner(tool: HarnessAdapter, teampack: () => Teampack = () => loadTeampack(EXAMPLE_TEAMPACK)) {
  return createInterviewRunner({
    store,
    runtimeRoot: root,
    teampack,
    harnesses: { 'claude-code': tool },
    executor: hostExecutor,
    sessionEnv: {},
    peopleDir: join(root, 'people'),
    secretPaths: [],
    checkout: async (_repo, path) => {
      mkdirSync(path, { recursive: true });
    },
    removeCheckout: async () => {},
    logger: silentLogger,
  });
}

const start = () => store.create({ person: 'kp@acme.example', repo: 'acme/api', flow: 'greenfield', prdName: 'shop.md', prd: '# Shop\n' });

async function turn(run: ReturnType<typeof runner>): Promise<Interview[]> {
  await run.dispatch();
  await run.idle();
  return store.list();
}

describe('the turns of an interview', () => {
  it('opens with the interview script, on the person\'s logins, in the interview\'s own folder', async () => {
    const { tool, requests } = fakeTool(() => ({ resultText: 'Here is the feature checklist. Is it complete?' }));
    const interview = await start();
    const [after] = await turn(runner(tool));
    const paths = pathsOf(root, interview);
    expect(requests[0]).toMatchObject({ cwd: paths.workdir, env: { TOKEN: 'x' } });
    expect(requests[0]!.prompt).toBe(`The PRD: ${paths.prd}\nWrite the TRD to: ${paths.trd}\nThe repository: acme/api\nBegin with the feature checklist.`);
    expect(requests[0]!.systemPrompt).toContain('# Interviewer');
    expect(requests[0]!.systemPrompt).toContain('# Interview for a TRD');
    expect(requests[0]!.systemPrompt).toContain('Skip the two questions for the pipeline');
    expect(readFileSync(paths.prd, 'utf8')).toBe('# Shop\n');
    expect(after).toMatchObject({ status: 'waiting', step: 'interview', interviewSession: requests[0]!.sessionId });
    expect((await store.messages(interview.id)).map((m) => [m.author, m.text])).toEqual([['interviewer', 'Here is the feature checklist. Is it complete?']]);
    expect((await store.runs(interview.id))[0]).toMatchObject({ label: 'interview', person: 'kp@acme.example', costUsd: 0.1, tokens: 110, turns: 2 });
  });

  it('runs a change on plan.md in a checkout of the repository', async () => {
    const { tool, requests } = fakeTool(() => ({}));
    const interview = await store.create({ person: 'kp@acme.example', repo: 'acme/api', flow: 'brownfield', prdName: 'change.md', prd: '# Change\n' });
    await turn(runner(tool));
    const paths = pathsOf(root, interview);
    expect(paths.workdir).toBe(join(interviewDir(root, interview.id), 'checkout'));
    expect(requests[0]!.systemPrompt).toContain('# Plan a change to existing code');
    expect(requests[0]!.prompt).toContain(`Its local copy, your working folder: ${paths.workdir}`);
  });

  it('takes the written TRD to a fresh check, then to review once the check says it is done', async () => {
    let writes = true;
    const { tool, requests } = fakeTool((request) => {
      if (request.prompt.startsWith('The PRD:') && request.systemPrompt.includes('# Validate a TRD')) return { resultText: `Every item is covered.\n${CHECK_DONE}` };
      if (writes && request.prompt === 'yes') {
        writeFileSync(join(request.cwd, '.agent', 'trd.md'), TRD);
        return { resultText: 'The TRD is written.' };
      }
      return { resultText: 'Is the list complete?' };
    });
    const run = runner(tool);
    const interview = await start();
    await turn(run);
    expect(await store.reply(interview.id, 'yes')).toBe(true);
    let [after] = await turn(run);
    expect(after).toMatchObject({ step: 'check', status: 'working', trd: TRD, checkSession: null });
    [after] = await turn(run);
    expect(after).toMatchObject({ step: 'review', status: 'waiting' });
    expect(requests[2]!.sessionId).not.toBe(requests[0]!.sessionId);
    expect(requests[2]!.systemPrompt).toContain(CHECK_DONE);
    const messages = await store.messages(interview.id);
    expect(messages.at(-1)).toMatchObject({ author: 'check', text: 'Every item is covered.' });

    // A question in review goes to the interview session, and an answer that leaves the TRD as it
    // was keeps it ready to file.
    writes = false;
    expect(await store.reply(interview.id, 'What does it sell?')).toBe(true);
    [after] = await turn(run);
    expect(requests[3]).toMatchObject({ resumeSessionId: requests[0]!.sessionId, prompt: 'What does it sell?' });
    expect(after).toMatchObject({ step: 'review', status: 'waiting', trd: TRD });

    // A change asked for in review is written to the TRD, which goes to a fresh check.
    const changed = TRD.replace('# Shop', '# Store');
    const { tool: changer } = fakeTool((request) => {
      writeFileSync(join(request.cwd, '.agent', 'trd.md'), changed);
      return { resultText: 'Renamed.' };
    });
    expect(await store.reply(interview.id, 'Call it Store')).toBe(true);
    [after] = await turn(runner(changer));
    expect(after).toMatchObject({ step: 'check', status: 'working', trd: changed, checkSession: null });
  });

  it('checks a TRD written by a turn that then failed, once the turn runs again', async () => {
    let fail = true;
    const { tool } = fakeTool((request) => {
      if (request.systemPrompt.includes('# Validate a TRD')) return { resultText: 'Is the shop open on Sundays?' };
      writeFileSync(join(request.cwd, '.agent', 'trd.md'), TRD);
      return fail ? { isError: true, errorKind: 'timeout', resultText: '' } : { resultText: 'The TRD is written.' };
    });
    const run = runner(tool);
    const interview = await start();
    let [after] = await turn(run);
    expect(after).toMatchObject({ status: 'failed', trd: null });
    fail = false;
    await store.retry(interview.id);
    [after] = await turn(run);
    expect(after).toMatchObject({ step: 'check', status: 'working', trd: TRD });
  });

  it('sends a TRD the runtime cannot file back to the check once, then fails', async () => {
    const { tool } = fakeTool((request) => {
      writeFileSync(join(request.cwd, '.agent', 'trd.md'), '# No front matter\n');
      return { resultText: request.systemPrompt.includes('# Validate a TRD') ? `Done.\n${CHECK_DONE}` : 'Written.' };
    });
    const run = runner(tool);
    const interview = await start();
    // The opening writes the file, so the check runs next and finishes.
    await turn(run);
    let [after] = await turn(run);
    expect(after).toMatchObject({ step: 'check', status: 'working' });
    expect(after!.pending).toContain('the TRD cannot be filed as it is: the TRD does not start with front matter');
    [after] = await turn(run);
    expect(after).toMatchObject({ status: 'failed' });
    expect(after!.error).toContain('The TRD still cannot be filed');
    expect(interview.id).toBe(after!.id);
  });

  it('marks a failed turn with why, keeps what it was sending, and runs it again on request', async () => {
    let fail = true;
    const { tool, requests } = fakeTool(() => (fail ? { isError: true, errorKind: 'max-turns', resultText: '' } : { resultText: 'Back again.' }));
    const run = runner(tool);
    const interview = await start();
    const [after] = await turn(run);
    expect(after).toMatchObject({ status: 'failed', error: expect.stringContaining('max_turns of the interviewer role') });
    fail = false;
    await store.retry(interview.id);
    await turn(run);
    expect(requests[1]).toMatchObject({ resumeSessionId: requests[0]!.sessionId, prompt: 'Your last turn was cut off. Carry on from where you were.' });
  });

  it('runs no turn while the teampack has no interviewer role, and runs it once the role is back', async () => {
    const { tool, requests } = fakeTool(() => ({ resultText: 'Hello.' }));
    const full = loadTeampack(EXAMPLE_TEAMPACK);
    const { interviewer: _gone, ...rest } = full.roles;
    let teampack: Teampack = { ...full, roles: rest };
    const run = runner(tool, () => teampack);
    await start();
    let [after] = await turn(run);
    expect(requests).toHaveLength(0);
    expect(after).toMatchObject({ status: 'working', error: null });
    teampack = full;
    [after] = await turn(run);
    expect(requests).toHaveLength(1);
    expect(after).toMatchObject({ status: 'waiting' });
  });

  it('stops a running turn whose interview was deleted', async () => {
    let started!: () => void;
    const running = new Promise<void>((resolve) => (started = resolve));
    const tool = {
      ...fakeTool(() => ({})).tool,
      run: (request: SessionRequest, signal: AbortSignal) =>
        new Promise<SessionResult>((resolve) => {
          started();
          signal.addEventListener('abort', () => resolve({ sessionId: request.sessionId ?? '', isError: true, errorKind: 'other', turns: 1, resultText: 'stopped' } as SessionResult));
        }),
    } as unknown as HarnessAdapter;
    const run = runner(tool);
    const interview = await start();
    await run.dispatch();
    await running;
    expect(await store.delete(interview.id)).toBe(true);
    await run.dispatch();
    await run.idle();
    expect(await store.messages(interview.id)).toEqual([]);
    expect((await store.runs(interview.id))[0]).toMatchObject({ isError: true });
  });

  it('removes the folders of deleted and filed interviews, and keeps the others', async () => {
    const { tool } = fakeTool(() => ({}));
    const run = runner(tool);
    const kept = await start();
    const gone = await start();
    await turn(run);
    await store.delete(gone.id);
    await run.cleanUp();
    expect(existsSync(interviewDir(root, kept.id))).toBe(true);
    expect(existsSync(interviewDir(root, gone.id))).toBe(false);
  });
});

describe('the issue a TRD becomes', () => {
  it('takes repo, flow, auto_merge, and approval from the person\'s choices, and names whom it is for', () => {
    const text = issueOf(TRD.replace('repo: acme/api', 'repo: someone/else'), { repo: 'acme/api', flow: 'greenfield' }, { autoMerge: true, approval: 'required' }, 'klpcrap');
    expect(text).toEqual({
      title: 'Shop: sells things',
      body: '```yaml\nflow: greenfield\nauto_merge: true\napproval: required\n```\n\n# Shop\n\n## Overview\nIt sells things.\n\n---\n\nFiled from an interview on the AgentsAtWork dashboard, for @klpcrap.\n',
    });
  });

  it('refuses a TRD longer than GitHub takes', () => {
    const long = `${TRD}${'x'.repeat(MAX_ISSUE_CHARS)}\n`;
    const text = issueOf(long, { repo: 'acme/api', flow: 'greenfield' }, { autoMerge: false, approval: 'not_required' }, 'klpcrap');
    expect(text).toMatchObject({ problems: [expect.stringContaining('GitHub takes at most 65536')] });
  });
});

describe('the interviews API', () => {
  async function serve(changes: { config?: Config; on?: boolean; fileIssue?: (repo: string, text: { title: string; body: string }) => Promise<{ number: number; url: string }> } = {}) {
    const server = createDashboard({
      config: changes.config ?? config(),
      store: scenario.store,
      interviews: store,
      specReviews: new SpecReviewStore(scenario.db),
      interviewsOn: () => changes.on ?? true,
      capsOf: () => null,
      logger: silentLogger,
      jobView: { runtimeRoot: '/nowhere', harnesses: {} },
      dashboardUrl: 'http://127.0.0.1:5199/dashboard',
      dashboardDir: fakeDashboardBuild(),
      ...(changes.fileIssue ? { fileIssue: changes.fileIssue } : {}),
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const { port } = server.address() as AddressInfo;
    const call = async (path: string, method = 'GET', payload?: unknown) => {
      const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, ...(payload === undefined ? {} : { body: JSON.stringify(payload) }) });
      return { status: response.status, json: (await response.json()) as Record<string, any> };
    };
    return { call, close: () => new Promise((done) => server.close(done)) };
  }

  const reviewed = async () => {
    const interview = await start();
    await store.update(interview.id, 'working', { status: 'waiting', step: 'review', trd: TRD });
    return interview;
  };

  it('starts an interview for a person on the list, a repository of the allow list, and a Markdown PRD', async () => {
    const { call, close } = await serve();
    try {
      const bad = await call('/interviews', 'POST', { person: 'nobody@acme.example', repo: 'other/repo', flow: 'sideways', prdName: 'prd.txt', prd: ' ' });
      expect(bad.status).toBe(400);
      expect(bad.json.problems).toHaveLength(5);
      const big = await call('/interviews', 'POST', { person: 'KP@acme.example', repo: 'acme/api', flow: 'greenfield', prdName: 'prd.md', prd: 'x'.repeat(300 * 1024) });
      expect(big).toMatchObject({ status: 413, json: { error: 'the PRD is 300 KB, and the largest the dashboard takes is 256 KB' } });
      const made = await call('/interviews', 'POST', { person: 'KP@acme.example', repo: 'acme/api', flow: 'greenfield', prdName: 'prd.md', prd: '# Shop\n' });
      expect(made.status).toBe(201);
      expect(made.json.interview).toMatchObject({ person: 'kp@acme.example', github: 'klpcrap', status: 'working', stranded: false });
      expect(made.json.interview.prd).toBeUndefined();
      const list = await call('/interviews');
      expect(list.json.interviews).toHaveLength(1);
      const one = await call(`/interviews/${made.json.interview.id}`);
      expect(one.json).toMatchObject({ interview: { prd: '# Shop\n', trd: null }, messages: [] });
    } finally {
      await close();
    }
  });

  it('with interviews off, starts and continues none, and still shows, files, and deletes them', async () => {
    const filed: string[] = [];
    const { call, close } = await serve({ on: false, fileIssue: async (repo) => (filed.push(repo), { number: 3, url: 'https://github.com/acme/api/issues/3' }) });
    try {
      const off = { status: 409, json: { error: INTERVIEWS_OFF } };
      expect(await call('/interviews', 'POST', { person: 'kp@acme.example', repo: 'acme/api', flow: 'greenfield', prdName: 'prd.md', prd: '# Shop\n' })).toMatchObject(off);
      const waiting = await start();
      await store.update(waiting.id, 'working', { status: 'waiting' });
      expect(await call(`/interviews/${waiting.id}/messages`, 'POST', { text: 'hi' })).toMatchObject(off);
      await store.update(waiting.id, 'waiting', { status: 'failed', error: 'stopped' });
      expect(await call(`/interviews/${waiting.id}/retry`, 'POST')).toMatchObject(off);
      expect((await call('/interviews')).json).toMatchObject({ off: INTERVIEWS_OFF, interviews: [{ id: waiting.id }] });
      expect((await call(`/interviews/${waiting.id}`)).json).toMatchObject({ off: INTERVIEWS_OFF, interview: { id: waiting.id } });
      const interview = await reviewed();
      expect((await call(`/interviews/${interview.id}/file`, 'POST', { autoMerge: false, approval: 'not_required' })).status).toBe(200);
      expect(filed).toEqual(['acme/api']);
      expect((await call(`/interviews/${waiting.id}/delete`, 'POST')).status).toBe(200);
    } finally {
      await close();
    }
  });

  it('takes a message only while the interview waits for one', async () => {
    const { call, close } = await serve();
    try {
      const interview = await start();
      expect((await call(`/interviews/${interview.id}/messages`, 'POST', { text: 'hi' })).status).toBe(409);
      await store.update(interview.id, 'working', { status: 'waiting' });
      const sent = await call(`/interviews/${interview.id}/messages`, 'POST', { text: 'hi' });
      expect(sent.status).toBe(200);
      expect(sent.json.messages).toMatchObject([{ author: 'person', text: 'hi' }]);
      expect((await call('/interviews/none/messages', 'POST', { text: 'hi' })).status).toBe(404);
    } finally {
      await close();
    }
  });

  it('files a reviewed TRD once, as the coder, and keeps the interview', async () => {
    const filed: { repo: string; title: string; body: string }[] = [];
    const { call, close } = await serve({ fileIssue: async (repo, text) => (filed.push({ repo, ...text }), { number: 9, url: 'https://github.com/acme/api/issues/9' }) });
    try {
      const early = await start();
      expect((await call(`/interviews/${early.id}/file`, 'POST', { autoMerge: false, approval: 'not_required' })).status).toBe(409);
      const interview = await reviewed();
      const done = await call(`/interviews/${interview.id}/file`, 'POST', { autoMerge: false, approval: 'required' });
      expect(done.status).toBe(200);
      expect(done.json.interview).toMatchObject({ status: 'filed', issueNumber: 9, approval: 'required' });
      expect(filed).toHaveLength(1);
      expect(filed[0]).toMatchObject({ repo: 'acme/api', title: 'Shop: sells things' });
      expect(filed[0]!.body).toContain('approval: required');
      expect((await call(`/interviews/${interview.id}/file`, 'POST', { autoMerge: false, approval: 'required' })).status).toBe(409);
      expect((await call(`/interviews/${interview.id}/delete`, 'POST')).status).toBe(409);
      expect(await store.personOfFiledIssue('acme/api', 9)).toBe('kp@acme.example');
    } finally {
      await close();
    }
  });

  it('files nothing in dry run, and gives the filing back when the issue could not be filed', async () => {
    const dry = await serve({ config: config({ dryRun: true }), fileIssue: async () => ({ number: 1, url: '' }) });
    const interview = await reviewed();
    try {
      expect(await dry.call(`/interviews/${interview.id}/file`, 'POST', { autoMerge: false, approval: 'not_required' })).toMatchObject({ status: 409, json: { error: 'the runtime runs dry, and files no issue' } });
    } finally {
      await dry.close();
    }
    const { ForgeError } = await import('../../src/adapters/forge/forge.js');
    const failing = await serve({ fileIssue: async () => Promise.reject(new ForgeError('GitHub said no')) });
    try {
      expect((await failing.call(`/interviews/${interview.id}/file`, 'POST', { autoMerge: false, approval: 'not_required' })).status).toBe(502);
      expect(await store.get(interview.id)).toMatchObject({ status: 'waiting', step: 'review' });
    } finally {
      await failing.close();
    }
  });

  it('counts an interview\'s spend on the People page, beside the jobs, also once it is deleted', async () => {
    const { call, close } = await serve({ config: config({ peopleDir: root } as Partial<Config>) });
    try {
      const interview = await start();
      await store.startRun({ interviewId: interview.id, person: 'kp@acme.example', label: 'interview', harness: 'claude-code', sessionId: 's-1', transcriptPath: '/t/1.jsonl' });
      await store.endRun('/t/1.jsonl', { sessionId: 's-1', isError: false, costUsd: 0.25, tokens: 2000, turns: 4 });
      await store.delete(interview.id);
      const view = await call('/people');
      expect(view.json.people[0]).toMatchObject({ email: 'kp@acme.example', today: { jobs: 0, interviews: 1, sessions: 1, costUsd: 0.25, tokens: 2000, turns: 4 } });
    } finally {
      await close();
    }
  });

  it('deletes an unfiled interview', async () => {
    const { call, close } = await serve();
    try {
      const interview = await start();
      expect(await call(`/interviews/${interview.id}/delete`, 'POST')).toMatchObject({ status: 200, json: { deleted: true } });
      expect((await call(`/interviews/${interview.id}`)).status).toBe(404);
    } finally {
      await close();
    }
  });
});
