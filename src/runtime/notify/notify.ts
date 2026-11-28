import { explanationText, type ParkExplanation } from '../park/told.js';

/** What a notification is about: the moments a person may want to act (DESIGN.md section 11). */
export type NotifyAbout = 'parked' | 'approval-needed' | 'human-driven' | 'merged' | 'cancelled' | 'base-ci-red' | 'base-red' | 'base-fixed';

/** One notification, as the generic format posts it. */
export interface NotifyEvent {
  about: NotifyAbout;
  job: { id: string; name: string; repo: string; state: string; reason: string | null };
  pullRequest: string | null;
  /** Where a parked job without a pull request has its work on the code host, once it was published there. */
  workBranch?: string;
  /** For a park: the triage's explanation with its steps, or why none could be written (decided 2026-11-21). */
  explanation?: ParkExplanation;
  /**
   * For a red base branch after the merge (decided 2026-11-21): the branch, the commit whose CI ran,
   * and the CI jobs that failed. That run may hold other people's merges too.
   */
  baseCi?: { branch: string; commit: string; failed: { workflow: string; job: string; url: string }[] };
  /**
   * For a base branch that holds jobs back (decided 2026-11-22), told once for the base: when the
   * first job starts waiting on its red CI jobs (`base-red`), and when they passed again and the jobs
   * go on (`base-fixed`). `job` is then the job whose look found it.
   */
  redBase?: { branch: string; checks: { workflow: string; job: string; url: string }[]; tests: string[]; jobs: string[] };
  dashboard: string;
}

/**
 * The daily look at the people's agent logins found something to do (DESIGN.md section 13, setup
 * decision 13): one notification a day for all of it, about people rather than a job.
 */
export interface LoginNotice {
  about: 'logins';
  problems: { email: string; tool: string; kind: 'missing' | 'failed' | 'ageing' | 'works'; found: string; remedy?: string }[];
  dashboard: string;
}

export type Notification = NotifyEvent | LoginNotice;

export type NotifyFormat = 'slack' | 'generic';

export interface NotifierOptions {
  format: NotifyFormat;
  webhookUrl: string;
  /** Stands in for the global fetch in tests. */
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/** Posts notifications to the webhook. A failure is thrown as a NotifyError, for the caller to log. */
export type Notifier = (event: Notification) => Promise<void>;

export class NotifyError extends Error {}

const HEADLINE: Record<NotifyAbout, string> = {
  parked: 'needs a person',
  'approval-needed': 'waits for a person to approve its pull request',
  'human-driven': 'is handed to a person to merge',
  merged: 'merged',
  cancelled: 'was cancelled',
  'base-ci-red': 'merged, and the CI of the base branch that contains it failed',
  'base-red': 'waits, because its base branch fails the same tests',
  'base-fixed': 'goes on, because its base branch passes again',
};

/** The body posted for the event, in the configured format. */
export function payload(format: NotifyFormat, event: Notification): unknown {
  if (format === 'generic') return { source: 'agentsatwork', ...event };
  if (event.about === 'logins') return { text: loginText(event).join('\n') };
  if (event.redBase !== undefined) return { text: redBaseText(event, event.redBase).join('\n') };
  const lines = [`AgentsAtWork: job ${event.job.name} in ${event.job.repo} ${HEADLINE[event.about]}.`];
  if (event.job.reason !== null && event.about !== 'merged' && event.about !== 'base-ci-red') lines.push(`Reason: ${event.job.reason}`);
  if (event.pullRequest !== null) lines.push(`Pull request: ${event.pullRequest}`);
  if (event.baseCi !== undefined) {
    lines.push(`The run on ${event.baseCi.branch} is of commit ${event.baseCi.commit.slice(0, 12)}, and may hold other merges too. Failed:`);
    for (const one of event.baseCi.failed) lines.push(`- ${one.workflow} / ${one.job}: ${one.url}`);
  }
  if (event.workBranch !== undefined) lines.push(`Its unfinished work: ${event.workBranch}`);
  lines.push(`Dashboard: ${event.dashboard}`);
  if (event.explanation !== undefined) lines.push('', explanationText(event.explanation, 'slack'));
  // Slack's incoming webhooks take a text field and show it as the message.
  return { text: lines.join('\n') };
}

/** The message for the daily look at the logins: each person's email, the tool, what was found, and the command. */
function loginText(notice: LoginNotice): string[] {
  const count = notice.problems.length;
  const lines = [`AgentsAtWork: the daily look at the people's agent logins found ${count === 1 ? 'one thing' : `${count} things`} to do.`];
  for (const problem of notice.problems) {
    lines.push(`- ${problem.email}: ${problem.found}`);
    if (problem.remedy !== undefined) lines.push(`  ${problem.remedy}`);
  }
  lines.push(`Dashboard: ${notice.dashboard}`);
  return lines;
}

/** The message for a base branch that holds jobs back, or lets them go on: about the base, not one job. */
function redBaseText(event: NotifyEvent, base: NonNullable<NotifyEvent['redBase']>): string[] {
  const repo = event.job.repo;
  const jobs = base.jobs.join(', ');
  const tests = base.tests.map((test) => `- ${test}`);
  const checks = base.checks.map((one) => `- ${one.workflow} / ${one.job}: ${one.url}`);
  if (event.about === 'base-fixed') {
    return [`AgentsAtWork: ${base.branch} in ${repo} passes again, so the jobs that waited on it go on: ${jobs}.`, 'Passed:', ...checks, `Dashboard: ${event.dashboard}`];
  }
  return [
    `AgentsAtWork: ${base.branch} in ${repo} is red, and jobs wait for it to be fixed instead of fixing it themselves: ${jobs}.`,
    `The tests that fail on ${base.branch}:`,
    ...tests,
    `Failed on ${base.branch}:`,
    ...checks,
    'Nothing else is done about it. The run may hold other people\'s merges too, so a person decides.',
    `Dashboard: ${event.dashboard}`,
  ];
}

/**
 * A notifier that posts to the webhook (decided 2026-09-19): one POST of JSON, no retry, no bot.
 * The URL is never part of an error message, since it is a secret.
 */
export function createNotifier(options: NotifierOptions): Notifier {
  const post = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;
  return async (event) => {
    let response: Response;
    try {
      response = await post(options.webhookUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload(options.format, event)),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const name = error instanceof Error ? error.name : 'Error';
      throw new NotifyError(name === 'TimeoutError' ? `the webhook did not answer within ${timeoutMs / 1000} seconds` : `the webhook could not be reached (${name})`);
    }
    if (!response.ok) throw new NotifyError(`the webhook answered ${response.status} ${response.statusText}`.trim());
  };
}
