import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it } from 'vitest';
import type { HarnessAdapter, SessionRequest, SessionResult } from '../../src/adapters/harness/harness.js';
import { hostExecutor } from '../../src/runtime/executor/host.js';
import { loadTeampack } from '../../src/runtime/teampack/teampack.js';
import { runImplement, type ImplementRequest } from '../../src/runtime/sessions/implement.js';

const TEAMPACK = loadTeampack(fileURLToPath(new URL('../../teampacks/example', import.meta.url)));
const OK: SessionResult = { sessionId: 'sess-1', isError: false, turns: 3, resultText: 'done' };

let worktree: string;
let logsDir: string;
beforeEach(() => {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'agentsatwork-implement-')));
  worktree = join(temp, 'worktree');
  logsDir = join(temp, 'logs');
  mkdirSync(join(worktree, '.agent'), { recursive: true });
});

/** A harness that answers each session with the next scripted result, and can act as the agent would. */
function harness(results: SessionResult[], act: (request: SessionRequest) => void = () => {}): HarnessAdapter & { requests: SessionRequest[] } {
  const requests: SessionRequest[] = [];
  return {
    id: 'claude-code',
    check: async () => [],
    login: { kind: 'token', how: '', renewAfterDays: 335, present: () => true, env: () => ({}), save: () => {} },
    requests,
    capabilities: () => ({ resume: true, sessionId: true, systemPrompt: true, reportsCostUsd: true, reportsTokens: true }),
    async run(request) {
      requests.push(request);
      act(request);
      return results[requests.length - 1]!;
    },
    reconstruct: () => null,
    view: () => ({ steps: [], context: null }),
    interactive: async () => 0,
  };
}

function request(agent: HarnessAdapter, changes: Partial<ImplementRequest> = {}): ImplementRequest {
  return {
    job: '1a2b3c4d',
    spec: 'Add a health endpoint.',
    worktree,
    branch: 'agentsatwork/1a2b3c4d-add-a-health-endpoint',
    testRuns: 'Run only the tests for what you changed.',
    teampack: TEAMPACK,
    harnessFor: () => agent,
    executor: hostExecutor,
    envFor: () => ({ PATH: '/usr/bin:/bin' }),
    secretPaths: ['/etc/agentsatwork/env'],
    logsDir,
    now: () => new Date('2026-10-03T12:00:00.000Z'),
    ...changes,
  };
}

const writesPlan = (session: SessionRequest) => {
  if (session.prompt.startsWith('Plan the implementation')) writeFileSync(join(worktree, '.agent', 'plan.md'), PLAN);
};
const PLAN = '# Plan\n\n## Requirements\n\n1. Answer 200 on /health.\n2. Answer 503 when the database is down.\n';

describe('implementing a spec', () => {
  it('plans first, then resumes the same session to implement the plan', async () => {
    const agent = harness([OK, { ...OK, turns: 40 }], writesPlan);
    const outcome = await runImplement(request(agent));

    expect(outcome.completed).toBe(true);
    expect(outcome.passes.map((p) => p.label)).toEqual(['plan', 'implement']);

    const [plan, implement] = agent.requests;
    expect(plan!.prompt).toContain('Write no production code in this step.');
    expect(plan!.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(plan!.resumeSessionId).toBeUndefined();
    expect(implement!.prompt).toContain('Implement the plan in `.agent/plan.md`');
    expect(implement!.resumeSessionId).toBe('sess-1');
    expect(implement!.sessionId).toBeUndefined();
  });

  it("runs as the role the teampack maps to implement, with that role's prompt, model, and limits", async () => {
    const agent = harness([OK, OK], writesPlan);
    await runImplement(request(agent));
    const session = agent.requests[0]!;

    expect(session.role).toMatchObject({ model: 'claude-opus-5-5', maxTurns: 200, readOnly: false });
    expect(session.systemPrompt.startsWith('# Engineer')).toBe(true);
    expect(session.timeoutMs).toBe(45 * 60_000);
    expect(session).toMatchObject({ cwd: worktree, env: { PATH: '/usr/bin:/bin' }, secretPaths: ['/etc/agentsatwork/env'] });
  });

  it("hands the role's effort to the agent tool in every session", async () => {
    const engineer = { ...TEAMPACK.roles.engineer!, effort: 'low' };
    const agent = harness([OK, OK], writesPlan);
    await runImplement(request(agent, { teampack: { ...TEAMPACK, roles: { ...TEAMPACK.roles, engineer } } }));
    expect(agent.requests.map((session) => session.role.effort)).toEqual(['low', 'low']);
  });

  it('hands no effort to the agent tool when the role sets none', async () => {
    const agent = harness([OK, OK], writesPlan);
    await runImplement(request(agent));
    expect(agent.requests.map((session) => session.role.effort)).toEqual([undefined, undefined]);
  });

  it('fills the spec, its id, and the branch into the prompts', async () => {
    const agent = harness([OK, OK], writesPlan);
    await runImplement(request(agent, { spec: 'Use {{branch}} literally.' }));
    const prompt = agent.requests[0]!.prompt;

    expect(prompt).toContain('You are on branch `agentsatwork/1a2b3c4d-add-a-health-endpoint`, working on job `1a2b3c4d`.');
    // The spec's own text is put in as it is, never searched for placeholders.
    expect(prompt).toContain('Use {{branch}} literally.');
    expect(prompt).not.toMatch(/\{\{\s*(spec|job)\s*\}\}/);
  });

  it('gives each pass its own transcript under the job logs, and reports the session before it starts', async () => {
    const started: string[] = [];
    const agent = harness([OK, OK], (session) => {
      writesPlan(session);
      started.push(`running ${session.transcriptPath.split('/').at(-1)}`);
    });
    await runImplement(
      request(agent, {
        onSession: async ({ label, sessionId, transcriptPath }) => {
          started.push(`saved ${label} ${sessionId === 'sess-1' ? 'resumed' : 'new'} ${transcriptPath.startsWith(logsDir)}`);
        },
      }),
    );
    expect(started).toEqual([
      'saved plan new true',
      'running plan-2026-10-03T12-00-00-000Z.jsonl',
      'saved implement resumed true',
      'running implement-2026-10-03T12-00-00-000Z.jsonl',
    ]);
  });

  it('stops after a failed plan pass and does not implement', async () => {
    const limited: SessionResult = { ...OK, isError: true, errorKind: 'rate-limit', rateLimitResetAt: '2026-10-03T18:00:00.000Z' };
    const agent = harness([limited]);
    const outcome = await runImplement(request(agent));

    expect(outcome.completed).toBe(false);
    expect(outcome.passes).toHaveLength(1);
    expect(outcome.passes[0]!.result.errorKind).toBe('rate-limit');
  });

  it('reports a failed implement pass as not completed', async () => {
    const agent = harness([OK, { ...OK, isError: true, errorKind: 'max-turns' }], writesPlan);
    const outcome = await runImplement(request(agent));
    expect(outcome.completed).toBe(false);
    expect(outcome.passes.map((p) => p.label)).toEqual(['plan', 'implement']);
  });

  it('skips planning when the plan is already on disk, and implements in a fresh session', async () => {
    writeFileSync(join(worktree, '.agent', 'plan.md'), '# Plan from before the job parked\n');
    const agent = harness([OK]);
    const outcome = await runImplement(request(agent));

    expect(outcome.passes.map((p) => p.label)).toEqual(['implement']);
    expect(agent.requests[0]!.resumeSessionId).toBeUndefined();
    expect(agent.requests[0]!.sessionId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("asks the plan session once more for Requirements it cannot read, then implements in that session", async () => {
    const agent = harness([OK, { ...OK, sessionId: 'sess-2' }, OK], (session) => {
      if (session.prompt.startsWith('Plan the implementation')) writeFileSync(join(worktree, '.agent', 'plan.md'), '# Plan\n\n## Steps\n\n1. Add it.\n');
      if (session.prompt.startsWith("The plan's Requirements")) writeFileSync(join(worktree, '.agent', 'plan.md'), PLAN);
    });
    const outcome = await runImplement(request(agent));
    expect(outcome.completed).toBe(true);
    expect(outcome.passes.map((p) => p.label)).toEqual(['plan', 'plan-requirements', 'implement']);
    expect(agent.requests[1]!.prompt).toBe(
      "The plan's Requirements cannot be read: .agent/plan.md: it has no heading named Requirements. Write them in `.agent/plan.md` under a heading " +
        '`## Requirements`, as a numbered list with one requirement per item (`1. ...`, `2. ...`), and change nothing else.',
    );
    expect(agent.requests[1]!.resumeSessionId).toBe('sess-1');
    expect(agent.requests[2]!.resumeSessionId).toBe('sess-2');
  });

  it('parks, writing no code, when the plan pass leaves no plan to read twice', async () => {
    const agent = harness([OK, OK]);
    const outcome = await runImplement(request(agent));
    expect(outcome.completed).toBe(false);
    expect(outcome.fault).toBe("the plan's Requirements could not be read, twice: there is no file at .agent/plan.md");
    expect(outcome.passes.map((p) => p.label)).toEqual(['plan', 'plan-requirements']);
  });
});
