import { describe, expect, it } from 'vitest';
import { NotifyError, createNotifier, payload, type NotifyEvent } from '../../src/runtime/notify/notify.js';

const EVENT: NotifyEvent = {
  about: 'parked',
  job: { id: 'j-1', name: 'job00001', repo: 'acme/api', state: 'NeedsHuman', reason: 'the build failed ten times' },
  pullRequest: 'https://github.com/acme/api/pull/7',
  dashboard: 'http://127.0.0.1:5199/dashboard',
};

describe('the payload', () => {
  it('is the event itself in the generic format', () => {
    expect(payload('generic', EVENT)).toEqual({ source: 'agentsatwork', ...EVENT });
  });

  it('is one message of text for Slack, with the reason, the pull request, and the dashboard', () => {
    expect(payload('slack', EVENT)).toEqual({
      text: [
        'AgentsAtWork: job job00001 in acme/api needs a person.',
        'Reason: the build failed ten times',
        'Pull request: https://github.com/acme/api/pull/7',
        'Dashboard: http://127.0.0.1:5199/dashboard',
      ].join('\n'),
    });
  });

  it('carries the explanation of a park and its steps, or the line saying why there is none', () => {
    const explained: NotifyEvent = {
      ...EVENT,
      explanation: {
        triage: {
          headline: 'Fix the failing test, then resume.',
          summary: 'The test of the health route fails on main too.',
          steps: [{ kind: 'resume', title: 'Resume', text: 'Press Resume on the job page.', links: [{ label: 'Job page', url: 'http://127.0.0.1:5199/dashboard/jobs/j-1' }] }],
        },
      },
    };
    expect((payload('slack', explained) as { text: string }).text).toBe(
      [
        'AgentsAtWork: job job00001 in acme/api needs a person.',
        'Reason: the build failed ten times',
        'Pull request: https://github.com/acme/api/pull/7',
        'Dashboard: http://127.0.0.1:5199/dashboard',
        '',
        '*Fix the failing test, then resume.*',
        '',
        'The test of the health route fails on main too.',
        '',
        '1. *Resume*. Press Resume on the job page.',
        '   <http://127.0.0.1:5199/dashboard/jobs/j-1|Job page>',
      ].join('\n'),
    );
    expect(payload('generic', explained)).toMatchObject({ explanation: explained.explanation });
    expect((payload('slack', { ...EVENT, explanation: { missing: 'the triage session failed (timeout)' } }) as { text: string }).text).toContain(
      '\n\nNo explanation could be written: the triage session failed (timeout).',
    );
  });

  it('leaves out what a merged job does not need, and what is not there', () => {
    expect(payload('slack', { ...EVENT, about: 'merged', job: { ...EVENT.job, state: 'Merged' } })).toEqual({
      text: 'AgentsAtWork: job job00001 in acme/api merged.\nPull request: https://github.com/acme/api/pull/7\nDashboard: http://127.0.0.1:5199/dashboard',
    });
    expect(payload('slack', { ...EVENT, about: 'cancelled', pullRequest: null, job: { ...EVENT.job, reason: null } })).toEqual({
      text: 'AgentsAtWork: job job00001 in acme/api was cancelled.\nDashboard: http://127.0.0.1:5199/dashboard',
    });
  });

  it("names the base branch's run and its failed jobs when the base branch went red after the merge", () => {
    const red: NotifyEvent = {
      ...EVENT,
      about: 'base-ci-red',
      job: { ...EVENT.job, state: 'Merged' },
      baseCi: { branch: 'main', commit: '0123456789abcdef', failed: [{ workflow: 'ci', job: 'test', url: 'https://github.com/acme/api/actions/runs/5/job/9' }] },
    };
    expect(payload('slack', red)).toEqual({
      text: [
        'AgentsAtWork: job job00001 in acme/api merged, and the CI of the base branch that contains it failed.',
        'Pull request: https://github.com/acme/api/pull/7',
        'The run on main is of commit 0123456789ab, and may hold other merges too. Failed:',
        '- ci / test: https://github.com/acme/api/actions/runs/5/job/9',
        'Dashboard: http://127.0.0.1:5199/dashboard',
      ].join('\n'),
    });
    expect(payload('generic', red)).toMatchObject({ about: 'base-ci-red', baseCi: red.baseCi });
  });

  it('speaks of the base branch, not one job, when jobs wait on a red base and when it passes again', () => {
    const checks = [{ workflow: 'ci', job: 'test', url: 'https://github.com/acme/api/actions/runs/5/job/9' }];
    const red: NotifyEvent = { ...EVENT, about: 'base-red', job: { ...EVENT.job, state: 'WaitingOnBase' }, redBase: { branch: 'main', checks, tests: ['a > one', 'a > two'], jobs: ['job00001'] } };
    expect(payload('slack', red)).toEqual({
      text: [
        'AgentsAtWork: main in acme/api is red, and jobs wait for it to be fixed instead of fixing it themselves: job00001.',
        'The tests that fail on main:',
        '- a > one',
        '- a > two',
        'Failed on main:',
        '- ci / test: https://github.com/acme/api/actions/runs/5/job/9',
        "Nothing else is done about it. The run may hold other people's merges too, so a person decides.",
        'Dashboard: http://127.0.0.1:5199/dashboard',
      ].join('\n'),
    });
    const passed = [{ ...checks[0]!, url: 'https://github.com/acme/api/actions/runs/6/job/3' }];
    expect(payload('slack', { ...red, about: 'base-fixed', redBase: { branch: 'main', checks: passed, tests: [], jobs: ['job00001', 'job00002'] } })).toEqual({
      text: [
        'AgentsAtWork: main in acme/api passes again, so the jobs that waited on it go on: job00001, job00002.',
        'Passed:',
        '- ci / test: https://github.com/acme/api/actions/runs/6/job/3',
        'Dashboard: http://127.0.0.1:5199/dashboard',
      ].join('\n'),
    });
    expect(payload('generic', red)).toMatchObject({ about: 'base-red', redBase: red.redBase });
  });
});

describe('the notifier', () => {
  const SECRET = 'https://hooks.slack.com/services/T0/B0/secret';

  it('posts the payload as JSON to the webhook', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const notify = createNotifier({
      format: 'generic',
      webhookUrl: SECRET,
      fetch: async (url, init) => {
        calls.push({ url: String(url), init: init! });
        return new Response('ok');
      },
    });
    await notify(EVENT);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(SECRET);
    expect(calls[0]!.init.method).toBe('POST');
    expect(JSON.parse(String(calls[0]!.init.body))).toMatchObject({ about: 'parked', job: { name: 'job00001' } });
  });

  it('says what went wrong without the webhook address, which is a secret', async () => {
    const refused = createNotifier({ format: 'slack', webhookUrl: SECRET, fetch: async () => new Response('no', { status: 403, statusText: 'Forbidden' }) });
    await expect(refused(EVENT)).rejects.toThrow(new NotifyError('the webhook answered 403 Forbidden'));

    const unreachable = createNotifier({
      format: 'slack',
      webhookUrl: SECRET,
      fetch: async () => {
        throw new TypeError(`fetch failed for ${SECRET}`);
      },
    });
    const error = (await unreachable(EVENT).catch((caught: unknown) => caught)) as Error;
    expect(error.message).toBe('the webhook could not be reached (TypeError)');
    expect(error.message).not.toContain('secret');
  });
});
