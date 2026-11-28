import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { HarnessAdapter } from '../../src/adapters/harness/harness.js';
import { hostExecutor } from '../../src/runtime/executor/host.js';
import { payload, type Notification } from '../../src/runtime/notify/notify.js';
import type { Teampack } from '../../src/runtime/teampack/teampack.js';
import { CHECKED_FILE, lastLoginRound, loginRoundDue, runLoginRound, type LoginRoundDeps } from '../../src/runtime/people/health.js';
import { recordInstalled } from '../../src/runtime/people/people.js';

let dir: string;
let logged: { message: string; fields: Record<string, unknown> }[];
let posted: Notification[];
/** The tokens a session works on. */
let working: string[];

/** Claude Code as a stand-in: a token in `token`, and a session works only on a token in `working`. */
const claude: HarnessAdapter = {
  id: 'claude-code',
  capabilities: () => ({ resume: true, sessionId: true, systemPrompt: true, reportsCostUsd: true, reportsTokens: true }),
  check: async () => [],
  login: {
    kind: 'token',
    how: 'They run "claude setup-token".',
    renewAfterDays: 335,
    present: (folder) => existsSync(join(folder, 'token')),
    env: (folder) => ({ TOKEN: readFileSync(join(folder, 'token'), 'utf8') }),
    save: () => {},
  },
  async run(request) {
    const works = working.includes(request.env.TOKEN ?? '');
    return { sessionId: 's', isError: !works, turns: 1, resultText: works ? 'ready' : 'Invalid bearer token' };
  },
  reconstruct: () => null,
  view: () => ({ steps: [], context: null }),
  interactive: async () => 0,
};

const people = [
  { email: 'Dana@acme.example', github: 'dana-acme' },
  { email: 'eli@acme.example', github: 'eli-acme' },
  { email: 'fay@acme.example', github: 'fay-acme' },
];

const token = (email: string, value: string) => {
  mkdirSync(join(dir, email.toLowerCase(), 'claude-code'), { recursive: true });
  writeFileSync(join(dir, email.toLowerCase(), 'claude-code', 'token'), value);
};

const deps = (now: string, changes: Partial<LoginRoundDeps> = {}): LoginRoundDeps => ({
  people,
  harnesses: [claude],
  peopleDir: dir,
  teampack: { roles: { engineer: { harness: 'claude-code', model: 'a-model' } } } as unknown as Teampack,
  base: { PATH: '/usr/bin' },
  executor: hostExecutor,
  secretPaths: [],
  logger: {
    info: (message, fields = {}) => logged.push({ message, fields }),
    error: (message, fields = {}) => logged.push({ message, fields }),
  },
  notify: { send: async (event) => void posted.push(event), dashboardUrl: 'http://127.0.0.1:5199/dashboard' },
  dryRun: false,
  now: () => new Date(now),
  ...changes,
});

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'agentsatwork-health-')));
  logged = [];
  posted = [];
  working = ['good'];
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('the daily look at the agent logins', () => {
  it('tells no login from a login that fails and a token due to be renewed, in one notification naming each email and the command', async () => {
    token('Dana@acme.example', 'good');
    recordInstalled(dir, 'Dana@acme.example', 'claude-code', new Date('2025-12-01T00:00:00Z'));
    token('eli@acme.example', 'revoked');
    // Fay has no login at all.

    const round = await runLoginRound(deps('2026-11-26T10:00:00Z'));

    expect(round.findings.map((finding) => [finding.email, finding.kind])).toEqual([
      ['Dana@acme.example', 'ageing'],
      ['Dana@acme.example', 'works'],
      ['eli@acme.example', 'failed'],
      ['fay@acme.example', 'missing'],
    ]);
    expect(posted).toHaveLength(1);
    const text = (payload('slack', posted[0]!) as { text: string }).text;
    expect(text).toBe(
      [
        "AgentsAtWork: the daily look at the people's agent logins found 3 things to do.",
        '- Dana@acme.example: the claude-code token was installed on 2025-12-01, 360 days ago, past the 335 after which it is renewed before it runs out',
        '  Ask Dana@acme.example for a new token, and install it with agentsatwork people add Dana@acme.example. They run "claude setup-token".',
        '- eli@acme.example: the claude-code login fails in a session of one turn, most likely expired or revoked: Invalid bearer token',
        '  Ask eli@acme.example for a new login, and install it with agentsatwork people add eli@acme.example, which tries it before it replaces the old one.',
        `- fay@acme.example: no claude-code login in ${join(dir, 'fay@acme.example', 'claude-code')}`,
        '  Add it with agentsatwork people add fay@acme.example.',
        'Dashboard: http://127.0.0.1:5199/dashboard',
      ].join('\n'),
    );
    // The generic format carries the findings as they are, for a program to read.
    expect(payload('generic', posted[0]!)).toMatchObject({ source: 'agentsatwork', about: 'logins', problems: [{ email: 'Dana@acme.example', tool: 'claude-code', kind: 'ageing' }, {}, {}] });
    expect(logged).toEqual([{ message: 'agent logins checked', fields: { people: 3, works: 1, problems: expect.arrayContaining([expect.stringMatching(/^fay@acme\.example: no claude-code login/)]) } }]);
  });

  it('keeps the time of the last look in the people folder, so a restart looks again only a day later', async () => {
    expect(loginRoundDue(dir, new Date('2026-11-26T10:00:00Z'))).toBe(true);
    token('Dana@acme.example', 'good');
    await runLoginRound(deps('2026-11-26T10:00:00Z', { people: people.slice(0, 1) }));

    expect(statSync(join(dir, CHECKED_FILE)).mode & 0o777).toBe(0o600);
    expect(lastLoginRound(dir)).toMatchObject({ at: '2026-11-26T10:00:00.000Z', findings: [{ kind: 'works' }] });
    expect(loginRoundDue(dir, new Date('2026-11-27T09:59:00Z'))).toBe(false);
    expect(loginRoundDue(dir, new Date('2026-11-27T10:00:00Z'))).toBe(true);
    // Nothing to do: nothing posted.
    expect(posted).toEqual([]);
  });

  it('posts nothing in dry run, as for a job, and logs that', async () => {
    await runLoginRound(deps('2026-11-26T10:00:00Z', { dryRun: true }));
    expect(posted).toEqual([]);
    expect(logged.at(-1)).toEqual({ message: 'dry run: no notification is posted', fields: { about: 'logins' } });
  });

  it('logs a webhook that refuses the notification, and the look still counts', async () => {
    const refusing = { send: async () => Promise.reject(new Error('the webhook answered 500')), dashboardUrl: '' };
    await runLoginRound(deps('2026-11-26T10:00:00Z', { notify: refusing }));
    expect(logged.at(-1)).toEqual({ message: 'the notification could not be posted', fields: { about: 'logins', error: 'the webhook answered 500' } });
    expect(loginRoundDue(dir, new Date('2026-11-26T11:00:00Z'))).toBe(false);
  });
});
