import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { HarnessAdapter, SessionRequest, SessionResult } from '../../src/adapters/harness/harness.js';
import { EXAMPLE_TEAMPACK } from '../../src/conversations/conversations.js';
import { hostExecutor } from '../../src/runtime/executor/host.js';
import { sessionReviewer, specReviewDir, type ReviewOutcome } from '../../src/runtime/intake/spec-review.js';
import { SpecReviewStore, type SpecReview } from '../../src/runtime/store/spec-review-store.js';
import { loadTeampack } from '../../src/runtime/teampack/teampack.js';
import { Scenario } from '../support/scenario.js';

/** The spec review's session (DESIGN.md section 14, item 12), on a stand-in for the agent tool. */
let scenario: Scenario;
let store: SpecReviewStore;
let root: string;
let review: SpecReview;

beforeEach(async () => {
  scenario = await Scenario.start();
  store = new SpecReviewStore(scenario.db);
  root = mkdtempSync(join(tmpdir(), 'agentsatwork-spec-review-'));
  review = (await store.start({ repo: 'acme/api', issueNumber: 12, fingerprint: 'f', person: 'kp@acme.example' }))!;
});
afterEach(async () => {
  await scenario.close();
  rmSync(root, { recursive: true, force: true });
});

/** An agent tool that answers each run with the next of `answers`, and records what it was given and what it found. */
function fakeTool(answers: Partial<SessionResult>[]): { tool: HarnessAdapter; requests: SessionRequest[]; seen: string[][] } {
  const requests: SessionRequest[] = [];
  const seen: string[][] = [];
  const tool = {
    id: 'claude-code',
    capabilities: () => ({ resume: true, sessionId: true, systemPrompt: true, reportsCostUsd: true, reportsTokens: true }),
    login: { kind: 'token', how: '', renewAfterDays: 335, present: () => true, env: () => ({ TOKEN: 'x' }), save: () => {} },
    run: async (request: SessionRequest): Promise<SessionResult> => {
      requests.push(request);
      const attachments = join(request.cwd, '.agent', 'attachments');
      seen.push(existsSync(attachments) ? [readFileSync(join(attachments, 'filing.xml'), 'utf8')] : []);
      return { sessionId: request.sessionId ?? request.resumeSessionId ?? '', isError: false, turns: 2, resultText: '{"verdict": "ok"}', costUsd: 0.01, ...answers[requests.length - 1] };
    },
  } as unknown as HarnessAdapter;
  return { tool, requests, seen };
}

const reviewWith = (tool: HarnessAdapter) =>
  sessionReviewer({
    store,
    runtimeRoot: root,
    teampack: () => loadTeampack(EXAMPLE_TEAMPACK),
    harnesses: { 'claude-code': tool },
    executor: hostExecutor,
    sessionEnv: {},
    peopleDir: join(root, 'people'),
    secretPaths: [],
    checkout: async (_repo, path) => {
      mkdirSync(path, { recursive: true });
      return 'main';
    },
    removeCheckout: async (_repo, path) => rmSync(path, { recursive: true, force: true }),
  });

const run = (tool: HarnessAdapter): Promise<ReviewOutcome> =>
  reviewWith(tool)({ review, spec: '# Parse filings\n\nThe tests read `.agent/attachments/filing.xml`.', files: [{ name: 'filing.xml', bytes: new TextEncoder().encode('<xbrl/>') }] }, new AbortController().signal);

describe("the spec reviewer's session", () => {
  it('reads the spec in a checkout of the base branch, with the attachments, on the person\'s logins, without the web', async () => {
    const { tool, requests, seen } = fakeTool([{}]);
    expect(await run(tool)).toEqual({ status: 'ok' });
    const request = requests[0]!;
    expect(request.cwd).toBe(join(specReviewDir(root, review.id), 'checkout'));
    expect(request.prompt).toContain('a checkout of\nacme/api on its base branch, main');
    expect(request.prompt).toContain('The tests read `.agent/attachments/filing.xml`.');
    expect(request.prompt).toContain('{"verdict": "refuse", "missing": [');
    expect(request.systemPrompt).toContain('# Spec reviewer');
    expect(request.role).toMatchObject({ readOnly: true, model: 'claude-haiku-5-5' });
    expect(request.env).toMatchObject({ TOKEN: 'x' });
    expect(request.web).toBeUndefined();
    expect(seen[0]).toEqual(['<xbrl/>']);
    // The checkout goes; the transcripts stay for the job's Sessions tab.
    expect(existsSync(request.cwd)).toBe(false);
    expect(await store.runs(review.id)).toMatchObject([{ label: 'spec-review', person: 'kp@acme.example', costUsd: 0.01, turns: 2, isError: false }]);
  });

  it('turns a refusal into one problem line per missing thing', async () => {
    const { tool } = fakeTool([{ resultText: 'They must download the filings.\n{"verdict": "refuse", "missing": [{"what": "Four real filings", "why": "the tests run the parser on them", "how": "Attach them to the issue"}]}' }]);
    expect(await run(tool)).toEqual({ status: 'refused', problems: ['Four real filings. the tests run the parser on them. Attach them to the issue.'] });
  });

  it('asks once more in the same session for an answer it cannot read', async () => {
    const { tool, requests } = fakeTool([{ resultText: 'Looks fine.' }, { resultText: '{"verdict": "ok"}' }]);
    expect(await run(tool)).toEqual({ status: 'ok' });
    expect(requests[1]!.resumeSessionId).toBe(requests[0]!.sessionId);
    expect(requests[1]!.prompt).toContain('Your answer could not be read: the answer holds no JSON object.');
    expect((await store.runs(review.id)).map((one) => one.label)).toEqual(['spec-review', 'spec-review-retry']);
  });

  it('gives no answer after two it cannot read, or a session that fails, and never puts the tool\'s output in the refusal', async () => {
    const twice = fakeTool([{ resultText: 'Looks fine.' }, { resultText: 'Still fine.' }]);
    const unread = await run(twice.tool);
    expect(unread).toMatchObject({ status: 'failed' });
    expect(unread.status === 'failed' && unread.problems[0]).toContain('its answer could not be read, twice: the answer holds no JSON object');

    const broken = fakeTool([{ isError: true, resultText: 'cannot read /srv/people/kp@acme.example/claude-code/token' }]);
    const failed = await run(broken.tool);
    expect(failed).toEqual({
      status: 'failed',
      problems: ["AgentsAtWork's spec review of this issue gave no answer (the agent tool stopped with an error). Nothing in the issue needs to change for this."],
    });
    expect(broken.requests).toHaveLength(1);
  });
});
