import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { ForgeError } from '../../adapters/forge/forge.js';
import type { RateLimitWait } from '../../adapters/forge/github/calls.js';
import { MAX_NOTE_CHARS, followUpIssue, unfixed } from '../followup/followup.js';
import type { Config } from '../config/config.js';
import type { JobEvent } from '../machine/events.js';
import { machineGraph } from '../machine/graph.js';
import type { Logger } from '../log.js';
import { spendOf, type Spend } from '../sessions/spend.js';
import { DuplicateSpecError, JobNotFoundError, type JobStore, type NewJob } from '../store/job-store.js';
import { diffOf, reviewRounds, transcriptOf, type JobViewDeps } from './job-view.js';
import { dashboardAsset, dashboardPage, notBuilt, type StaticFile } from './static.js';
import { lastLoginRound } from '../people/health.js';
import { parse as parseYaml } from 'yaml';

export interface DashboardDeps {
  config: Config;
  store: JobStore;
  logger: Logger;
  /** Stops whatever is running for a job right now. Called after a cancel has changed the job's state. */
  abort?: (jobId: string) => boolean;
  /** The rate limits of the code host the runtime waits out now, per account. */
  waits?: () => RateLimitWait[];
  /**
   * Why a resume of the job is refused, or null when it may go on (decided 2026-11-21): a park only
   * a person's answer can lift, with nothing new since.
   */
  resumeRefusal?: (jobId: string) => Promise<string | null>;
  /** Where the job page reads diffs and transcripts from (DESIGN.md section 14, item 5). */
  jobView: Omit<JobViewDeps, 'store'>;
  /** The dashboard's own address, which a filed finding's issue links the job's page by. */
  dashboardUrl: string;
  /**
   * Files a finding nobody fixed as an issue assigned to the coder (decided 2026-11-21, DESIGN.md
   * section 14 item 7). Absent when the tracker cannot file issues.
   */
  fileIssue?: (repo: string, text: { title: string; body: string }) => Promise<{ number: number; url: string }>;
  /** The clock the People page counts today and the last days by. For tests. */
  now?: () => Date;
  /**
   * The folder of the built dashboard (decided 2026-11-28): `BUILT_DASHBOARD` in the runtime, a
   * folder of their own in the tests. When it holds no build, every dashboard address says so.
   */
  dashboardDir: string;
}

const NO_SPEND: Spend = { costUsd: 0, tokens: 0, turns: 0 };

/**
 * Whether a job has come to the end of a dry run (decided by Kristian, 2026-11-28): waiting on CI
 * for a pull request that was never opened, so nothing comes after. Only a pull request opened for
 * real has a row, and only the open pull request's states follow AwaitingCi, which a dry-run job
 * never leaves since its pull request is never asked about.
 */
/**
 * The address of the issue a job was taken from, which the dashboard links to (2026-11-28). The
 * tracker is GitHub's issues, the only one there is, so it is built the way the effects build it.
 */
function issueUrl(job: { repo: string; issueNumber: number | null }): string | null {
  return job.issueNumber === null ? null : `https://github.com/${job.repo}/issues/${job.issueNumber}`;
}

function dryRunEnded(job: { state: string }, opened: boolean): boolean {
  return job.state === 'AwaitingCi' && !opened;
}

/** A request the caller got wrong. The message is sent back as it is. */
class RequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly problems?: string[],
  ) {
    super(message);
  }
}

/**
 * The read surface of the runtime (DESIGN.md section 10): a page over the job rows and the ledger,
 * and the JSON endpoints behind it. A stub in M0: the job list, one job with its ledger, a health
 * check. In dry run it also carries the dev endpoints that drive a job by injected events
 * (safety invariant 3), since nothing else reports events yet.
 */
export function createDashboard(deps: DashboardDeps): Server {
  return createServer((request, response) => {
    handle(deps, request, response).catch((error: unknown) => {
      if (error instanceof RequestError) {
        return send(response, error.status, { error: error.message, ...(error.problems ? { problems: error.problems } : {}) });
      }
      if (error instanceof JobNotFoundError) return send(response, 404, { error: error.message });
      if (error instanceof DuplicateSpecError) return send(response, 409, { error: error.message });
      deps.logger.error('request failed', { method: request.method, url: request.url, error: String(error) });
      send(response, 500, { error: 'internal error' });
    });
  });
}

async function handle(deps: DashboardDeps, request: IncomingMessage, response: ServerResponse): Promise<void> {
  const { config, store, abort, waits, resumeRefusal, jobView } = deps;
  // With a token configured it is checked on every request, the health check included.
  const token = config.dashboard.accessToken;
  if (token !== undefined && !bearerMatches(request, token)) {
    response.setHeader('WWW-Authenticate', 'Bearer');
    throw new RequestError(401, 'access token required');
  }

  const method = request.method ?? 'GET';
  const url = new URL(request.url ?? '/', 'http://runtime');
  const parts = url.pathname.split('/').filter((part) => part !== '');
  const route = `${method} /${parts.map((part, index) => (isId(parts, index) ? ':id' : isSessionNumber(parts, index) ? ':n' : isFindingId(parts, index) ? ':finding' : part)).join('/')}`;

  // The dashboard's built files: its scripts, styles, and fonts.
  if (method === 'GET' && parts.length === 3 && parts[0] === 'dashboard' && parts[1] === 'assets') {
    const asset = dashboardAsset(deps.dashboardDir, parts[2]!);
    if (asset === null) throw new RequestError(404, `nothing at ${method} ${request.url}`);
    return serveFile(response, asset);
  }

  switch (route) {
    case 'GET /':
      response.writeHead(302, { Location: '/dashboard' }).end();
      return;
    case 'GET /healthz':
      return send(response, 200, { status: 'healthy' });
    // Each page of the dashboard is the same built page; its own router draws the one asked for.
    // These addresses are linked from notifications and filed issues, so they stay as they are.
    case 'GET /dashboard':
    case 'GET /dashboard/people':
    case 'GET /dashboard/settings':
    case 'GET /dashboard/teampack':
    case 'GET /dashboard/architecture':
    case 'GET /dashboard/jobs/:id': {
      const page = dashboardPage(deps.dashboardDir);
      if (page === null) throw new RequestError(503, notBuilt(deps.dashboardDir));
      return serveFile(response, page);
    }
    case 'GET /jobs': {
      // What each job has spent on sessions over its whole life, as booked.
      const spend = await store.spendByJob();
      // How many findings nobody fixed wait for a person's decision, per merged job (decided 2026-11-21).
      const undecided = await store.undecidedFindings();
      const opened = await store.withPullRequest();
      const jobs = (await store.list()).map((job) => ({
        ...job,
        spend: spend.get(job.id) ?? NO_SPEND,
        undecidedFindings: undecided.get(job.id) ?? 0,
        dryRunEnded: dryRunEnded(job, opened.has(job.id)),
        issueUrl: issueUrl(job),
      }));
      const waiting = (waits?.() ?? []).map((wait) => ({ account: wait.account, limit: wait.limit, until: wait.until.toISOString() }));
      return send(response, 200, { dryRun: config.dryRun, waiting, jobs });
    }
    case 'GET /people':
      return send(response, 200, await peopleView(deps));
    case 'GET /settings':
      return send(response, 200, settingsView(config));
    case 'GET /teampack':
      return send(response, 200, teampackView(config));
    // The state machine as data, which the Architecture page draws (decided by Kristian, 2026-11-29).
    case 'GET /machine':
      return send(response, 200, machineGraph());
    case 'GET /jobs/:id': {
      const id = parts[1]!;
      const job = await store.get(id);
      const sessions = await store.sessions(id);
      const ledger = await store.ledger(id);
      const pullRequest = await store.pullRequestOf(id);
      return send(response, 200, {
        job: { ...job, spend: spendOf(sessions), dryRunEnded: dryRunEnded(job, pullRequest !== null), issueUrl: issueUrl(job) },
        ledger,
        sessions,
        // What the job page shows beside the ledger: each review round, and every finding with
        // the engineer's latest answer.
        rounds: reviewRounds(ledger),
        findings: await store.findings(id),
        pullRequest,
      });
    }
    case 'GET /jobs/:id/diff': {
      const which = url.searchParams.get('round');
      if (which === null || (which !== 'now' && !/^[1-9]\d*$/.test(which))) throw new RequestError(400, 'round must be a review round number, or now');
      const deps = { ...jobView, store };
      return send(response, 200, await diffOf(deps, await store.get(parts[1]!), which === 'now' ? 'now' : Number(which)));
    }
    case 'GET /jobs/:id/sessions/:n/transcript': {
      const job = await store.get(parts[1]!);
      // A session is named by its place among the job's runs, oldest first, from 1.
      const run = (await store.sessions(job.id))[Number(parts[3]) - 1];
      if (!run) throw new RequestError(404, `job ${job.name} has no session ${parts[3]}`);
      const view = transcriptOf({ ...jobView, store }, job, run.transcriptPath, run.harness);
      if ('missing' in view) throw new RequestError(404, view.missing);
      return send(response, 200, { ended: run.endedAt !== null, ...view });
    }
    // What a person does to a job (DESIGN.md section 10). The state machine decides whether it applies.
    case 'POST /jobs/:id/cancel': {
      const result = await store.apply(parts[1]!, { type: 'CancelRequested', by: 'dashboard' });
      if (!result.accepted) return send(response, 409, { accepted: false, why: result.why });
      // The job is cancelled already. This ends the session that may still be running for it.
      const stopped = abort?.(parts[1]!) ?? false;
      return send(response, 200, { accepted: true, stopped, job: await store.get(parts[1]!) });
    }
    case 'POST /jobs/:id/resume': {
      const refused = (await resumeRefusal?.(parts[1]!)) ?? null;
      if (refused !== null) return send(response, 409, { accepted: false, why: refused });
      const result = await store.apply(parts[1]!, { type: 'ResumeRequested', by: 'dashboard' });
      if (!result.accepted) return send(response, 409, { accepted: false, why: result.why });
      return send(response, 200, { accepted: true, job: await store.get(parts[1]!) });
    }
    // An attended job waits in AwaitingApproval before its first push (DESIGN.md section 5):
    // approve opens the pull request, decline ends the job with the branch left local.
    case 'POST /jobs/:id/approve':
    case 'POST /jobs/:id/decline': {
      const type = parts[2] === 'approve' ? 'Approved' : 'Declined';
      const result = await store.apply(parts[1]!, { type, by: 'dashboard' });
      if (!result.accepted) return send(response, 409, { accepted: false, why: result.why });
      return send(response, 200, { accepted: true, job: await store.get(parts[1]!) });
    }
    // A person's decision on a finding nobody fixed, once its job merged (DESIGN.md section 14 item 7).
    case 'POST /jobs/:id/findings/:finding/file':
    case 'POST /jobs/:id/findings/:finding/dismiss':
    case 'POST /jobs/:id/findings/:finding/undismiss':
      return send(response, 200, await followUp(deps, parts[1]!, decodeURIComponent(parts[3]!), parts[4] as 'file' | 'dismiss' | 'undismiss', request));
  }

  if (config.dryRun) {
    switch (route) {
      case 'POST /dev/jobs':
        return send(response, 201, { job: await store.create(newJob(await body(request), config)) });
      case 'POST /dev/jobs/:id/events': {
        const event = await body(request);
        if (typeof event.type !== 'string') throw new RequestError(400, 'an event needs a "type"');
        // Whether the repository asks for approval is never implied, not even by a hand-made event.
        if (event.type === 'WorktreeReady' && event.approval !== 'required' && event.approval !== 'not_required') {
          throw new RequestError(400, 'WorktreeReady needs "approval": "required" or "not_required"');
        }
        const result = await store.apply(parts[2]!, event as unknown as JobEvent);
        if (!result.accepted) return send(response, 409, { accepted: false, why: result.why });
        return send(response, 200, { accepted: true, from: result.from, to: result.to, job: await store.get(parts[2]!) });
      }
    }
  }
  throw new RequestError(404, `nothing at ${method} ${request.url}`);
}

const DAY_MS = 86_400_000;

/**
 * The runtime config file as it is on disk, for the Settings page (asked for by Kristian,
 * 2026-11-29). The file holds no secrets: they live in the env file it names, and the config
 * refuses a connection string in it. The runtime read the file when it started, so a change made
 * since shows here before it takes effect.
 */
function settingsView(config: Config): unknown {
  let text: string;
  try {
    text = readFileSync(config.file, 'utf8');
  } catch (error) {
    throw new RequestError(500, `cannot read the config file ${config.file}: ${(error as Error).message}`);
  }
  return { file: config.file, settings: parseYaml(text) ?? {} };
}

/** The largest file of the teampack whose text the TeamPack page shows; a larger one shows its size only. */
const TEAMPACK_TEXT_BYTES = 256 * 1024;

/**
 * The teampack folder as it is on disk, for the TeamPack page (asked for by Kristian, 2026-11-29):
 * its `teampack.yaml` parsed, and every file in it with its text, hidden files and folders such as
 * `.git` left out. Like the config, the runtime reads the teampack when it starts or brings it up
 * to date before a job, so what shows here may be newer than what a running job uses.
 */
function teampackView(config: Config): unknown {
  const dir = config.teampack;
  let settings: unknown;
  try {
    settings = parseYaml(readFileSync(join(dir, 'teampack.yaml'), 'utf8')) ?? {};
  } catch (error) {
    throw new RequestError(500, `cannot read the teampack at ${dir}: ${(error as Error).message}`);
  }
  const files: { path: string; bytes: number; text: string | null }[] = [];
  const walk = (folder: string, prefix: string): void => {
    for (const entry of readdirSync(folder, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith('.')) continue;
      const path = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      const full = join(folder, entry.name);
      if (entry.isDirectory()) walk(full, path);
      else if (entry.isFile()) {
        const bytes = statSync(full).size;
        files.push({ path, bytes, text: bytes <= TEAMPACK_TEXT_BYTES ? readFileSync(full, 'utf8') : null });
      }
    }
  };
  walk(dir, '');
  return { dir, settings, files };
}

/**
 * Spend per person (setup decision 14): each person on the list, then anyone whose jobs ran and
 * who is no longer on it, then the jobs that name nobody. Today counts from midnight on the
 * runtime's clock. Each listed person carries what the last daily look at their logins found.
 */
async function peopleView(deps: DashboardDeps): Promise<unknown> {
  const { config, store } = deps;
  const now = deps.now?.() ?? new Date();
  const midnight = new Date(now);
  midnight.setHours(0, 0, 0, 0);
  const since = [midnight.toISOString(), new Date(now.getTime() - 7 * DAY_MS).toISOString(), new Date(now.getTime() - 30 * DAY_MS).toISOString()];
  const spend = await store.spendByPerson(since);
  const round = lastLoginRound(config.peopleDir);
  const windows = (email: string | null) => {
    const figures = spend.get(email === null ? null : email.toLowerCase());
    const [today, week, month] = since.map((from, index) => figures?.[index] ?? { since: from, jobs: 0, sessions: 0, costUsd: 0, tokens: 0, turns: 0 });
    return { today, week, month };
  };
  const listed = config.people.map((person) => ({
    email: person.email,
    github: person.github,
    listed: true,
    logins: round?.findings.filter((finding) => finding.email.toLowerCase() === person.email.toLowerCase()) ?? [],
    ...windows(person.email),
  }));
  const known = new Set(config.people.map((person) => person.email.toLowerCase()));
  const gone = [...spend.keys()].filter((email): email is string => email !== null && !known.has(email)).sort();
  const others = [...gone, ...(spend.has(null) ? [null] : [])].map((email) => ({ email, github: null, listed: false, logins: [], ...windows(email) }));
  return { checkedAt: round?.at ?? null, people: [...listed, ...others] };
}

/** The path segment after `jobs` is a job id. */
function isId(parts: string[], index: number): boolean {
  return index > 0 && parts[index - 1] === 'jobs';
}

/** The path segment after a job's `sessions` is a session's number. */
function isSessionNumber(parts: string[], index: number): boolean {
  return index > 2 && parts[index - 1] === 'sessions' && parts[index - 3] === 'jobs' && /^[1-9]\d*$/.test(parts[index]!);
}

/** The path segment after a job's `findings` is a finding's id, as `reviewer-2-1`. */
function isFindingId(parts: string[], index: number): boolean {
  return index > 2 && parts[index - 1] === 'findings' && parts[index - 3] === 'jobs';
}

/**
 * File a finding nobody fixed as an issue that becomes a job, dismiss it, or bring a dismissed one
 * back (decided 2026-11-21). Only on a merged job, whose code the finding names is on the base
 * branch; a refusal says why, with 409.
 */
async function followUp(deps: DashboardDeps, jobId: string, findingId: string, action: 'file' | 'dismiss' | 'undismiss', request: IncomingMessage): Promise<unknown> {
  const { store } = deps;
  const job = await store.get(jobId);
  const finding = (await store.findings(jobId)).find((one) => one.id === findingId);
  if (!finding) throw new RequestError(404, `job ${job.name} has no finding ${findingId}`);
  const answer = async () => ({ finding: (await store.findings(jobId)).find((one) => one.id === findingId) });
  if (job.state !== 'Merged') throw new RequestError(409, `job ${job.name} has not merged, so the code finding ${findingId} names is not on the base branch yet`);
  if (!unfixed(finding)) throw new RequestError(409, `finding ${findingId} was fixed`);
  const decided = () => {
    const now = finding.followUp;
    if (now?.decision === 'filed') return `finding ${findingId} is filed already, as issue #${now.issue}`;
    if (now?.decision === 'dismissed') return `finding ${findingId} is dismissed already`;
    return `finding ${findingId} is being filed already`;
  };

  if (action === 'undismiss') {
    if (!(await store.undoFollowUp(jobId, findingId, 'dismissed'))) throw new RequestError(409, `finding ${findingId} is not dismissed`);
    deps.logger.info('a dismissed finding waits for a decision again', { jobId, finding: findingId });
    return answer();
  }
  if (action === 'dismiss') {
    if (!(await store.decideFollowUp(jobId, findingId, 'dismissed'))) throw new RequestError(409, decided());
    deps.logger.info('a finding nobody fixed was dismissed', { jobId, finding: findingId });
    return answer();
  }

  const input = await body(request);
  if (input.note !== undefined && typeof input.note !== 'string') throw new RequestError(400, 'note must be text');
  const note = (input.note as string | undefined) ?? '';
  if (note.length > MAX_NOTE_CHARS) throw new RequestError(400, `the note is longer than ${MAX_NOTE_CHARS} characters`);
  if (deps.config.dryRun) throw new RequestError(409, 'the runtime runs dry, and files no issue');
  if (!deps.fileIssue) throw new RequestError(409, 'the tracker cannot file issues');
  if (!(await store.decideFollowUp(jobId, findingId, 'filing'))) throw new RequestError(409, decided());
  const pullRequest = await store.pullRequestOf(jobId);
  const text = followUpIssue({ finding, repo: job.repo, pullRequest: pullRequest?.url ?? null, jobPage: `${deps.dashboardUrl}/jobs/${job.id}`, note });
  let issue: { number: number; url: string };
  try {
    issue = await deps.fileIssue(job.repo, text);
  } catch (error) {
    await store.undoFollowUp(jobId, findingId, 'filing');
    if (error instanceof ForgeError) throw new RequestError(502, `the issue could not be filed: ${error.message}`);
    throw error;
  }
  await store.followUpFiled(jobId, findingId, issue);
  deps.logger.info('a finding nobody fixed was filed as an issue', { jobId, finding: findingId, issue: issue.url });
  return answer();
}

function bearerMatches(request: IncomingMessage, token: string): boolean {
  const header = request.headers.authorization ?? '';
  const given = header.startsWith('Bearer ') ? header.slice('Bearer '.length) : '';
  // Hashed first so the comparison takes the same time whatever the lengths are.
  const digest = (value: string) => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(given), digest(token));
}

const MAX_BODY_BYTES = 1024 * 1024;

async function body(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new RequestError(413, 'request body too large');
    chunks.push(chunk as Buffer);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new RequestError(400, 'request body is not valid JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new RequestError(400, 'request body must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

/** Every field must be stated, and the repo must be on the allow list exactly as written there. */
function newJob(input: Record<string, unknown>, config: Config): NewJob {
  const problems: string[] = [];
  const oneOf = <T extends string>(key: string, allowed: readonly T[]): T => {
    if (!allowed.includes(input[key] as T)) problems.push(`${key}: expected one of: ${allowed.join(', ')}`);
    return input[key] as T;
  };
  const boolean = (key: string): boolean => {
    if (typeof input[key] !== 'boolean') problems.push(`${key}: expected true or false`);
    return input[key] as boolean;
  };

  const { repo } = input;
  if (typeof repo !== 'string') problems.push('repo: expected owner/name');
  else if (!config.repos.includes(repo)) problems.push(`repo: ${repo} is not in the allow list of ${config.file}`);

  const job: NewJob = {
    // A job made here has no spec file, so nothing to compare it with.
    specHash: null,
    repo: repo as string,
    flow: oneOf('flow', ['brownfield', 'greenfield']),
    autoMerge: boolean('autoMerge'),
    approvalRequired: boolean('approvalRequired'),
  };
  if (problems.length > 0) throw new RequestError(400, 'not a valid job', problems);
  return job;
}

function serveFile(response: ServerResponse, file: StaticFile): void {
  response
    .writeHead(200, {
      'Content-Type': file.type,
      'Cache-Control': file.immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
      'X-Content-Type-Options': 'nosniff',
    })
    .end(file.body);
}

function send(response: ServerResponse, status: number, payload: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(payload));
}
