import { randomUUID } from 'node:crypto';
import type { Selectable, Transaction } from 'kysely';
import type { EffectSpec } from '../machine/effects.js';
import type { JobEvent, RedBaseCheck } from '../machine/events.js';
import type { Flow, JobSnapshot } from '../machine/job.js';
import { transition, type TransitionResult } from '../machine/machine.js';
import { COUNTERS, zeroCounters, type Counters, type Policy } from '../machine/policy.js';
import { SESSION_STATES, isTerminal, type State } from '../machine/states.js';
import { entryEffects } from '../machine/table.js';
import { RateLimited } from '../../adapters/forge/forge.js';
import type { SessionResult } from '../../adapters/harness/harness.js';
import type { ProcessHandle } from '../executor/executor.js';
import { stdoutLogger, type Logger } from '../log.js';
import type { Answer } from '../sessions/answers.js';
import type { FollowUp, JobFinding } from '../sessions/findings.js';
import { figuresOf, spendOf, spendSince, type Spend } from '../sessions/spend.js';
import type { Finding, Severity } from '../sessions/verdict.js';
import type { Db } from './database.js';
import type { Database, EffectsTable, FiledIssuesTable, FindingsTable, JobEventsTable, JobsTable, PullRequestsTable, SessionsTable } from './schema.js';

export interface NewJob {
  /** A hash of the spec's text (`specHash`), or null for a job made with no spec file. */
  specHash: string | null;
  repo: string;
  flow: Flow;
  autoMerge: boolean;
  approvalRequired: boolean;
  /** The issue of `repo` the job is taken from (decided 2026-11-07). Left out for a job from the inbox. */
  issueNumber?: number;
  /**
   * The email of the person whose agent logins run the job (setup decision 5), fixed now. Left out
   * only for a job that runs no session, as the dev endpoint and the tests make.
   */
  person?: string;
  /** The spec's title, shown on the dashboard. Left out only for a job with no spec, as the dev endpoint and the tests make. */
  title?: string;
}

export interface Job extends JobSnapshot {
  id: string;
  /**
   * Made by the runtime from the id (decided 2026-10-17), and what the job's folders, worktree, and
   * branch are named by. A job from before then keeps the spec id it was named by.
   */
  name: string;
  specHash: string | null;
  repo: string;
  /** The job's own branch and worktree, once worktree preparation has made them. */
  branch: string | null;
  worktreePath: string | null;
  /** The commit the last review round saw, null before any round completed (decided 2026-11-01). */
  reviewedHead: string | null;
  /**
   * Where the last pushed round ended (decided 2026-11-23): the commit pushed, carried over a clean
   * merge of the base. The proof of a later round undoes only what changed since. Null before the
   * first push.
   */
  provedHead: string | null;
  /** The issue the job was taken from, null for a job from the inbox. */
  issueNumber: number | null;
  /** The job's state its issue was last told about, null until then. */
  issueSynced: State | null;
  /** The email, in lower case, of the person whose agent logins run the job. Null when it names none. */
  person: string | null;
  /** The spec's title, the issue's for a job from an issue. Null for a job from before titles were kept. */
  title: string | null;
  /**
   * The teampack commit the job runs under, kept to its end (DESIGN.md section 14, item 11, decision
   * (d)). Null while the teampack is a plain folder, and for a job that started while it was one.
   */
  teampackCommit: string | null;
  /** The number of the pull request the job took over (assumption 123), null for any other job. */
  takenOverPr: number | null;
  /** The code host's id of the event that added the label the job was taken over by. */
  labelEvent: string | null;
  /** The job's state its taken-over pull request was last told about, null until then. */
  prSynced: State | null;
  version: number;
  createdAt: string;
  updatedAt: string;
  endedAt: string | null;
}

/** The teampack's repository as the runtimes last found it (DESIGN.md section 14, item 11, decision (h)). */
export interface TeampackState {
  goodCommit: string | null;
  goodAt: string | null;
  failedCommit: string | null;
  failedReason: string | null;
  failedAt: string | null;
}

export type LedgerKind = 'JobReceived' | 'Transition' | 'EffectExecuted' | 'EffectFailed' | 'EffectDeferred';

export interface LedgerEntry {
  seq: number;
  at: string;
  kind: LedgerKind;
  eventType: string | null;
  from: State | null;
  to: State | null;
  detail: Record<string, unknown>;
}

export interface PendingEffect {
  id: string;
  jobId: string;
  spec: EffectSpec;
  attempts: number;
  /** When the effect was asked for: for the checks after a merge, the merge. */
  createdAt: string;
}

/**
 * An effect that waits on something outside, such as a CI run that has not ended, and is to run
 * again at `until` (decided 2026-11-21, for the checks after a merge). It spends no attempt and
 * writes nothing to the ledger, since it may wait every minute for two hours.
 */
export class NotYet extends Error {
  constructor(
    message: string,
    readonly until: Date,
  ) {
    super(message);
  }
}

/** An issue a check after a merge filed. */
export interface FiledIssue {
  repo: string;
  check: string;
  scope: string;
  issueNumber: number;
  jobId: string;
  filedAt: string;
}

export interface NewSessionRun {
  jobId: string;
  label: string;
  role: string;
  harness: string;
  sessionId: string;
  transcriptPath: string;
}

/** One run of an agent session, as booked. Cost and tokens are of the session so far; turns of this run. */
export interface BookedSession extends NewSessionRun {
  startedAt: string;
  endedAt: string | null;
  isError: boolean | null;
  errorKind: string | null;
  costUsd: number | null;
  tokens: number | null;
  turns: number;
  model: string | null;
}

/** What one person's jobs spent since a moment: the jobs and sessions with a run since then, and their spend. */
export interface PersonSpend extends Spend {
  since: string;
  jobs: number;
  sessions: number;
}

export type PullRequestState = 'open' | 'merged' | 'closed';

/** A job's pull request on the code host, as kept in the `pull_requests` table. */
export interface JobPullRequest {
  jobId: string;
  repo: string;
  number: number;
  url: string;
  baseBranch: string;
  headBranch: string;
  state: PullRequestState;
  /**
   * The checks the pull request must pass, fixed when it was opened: a later change to the ruleset
   * or the repo config does not move the goal of a job under way. Empty never means green.
   */
  requiredChecks: string[];
  /**
   * The commit the pipeline's last push replaced on the code host, null until a push replaces one.
   * While the code host still names it as the head, what it says about conflicts and checks is
   * about that old commit (decided 2026-10-17).
   */
  replacedHead: string | null;
  /** The code host's number for the newest change request of a person the job has acted on. */
  handledChangeRequest: number | null;
  /** The same for questions. */
  handledQuestion: number | null;
  /**
   * The title, and the runtime's part of the description between its markers, as the runtime last
   * wrote them (decided 2026-11-22). Null for a pull request opened before the runtime kept them.
   */
  written: { title: string; part: string } | null;
  /** When the runtime stopped updating the description because a person edited its part, and said so. */
  descriptionStopped: string | null;
  openedAt: string;
  updatedAt: string;
}

/** What a review round came to, for the store to keep: its word on the earlier findings, and the new ones under their ids. */
export interface ReviewRound {
  /** The commit the round reviewed, the worktree's HEAD when it started. */
  head: string;
  resolved: string[];
  stillOpen: { id: string; reply: string }[];
  raised: (Finding & { id: string; role: string; round: number; advisory?: boolean })[];
  /** How many open findings go back to the engineer after this round. */
  fixable: number;
}

/** What a job that takes over a pull request is made with (DESIGN.md section 15, assumption 123). */
export interface NewTakenOverJob {
  repo: string;
  /** The email of the person who added the label, whose agent logins run the job (d). */
  person: string;
  /** The pull request's title. */
  title: string;
  /** The code host's id of the event that added the label. */
  labelEvent: string;
  pullRequest: {
    number: number;
    url: string;
    baseBranch: string;
    headBranch: string;
    /** The pull request's head when it was taken over. */
    headSha: string;
    /** Pinned now, as at opening (t). */
    requiredChecks: readonly string[];
  };
}

/** A job that has not ended has the pull request already. */
export class PullRequestTakenError extends Error {
  constructor(
    readonly repo: string,
    readonly number: number,
  ) {
    super(`a job that has not ended has ${repo}#${number} already`);
  }
}

/** The same spec, to the letter, already has a job that has not ended. */
export class DuplicateSpecError extends Error {
  constructor(readonly specHash: string) {
    super(`a job for the same spec is still running`);
  }
}

/** Another writer changed the job between our read and our write. The caller retries. */
export class ConcurrencyError extends Error {
  constructor(jobId: string) {
    super(`job ${jobId} was changed by another writer`);
  }
}

export class JobNotFoundError extends Error {
  constructor(jobId: string) {
    super(`no job ${jobId}`);
  }
}

/** How a run is marked that the runtime died under. */
export const INTERRUPTED = 'interrupted';

/**
 * How a run is marked that an orderly stop of the runtime cut off. While the runtime stops, the run
 * keeps no end time, so the next start recovers it; this mark says the recovery is not the job's.
 */
export const STOPPED = 'stopped';

/** A job's progress is not written once the runtime has begun to stop: the next start takes it up. */
export class RuntimeStopping extends Error {
  constructor() {
    super('the runtime is stopping; the work under way is taken up at the next start');
  }
}

/** The effect kinds that run agent sessions. A session that was cut off was running for one of these. */
const SESSION_EFFECTS = ['session', 'review', 'recover-session'];

/** Failed effects retry with backoff this many times, then park the job. */
const MAX_EFFECT_ATTEMPTS = 5;

/** A finding's issue still being filed after this long was left by a runtime that stopped in the middle. */
const FILING_STALE_MS = 10 * 60_000;

/** A job's name is the start of its id: eight hex digits, about four billion names. */
export const JOB_NAME_LENGTH = 8;

type Trx = Transaction<Database>;

/**
 * The only writer of control state. One rule carries the design: a transition, its ledger events,
 * and its pending effects commit in one transaction, or none of them do.
 */
export interface JobStoreOptions {
  now?: () => Date;
  /** Where a new job's id comes from; a random UUID unless a test needs names it can know. */
  newId?: () => string;
  logger?: Logger;
  /**
   * Who this runtime is among the runtimes that share the database (DESIGN.md section 8). It must
   * stay the same across restarts of one runtime, so a restart finds its own jobs still its own.
   */
  runnerId?: string;
  /** How long a hold on a job lasts without being renewed. */
  leaseMs?: number;
}

/** How long a hold on a job lasts unless renewed, and how long past that before another runtime takes it. */
export const LEASE_MS = 5 * 60_000;
export const LEASE_GRACE_MS = 2 * 60_000;

/** The runner id of a store that was given none: one runtime alone on its database. */
export const LOCAL_RUNNER = 'local';

export class JobStore {
  private readonly now: () => Date;
  private readonly newId: () => string;
  private readonly logger: Logger;
  readonly runnerId: string;
  private readonly leaseMs: number;
  private stopping = false;

  /**
   * `policy` is the caps and switches every job runs under, or, with a teampack per job (DESIGN.md
   * section 14, item 11), what gives them for the teampack commit a job runs under.
   */
  constructor(
    private readonly db: Db,
    private readonly policy: Policy | ((teampackCommit: string | null) => Policy),
    options: JobStoreOptions = {},
  ) {
    this.now = options.now ?? (() => new Date());
    this.newId = options.newId ?? randomUUID;
    this.logger = options.logger ?? stdoutLogger;
    this.runnerId = options.runnerId ?? LOCAL_RUNNER;
    this.leaseMs = options.leaseMs ?? LEASE_MS;
  }

  /**
   * Called first when the runtime stops on purpose (a restart, an update). From then on no job
   * moves: no event is applied and no effect is settled, and a session that ends keeps no end time,
   * marked as stopped. What was under way is still pending at the next start, and a cut-off session
   * is recovered there without using the job's session recoveries (decided by Kristian on 2026-11-28).
   */
  beginStop(): void {
    this.stopping = true;
  }

  private leaseUntil(): string {
    return new Date(this.now().getTime() + this.leaseMs).toISOString();
  }

  /**
   * Hold every job that has not ended and is this runtime's to hold (DESIGN.md section 8): its own,
   * renewed when half its lease has run; one nobody holds; and one whose holder let its lease run
   * out more than a grace period ago, which is taken over. One statement, so two runtimes never
   * both take a job. Answers the ids of the jobs taken over from another runtime, whose sessions
   * were cut off when that runtime stopped.
   */
  async claimJobs(): Promise<string[]> {
    const now = this.now();
    const renewBefore = new Date(now.getTime() + this.leaseMs / 2).toISOString();
    const expiredBefore = new Date(now.getTime() - LEASE_GRACE_MS).toISOString();
    const others = await this.db
      .selectFrom('jobs')
      .select(['id', 'runner_id'])
      .where('ended_at', 'is', null)
      .where('runner_id', 'is not', null)
      .where('runner_id', '!=', this.runnerId)
      .where('lease_until', '<', expiredBefore)
      .execute();
    const claimed = await this.db
      .updateTable('jobs')
      .set({ runner_id: this.runnerId, lease_until: this.leaseUntil() })
      .where('ended_at', 'is', null)
      .where((eb) =>
        eb.or([
          eb('runner_id', 'is', null),
          eb.and([eb('runner_id', '=', this.runnerId), eb.or([eb('lease_until', 'is', null), eb('lease_until', '<', renewBefore)])]),
          eb.and([eb('runner_id', '!=', this.runnerId), eb('lease_until', '<', expiredBefore)]),
        ]),
      )
      .returning('id')
      .execute();
    const taken = new Set(claimed.map((row) => row.id));
    const adopted = others.filter((row) => taken.has(row.id));
    for (const row of adopted) this.logger.info('took over a job whose runtime let its lease run out', { jobId: row.id, from: row.runner_id });
    return adopted.map((row) => row.id);
  }

  /**
   * Renew the leases of this runtime's own jobs once half their lease has run, and take nothing
   * else: what a paused runtime does, so its jobs stay its own and no other runtime takes them over
   * while the STOP file is there.
   */
  async renewLeases(): Promise<void> {
    const renewBefore = new Date(this.now().getTime() + this.leaseMs / 2).toISOString();
    await this.db
      .updateTable('jobs')
      .set({ lease_until: this.leaseUntil() })
      .where('ended_at', 'is', null)
      .where('runner_id', '=', this.runnerId)
      .where((eb) => eb.or([eb('lease_until', 'is', null), eb('lease_until', '<', renewBefore)]))
      .execute();
  }

  /** Whether this runtime holds the job: only the holder works on it, since its worktree is on the holder's machine. */
  async holds(jobId: string): Promise<boolean> {
    const row = await this.db.selectFrom('jobs').select('runner_id').where('id', '=', jobId).executeTakeFirst();
    return row !== undefined && (row.runner_id === null || row.runner_id === this.runnerId);
  }

  /** The time by the clock every row of this store is stamped with. */
  time(): Date {
    return this.now();
  }

  /**
   * Make a job, named by the start of its new id. The rare id whose start another job's name has
   * already is drawn again; a spec whose exact text a live job has is refused.
   */
  async create(input: NewJob): Promise<Job> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.insertJob(input);
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
        if (input.specHash !== null && (await this.liveJobOf(input.specHash))) throw new DuplicateSpecError(input.specHash);
        if (attempt === 3) throw error;
      }
    }
  }

  /** The job that has not ended and was made from a spec with this hash, if there is one. */
  async liveJobOf(specHash: string): Promise<Job | null> {
    const row = await this.db.selectFrom('jobs').selectAll().where('spec_hash', '=', specHash).where('ended_at', 'is', null).executeTakeFirst();
    return row ? toJob(row) : null;
  }

  /** The newest job taken from this issue, if there is one. */
  async latestJobOfIssue(repo: string, issue: number): Promise<Job | null> {
    const row = await this.db
      .selectFrom('jobs')
      .selectAll()
      .where('repo', '=', repo)
      .where('issue_number', '=', issue)
      .orderBy('created_at', 'desc')
      .executeTakeFirst();
    return row ? toJob(row) : null;
  }

  /**
   * The jobs taken from an issue that the issue is still to hear about: every one that has not
   * ended, and an ended one until its issue was told how it ended.
   */
  async issueJobs(): Promise<Job[]> {
    const rows = await this.db
      .selectFrom('jobs')
      .selectAll()
      .where('issue_number', 'is not', null)
      .where((eb) => eb.or([eb('runner_id', 'is', null), eb('runner_id', '=', this.runnerId)]))
      .where((eb) => eb.or([eb('ended_at', 'is', null), eb('issue_synced', 'is', null), eb('issue_synced', '!=', eb.ref('state'))]))
      .orderBy('created_at')
      .execute();
    return rows.map(toJob);
  }

  /** Remember that the job's issue was told about `state`. */
  async issueSynced(jobId: string, state: State): Promise<void> {
    await this.db.updateTable('jobs').set({ issue_synced: state }).where('id', '=', jobId).execute();
  }

  /**
   * Make a job that takes over a pull request someone else opened (DESIGN.md section 15, assumption
   * 123), with its pull request on record from the start, in one transaction. Refused with
   * `PullRequestTakenError` when a job that has not ended has the pull request already, as when
   * another runtime on the same database took it first.
   */
  async createTakenOver(input: NewTakenOverJob): Promise<Job> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.insertTakenOver(input);
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
        if (await this.liveJobOfPullRequest(input.repo, input.pullRequest.number)) throw new PullRequestTakenError(input.repo, input.pullRequest.number);
        if (attempt === 3) throw error;
      }
    }
  }

  private async insertTakenOver(input: NewTakenOverJob): Promise<Job> {
    const id = this.newId();
    const at = this.now().toISOString();
    const name = id.slice(0, JOB_NAME_LENGTH);
    const pr = input.pullRequest;
    await this.db.transaction().execute(async (trx) => {
      await trx
        .insertInto('jobs')
        .values({
          id,
          name,
          spec_hash: null,
          repo: input.repo,
          // A change to existing code, for the teampack's list of flows (assumption 123 (i)).
          flow: 'brownfield',
          // The label is on the pull request, so the pipeline owns the merge (assumption 123).
          auto_merge: 1,
          // A person on `people` adding the label is the approval (assumption 123 (o)).
          approval_required: 0,
          state: 'Received',
          resume_state: null,
          state_before_question: null,
          reason: null,
          published: 0,
          coverage_done: 0,
          ...zeroCounters(),
          branch: pr.headBranch,
          worktree_path: null,
          // The proof of a CI fix before the review covers that fix only: the author's commits up to
          // here are proved with the whole change after the review (assumption 123 (i)).
          proved_head: pr.headSha,
          issue_number: null,
          issue_synced: null,
          person: input.person.toLowerCase(),
          title: input.title,
          taken_over: 1,
          taken_over_pr: pr.number,
          label_event: input.labelEvent,
          runner_id: this.runnerId,
          lease_until: this.leaseUntil(),
          version: 1,
          created_at: at,
          updated_at: at,
          ended_at: null,
        })
        .execute();
      await trx
        .insertInto('pull_requests')
        .values({
          job_id: id,
          repo: input.repo,
          number: pr.number,
          url: pr.url,
          base_branch: pr.baseBranch,
          head_branch: pr.headBranch,
          state: 'open',
          required_checks: JSON.stringify(pr.requiredChecks),
          // The description is the author's: the runtime never writes in it (title_written stays null).
          title_written: null,
          part_written: null,
          opened_at: at,
          updated_at: at,
        })
        .execute();
      await appendLedger(trx, id, at, { kind: 'JobReceived', to: 'Received', detail: { name, takenOver: true, ...input } });
      await enqueueEffects(trx, id, 1, at, entryEffects('Received'));
    });
    return this.get(id);
  }

  /** The job that has not ended and has this pull request, its own or one it took over, if there is one. */
  async liveJobOfPullRequest(repo: string, number: number): Promise<Job | null> {
    const row = await this.db
      .selectFrom('pull_requests')
      .innerJoin('jobs', 'jobs.id', 'pull_requests.job_id')
      .select('jobs.id')
      .where('pull_requests.repo', '=', repo)
      .where('pull_requests.number', '=', number)
      .where('jobs.ended_at', 'is', null)
      .executeTakeFirst();
    return row ? this.get(row.id) : null;
  }

  /** The newest job that took over this pull request, if there is one. */
  async latestTakeoverOf(repo: string, number: number): Promise<Job | null> {
    const row = await this.db
      .selectFrom('jobs')
      .selectAll()
      .where('repo', '=', repo)
      .where('taken_over_pr', '=', number)
      .orderBy('created_at', 'desc')
      .executeTakeFirst();
    return row ? toJob(row) : null;
  }

  /**
   * Claim the one answer of this kind to this label event on this pull request (assumption 123 (v)).
   * True when this call claimed it, and the comment is to be written; false when it was claimed
   * before, by this runtime or another.
   */
  async claimTakeoverAnswer(repo: string, number: number, labelEvent: string, about: string): Promise<boolean> {
    try {
      await this.db.insertInto('takeover_answers').values({ repo, pr_number: number, label_event: labelEvent, about, answered_at: this.now().toISOString() }).execute();
      return true;
    } catch (error) {
      if (isUniqueViolation(error)) return false;
      throw error;
    }
  }

  /** Give back a claimed answer whose comment the code host refused, so the next scan writes it. */
  async releaseTakeoverAnswer(repo: string, number: number, labelEvent: string, about: string): Promise<void> {
    await this.db
      .deleteFrom('takeover_answers')
      .where('repo', '=', repo)
      .where('pr_number', '=', number)
      .where('label_event', '=', labelEvent)
      .where('about', '=', about)
      .execute();
  }

  /**
   * The jobs that took over a pull request that the pull request is still to hear about: every one
   * that has not ended, and an ended one until its pull request was told how it ended.
   */
  async takenOverJobs(): Promise<Job[]> {
    const rows = await this.db
      .selectFrom('jobs')
      .selectAll()
      .where('taken_over', '=', 1)
      .where((eb) => eb.or([eb('runner_id', 'is', null), eb('runner_id', '=', this.runnerId)]))
      .where((eb) => eb.or([eb('ended_at', 'is', null), eb('pr_synced', 'is', null), eb('pr_synced', '!=', eb.ref('state'))]))
      .orderBy('created_at')
      .execute();
    return rows.map(toJob);
  }

  /** Remember that the job's taken-over pull request was told about `state`. */
  async prSynced(jobId: string, state: State): Promise<void> {
    await this.db.updateTable('jobs').set({ pr_synced: state }).where('id', '=', jobId).execute();
  }

  private async insertJob(input: NewJob): Promise<Job> {
    const id = this.newId();
    const at = this.now().toISOString();
    const name = id.slice(0, JOB_NAME_LENGTH);
    await this.db.transaction().execute(async (trx) => {
      await trx
        .insertInto('jobs')
        .values({
          id,
          name,
          spec_hash: input.specHash,
          repo: input.repo,
          flow: input.flow,
          auto_merge: input.autoMerge ? 1 : 0,
          approval_required: input.approvalRequired ? 1 : 0,
          state: 'Received',
          resume_state: null,
          state_before_question: null,
          reason: null,
          published: 0,
          coverage_done: 0,
          ...zeroCounters(),
          branch: null,
          worktree_path: null,
          issue_number: input.issueNumber ?? null,
          issue_synced: null,
          person: input.person?.toLowerCase() ?? null,
          title: input.title ?? null,
          // The runtime that made the job holds it from the start.
          runner_id: this.runnerId,
          lease_until: this.leaseUntil(),
          version: 1,
          created_at: at,
          updated_at: at,
          ended_at: null,
        })
        .execute();
      await appendLedger(trx, id, at, { kind: 'JobReceived', to: 'Received', detail: { name, ...input } });
      await enqueueEffects(trx, id, 1, at, entryEffects('Received'));
    });
    return this.get(id);
  }

  /**
   * Feed one event to a job. An event that does not apply changes nothing, so late or repeated
   * deliveries are harmless. It goes to the log, not the ledger (decided 2026-09-19): the poller
   * repeats some reports on purpose, and the ledger is what the dashboard and the report show.
   */
  async apply(jobId: string, event: JobEvent): Promise<TransitionResult> {
    return this.db.transaction().execute((trx) => this.applyIn(trx, jobId, event));
  }

  /**
   * The teampack's repository as the runtimes on this database last found it (DESIGN.md section 14,
   * item 11, decision (h)), or null when nothing is known of `repo` yet.
   */
  async teampackState(repo: string): Promise<TeampackState | null> {
    const row = await this.db.selectFrom('teampack_state').selectAll().where('id', '=', 1).executeTakeFirst();
    if (!row || row.repo !== repo) return null;
    return { goodCommit: row.good_commit, goodAt: row.good_at, failedCommit: row.failed_commit, failedReason: row.failed_reason, failedAt: row.failed_at };
  }

  /** `commit` of `repo` loaded: new jobs get it, and an older failure is no longer the newest. */
  async teampackLoaded(repo: string, commit: string): Promise<void> {
    const at = this.now().toISOString();
    const values = { repo, good_commit: commit, good_at: at, failed_commit: null, failed_reason: null, failed_at: null };
    await this.db
      .insertInto('teampack_state')
      .values({ id: 1, ...values })
      .onConflict((conflict) => conflict.column('id').doUpdateSet(values))
      .execute();
  }

  /** `commit` of `repo` did not load, for `reason`; the last good commit stays. */
  async teampackFailed(repo: string, commit: string, reason: string): Promise<void> {
    const at = this.now().toISOString();
    const known = await this.teampackState(repo);
    const values = {
      repo,
      good_commit: known?.goodCommit ?? null,
      good_at: known?.goodAt ?? null,
      failed_commit: commit,
      failed_reason: reason,
      failed_at: at,
    };
    await this.db
      .insertInto('teampack_state')
      .values({ id: 1, ...values })
      .onConflict((conflict) => conflict.column('id').doUpdateSet(values))
      .execute();
  }

  /**
   * Give the job `commit` to run under, unless it already has one, and answer the one it now has
   * (DESIGN.md section 14, item 11, decisions (d) and (i)): set once, so two runtimes never give one
   * job two teampacks.
   */
  async keepTeampackCommit(jobId: string, commit: string): Promise<string> {
    await this.db.updateTable('jobs').set({ teampack_commit: commit }).where('id', '=', jobId).where('teampack_commit', 'is', null).execute();
    const row = await this.db.selectFrom('jobs').select('teampack_commit').where('id', '=', jobId).executeTakeFirst();
    if (!row) throw new JobNotFoundError(jobId);
    return row.teampack_commit ?? commit;
  }

  /** The teampack commits the jobs that have not ended run under, each once. */
  async unfinishedTeampackCommits(): Promise<string[]> {
    const rows = await this.db.selectFrom('jobs').select('teampack_commit').distinct().where('ended_at', 'is', null).where('teampack_commit', 'is not', null).execute();
    return rows.map((row) => row.teampack_commit!);
  }

  private async applyIn(trx: Trx, jobId: string, event: JobEvent): Promise<TransitionResult> {
    if (this.stopping) throw new RuntimeStopping();
    const row =await trx.selectFrom('jobs').selectAll().where('id', '=', jobId).executeTakeFirst();
    if (!row) throw new JobNotFoundError(jobId);

    const at = this.now().toISOString();
    const result = transition(toJob(row), event, typeof this.policy === 'function' ? this.policy(row.teampack_commit) : this.policy);
    if (!result.accepted) {
      this.logger.info('event ignored', { jobId, state: row.state, event, why: result.why });
      return result;
    }

    const next = result.job;
    const version = row.version + 1;
    const updated = await trx
      .updateTable('jobs')
      .set({
        state: next.state,
        auto_merge: next.autoMerge ? 1 : 0,
        approval_required: next.approvalRequired ? 1 : 0,
        resume_state: next.resumeState,
        state_before_question: next.stateBeforeQuestion,
        awaiting_reviewers: next.awaitingReviewers ? 1 : 0,
        reason: next.reason,
        published: next.published ? 1 : 0,
        coverage_done: next.coverageDone ? 1 : 0,
        rebased: next.rebased ? 1 : 0,
        whole_reviewed: next.wholeReviewed ? 1 : 0,
        whole_proved: next.wholeProved ? 1 : 0,
        ...next.counters,
        version,
        updated_at: at,
        ended_at: isTerminal(next.state) ? at : null,
      })
      .where('id', '=', jobId)
      .where('version', '=', row.version)
      .executeTakeFirst();
    if (updated.numUpdatedRows !== 1n) throw new ConcurrencyError(jobId);

    await appendLedger(trx, jobId, at, {
      kind: 'Transition',
      eventType: event.type,
      from: result.from,
      to: result.to,
      detail: {
        event,
        guards: result.guards,
        effects: result.effects.map((e) => e.kind),
        ...(result.consumed ? { consumed: result.consumed } : {}),
        ...(result.loop ? { loop: result.loop } : {}),
        ...(next.reason ? { reason: next.reason } : {}),
      },
    });
    await enqueueEffects(trx, jobId, version, at, result.effects);
    return result;
  }

  async get(jobId: string): Promise<Job> {
    const row = await this.db.selectFrom('jobs').selectAll().where('id', '=', jobId).executeTakeFirst();
    if (!row) throw new JobNotFoundError(jobId);
    return toJob(row);
  }

  /**
   * Record where the job's work lives. These two columns belong to the worktree step, not to the
   * state machine, so this is no transition and leaves the version alone.
   */
  async setWorktree(jobId: string, worktree: { branch: string; path: string }): Promise<void> {
    const updated = await this.db
      .updateTable('jobs')
      .set({ branch: worktree.branch, worktree_path: worktree.path })
      .where('id', '=', jobId)
      .executeTakeFirst();
    if (updated.numUpdatedRows !== 1n) throw new JobNotFoundError(jobId);
  }

  /** Every job, newest first. */
  async list(): Promise<Job[]> {
    const rows = await this.db.selectFrom('jobs').selectAll().orderBy('created_at', 'desc').orderBy('id').execute();
    return rows.map(toJob);
  }

  async ledger(jobId: string): Promise<LedgerEntry[]> {
    const rows = await this.db.selectFrom('job_events').selectAll().where('job_id', '=', jobId).orderBy('seq').execute();
    return rows.map(toLedgerEntry);
  }

  /**
   * Record a run of a session before the tool starts, so the run can be found again, with its
   * transcript, after a crash. Recording the same run twice changes nothing.
   */
  async sessionStarted(run: NewSessionRun): Promise<void> {
    await this.db
      .insertInto('sessions')
      .values({
        transcript_path: run.transcriptPath,
        job_id: run.jobId,
        label: run.label,
        role: run.role,
        harness: run.harness,
        session_id: run.sessionId,
        started_at: this.now().toISOString(),
        ended_at: null,
        is_error: null,
        error_kind: null,
        cost_usd: null,
        tokens: null,
        turns: 0,
        model: null,
        pid: null,
        process_started_at: null,
      })
      .onConflict((conflict) => conflict.column('transcript_path').doNothing())
      .execute();
  }

  /** Keep what names a run's process, so a later start can end it should the runtime die under it. */
  async sessionProcess(transcriptPath: string, process: ProcessHandle): Promise<void> {
    await this.db
      .updateTable('sessions')
      .set({ pid: process.pid, process_started_at: process.startedAt })
      .where('transcript_path', '=', transcriptPath)
      .execute();
  }

  /**
   * Keep the session id a tool assigned itself (Codex, OpenCode) the moment its first event names
   * it, so a run the runtime dies under can still be resumed (DESIGN.md section 5, session recovery).
   */
  async sessionIdReported(transcriptPath: string, sessionId: string): Promise<void> {
    await this.db.updateTable('sessions').set({ session_id: sessionId }).where('transcript_path', '=', transcriptPath).execute();
  }

  /**
   * Book what a run came to. Figures only ever go up: each is the larger of what the row holds and
   * what is booked now, so booking a run again, live or from its transcript, cannot count it twice.
   * How the run ended is kept from the first booking, which is the live one when there was one.
   */
  async sessionBooked(transcriptPath: string, result: SessionResult): Promise<void> {
    const figures = figuresOf(result);
    const larger = (held: number | null, now: number | undefined) => (now === undefined ? held : Math.max(held ?? 0, now));
    await this.db.transaction().execute(async (trx) => {
      const row = await trx.selectFrom('sessions').selectAll().where('transcript_path', '=', transcriptPath).executeTakeFirst();
      if (!row) return;
      const ended = row.ended_at !== null;
      // Cut off by the runtime's own stop: the figures are kept, the end is not, so the next start
      // recovers the run, and the mark says it was a restart.
      if (this.stopping && !ended) {
        await trx
          .updateTable('sessions')
          .set({ cost_usd: larger(row.cost_usd, figures.costUsd), tokens: larger(row.tokens, figures.tokens), turns: Math.max(row.turns, figures.turns), error_kind: STOPPED })
          .where('transcript_path', '=', transcriptPath)
          .execute();
        return;
      }
      await trx
        .updateTable('sessions')
        .set({
          cost_usd: larger(row.cost_usd, figures.costUsd),
          tokens: larger(row.tokens, figures.tokens),
          turns: Math.max(row.turns, figures.turns),
          model: row.model ?? result.model ?? null,
          // The id the tool itself reports wins over the one the runtime chose, where they differ.
          session_id: result.sessionId === '' ? row.session_id : result.sessionId,
          ...(ended ? {} : { ended_at: this.now().toISOString(), is_error: result.isError ? 1 : 0, error_kind: result.errorKind ?? null }),
        })
        .where('transcript_path', '=', transcriptPath)
        .execute();
    });
  }

  /**
   * Find the sessions the runtime died under, and start their recovery (DESIGN.md section 5,
   * "Session recovery"). Called once, at startup, before any effect runs: a run that was started
   * and never closed can then only be one that a crash or a restart cut off. Each is closed as
   * interrupted. A job that is still in the state the session ran for gets `SessionInterrupted`,
   * and the work that was under way is settled as interrupted, since the recovery takes its place.
   *
   * The tool's process can outlive the runtime that started it and go on working alone (seen
   * 2026-10-04). `endLeftover` ends what is left of each such run first, so a resumed session never
   * shares its worktree with the one it replaces. Answers the ids of the jobs that had such a run.
   */
  async recoverInterrupted(endLeftover?: (process: ProcessHandle) => Promise<boolean>): Promise<string[]> {
    const at = this.now().toISOString();
    // Only the sessions of jobs this runtime holds: another runtime's open session is running there.
    const open = await this.db
      .selectFrom('sessions')
      .innerJoin('jobs', 'jobs.id', 'sessions.job_id')
      .select(['sessions.job_id', 'sessions.label', 'sessions.pid', 'sessions.process_started_at', 'sessions.error_kind'])
      .where('sessions.ended_at', 'is', null)
      .where((eb) => eb.or([eb('jobs.runner_id', 'is', null), eb('jobs.runner_id', '=', this.runnerId)]))
      .execute();
    // Only when every open run of a job was cut off by an orderly stop is it a restart; anything
    // else (a crash, a killed runtime) is recovered as before, within the job's cap.
    const restarted = (jobId: string) => open.filter((run) => run.job_id === jobId).every((run) => run.error_kind === STOPPED);
    for (const run of open) {
      if (!endLeftover || run.pid === null || run.process_started_at === null) continue;
      const ended = await endLeftover({ pid: run.pid, startedAt: run.process_started_at });
      if (ended) this.logger.info('ended a session process that outlived the runtime', { jobId: run.job_id, label: run.label, pid: run.pid });
    }
    const jobIds = [...new Set(open.map((run) => run.job_id))];
    for (const jobId of jobIds) {
      const restart = restarted(jobId);
      await this.db.transaction().execute(async (trx) => {
        await trx
          .updateTable('sessions')
          .set({ ended_at: at, is_error: 1, error_kind: restart ? STOPPED : INTERRUPTED })
          .where('job_id', '=', jobId)
          .where('ended_at', 'is', null)
          .execute();

        const job = await trx.selectFrom('jobs').select(['state']).where('id', '=', jobId).executeTakeFirstOrThrow();
        if (!SESSION_STATES.has(job.state as State)) return;
        const cut = await trx.selectFrom('effects').selectAll().where('job_id', '=', jobId).where('status', '=', 'pending').where('kind', 'in', SESSION_EFFECTS).execute();
        for (const effect of cut) {
          await trx.updateTable('effects').set({ status: 'done', executed_at: at }).where('id', '=', effect.id).execute();
          const why = restart ? 'the runtime was restarted while a session was running' : 'the runtime stopped while a session was running';
          await appendLedger(trx, jobId, at, { kind: 'EffectExecuted', detail: { effect: effect.id, kind: effect.kind, interrupted: why } });
        }
        await this.applyIn(trx, jobId, restart ? { type: 'SessionInterrupted', restart: true } : { type: 'SessionInterrupted' });
      });
    }
    return jobIds;
  }

  /** Keep the pull request a job opened on the code host. Recording it again changes nothing. */
  async pullRequestOpened(
    jobId: string,
    pr: { repo: string; number: number; url: string; baseBranch: string; headBranch: string; requiredChecks: readonly string[]; written?: { title: string; part: string } },
  ): Promise<void> {
    const at = this.now().toISOString();
    await this.db
      .insertInto('pull_requests')
      .values({
        job_id: jobId,
        repo: pr.repo,
        number: pr.number,
        url: pr.url,
        base_branch: pr.baseBranch,
        head_branch: pr.headBranch,
        state: 'open',
        required_checks: JSON.stringify(pr.requiredChecks),
        title_written: pr.written?.title ?? null,
        part_written: pr.written?.part ?? null,
        opened_at: at,
        updated_at: at,
      })
      .onConflict((conflict) => conflict.column('job_id').doNothing())
      .execute();
  }

  /** The runtime wrote the pull request's title and its part of the description: these are its own now. */
  async descriptionWritten(jobId: string, written: { title: string; part: string }): Promise<void> {
    await this.db
      .updateTable('pull_requests')
      .set({ title_written: written.title, part_written: written.part, updated_at: this.now().toISOString() })
      .where('job_id', '=', jobId)
      .execute();
  }

  /**
   * The runtime stopped updating the description and said so (`stopped` true), or takes the updates
   * up again once its part is back as it last wrote it (`stopped` false).
   */
  async descriptionStopped(jobId: string, stopped: boolean): Promise<void> {
    const at = this.now().toISOString();
    await this.db
      .updateTable('pull_requests')
      .set({ description_stopped: stopped ? at : null, updated_at: at })
      .where('job_id', '=', jobId)
      .execute();
  }

  /** What the code host last said the pull request is: open, merged, or closed. */
  async pullRequestSeen(jobId: string, state: PullRequestState): Promise<void> {
    await this.db
      .updateTable('pull_requests')
      .set({ state, updated_at: this.now().toISOString() })
      .where('job_id', '=', jobId)
      .where('state', '!=', state)
      .execute();
  }

  /** A push of the job's branch replaced this commit on the code host. */
  async pullRequestPushed(jobId: string, replaced: string): Promise<void> {
    await this.db
      .updateTable('pull_requests')
      .set({ replaced_head: replaced, updated_at: this.now().toISOString() })
      .where('job_id', '=', jobId)
      .execute();
  }

  /**
   * Report a person's review to the machine, and remember it as acted on when the machine took it,
   * in one transaction: each review is acted on once (decided 2026-11-01). One the machine did not
   * take, because the job was busy, is reported again on a later round.
   */
  async reviewReported(jobId: string, event: Extract<JobEvent, { type: 'ChangesRequested' | 'QuestionAsked' }>): Promise<TransitionResult> {
    return this.db.transaction().execute(async (trx) => {
      const result = await this.applyIn(trx, jobId, event);
      if (!result.accepted) return result;
      await trx
        .updateTable('pull_requests')
        .set(event.type === 'ChangesRequested' ? { handled_change_request: Math.max(...event.reviewIds) } : { handled_question: Math.max(...event.reviewIds) })
        .where('job_id', '=', jobId)
        .execute();
      return result;
    });
  }

  async pullRequestOf(jobId: string): Promise<JobPullRequest | null> {
    const row = await this.db.selectFrom('pull_requests').selectAll().where('job_id', '=', jobId).executeTakeFirst();
    return row ? toPullRequest(row) : null;
  }

  /**
   * The pull request of each job that has one opened for real, by job id, as the job list shows it.
   * A dry-run pull request has no row.
   */
  async pullRequestLinks(): Promise<Map<string, Pick<JobPullRequest, 'number' | 'url' | 'state'>>> {
    const rows = await this.db.selectFrom('pull_requests').select(['job_id', 'number', 'url', 'state']).execute();
    return new Map(rows.map((row) => [row.job_id, { number: row.number, url: row.url, state: row.state as PullRequestState }]));
  }

  /** The pull requests to watch: those of jobs that have not ended, oldest first. */
  async watchedPullRequests(): Promise<{ job: Job; pullRequest: JobPullRequest }[]> {
    const rows = await this.db
      .selectFrom('pull_requests')
      .innerJoin('jobs', 'jobs.id', 'pull_requests.job_id')
      .selectAll('pull_requests')
      .where('jobs.ended_at', 'is', null)
      .where((eb) => eb.or([eb('jobs.runner_id', 'is', null), eb('jobs.runner_id', '=', this.runnerId)]))
      .orderBy('pull_requests.opened_at')
      .orderBy('pull_requests.job_id')
      .execute();
    return Promise.all(rows.map(async (row) => ({ job: await this.get(row.job_id), pullRequest: toPullRequest(row) })));
  }

  /** Every finding a review of this job raised, open or resolved, in the order they were raised. */
  async findings(jobId: string): Promise<JobFinding[]> {
    const rows = await this.db.selectFrom('findings').selectAll().where('job_id', '=', jobId).orderBy('seq').execute();
    return rows.map(toFinding);
  }

  /**
   * Take a person's decision on a finding nobody has decided on (decided 2026-11-21): `filing`
   * while its issue is filed, or `dismissed`. False when someone decided first, so two clicks file
   * one issue. A filing left over by a runtime that stopped in the middle counts as undecided again
   * after ten minutes.
   */
  async decideFollowUp(jobId: string, findingId: string, decision: 'filing' | 'dismissed'): Promise<boolean> {
    const now = this.now();
    const stale = new Date(now.getTime() - FILING_STALE_MS).toISOString();
    const taken = await this.db
      .updateTable('findings')
      .set({ follow_up: decision, follow_up_at: now.toISOString(), follow_up_issue: null, follow_up_url: null })
      .where('job_id', '=', jobId)
      .where('id', '=', findingId)
      .where((eb) => eb.or([eb('follow_up', 'is', null), eb.and([eb('follow_up', '=', 'filing'), eb('follow_up_at', '<', stale)])]))
      .executeTakeFirst();
    return taken.numUpdatedRows === 1n;
  }

  /** The issue a finding was filed as. */
  async followUpFiled(jobId: string, findingId: string, issue: { number: number; url: string }): Promise<void> {
    await this.db
      .updateTable('findings')
      .set({ follow_up: 'filed', follow_up_at: this.now().toISOString(), follow_up_issue: issue.number, follow_up_url: issue.url })
      .where('job_id', '=', jobId)
      .where('id', '=', findingId)
      .where('follow_up', '=', 'filing')
      .execute();
  }

  /** Undo a dismissal, or a filing that failed, so the finding waits for a decision again. False when it was not `from`. */
  async undoFollowUp(jobId: string, findingId: string, from: 'filing' | 'dismissed'): Promise<boolean> {
    const undone = await this.db
      .updateTable('findings')
      .set({ follow_up: null, follow_up_at: null, follow_up_issue: null, follow_up_url: null })
      .where('job_id', '=', jobId)
      .where('id', '=', findingId)
      .where('follow_up', '=', from)
      .executeTakeFirst();
    return undone.numUpdatedRows === 1n;
  }

  /** For each merged job, how many of its findings nobody fixed are still waiting for a person's decision. Jobs with none are absent. */
  async undecidedFindings(): Promise<Map<string, number>> {
    const rows = await this.db
      .selectFrom('findings')
      .innerJoin('jobs', 'jobs.id', 'findings.job_id')
      .select((eb) => ['findings.job_id', eb.fn.countAll<number>().as('waiting')])
      .where('jobs.state', '=', 'Merged')
      .where((eb) => eb.or([eb('findings.status', '=', 'open'), eb('findings.answer', '=', 'declined')]))
      .where((eb) => eb.or([eb('findings.follow_up', 'is', null), eb('findings.follow_up', '=', 'filing')]))
      .groupBy('findings.job_id')
      .execute();
    return new Map(rows.map((row) => [row.job_id, Number(row.waiting)]));
  }

  /**
   * The number of the review round that comes next, counted over the job's whole life: a resume
   * resets the cap on review rounds, and must not hand out an id a second time. A round that failed
   * and runs again has the number it had.
   */
  async reviewRound(jobId: string): Promise<number> {
    const done = await this.db
      .selectFrom('job_events')
      .select((eb) => eb.fn.countAll<number>().as('rounds'))
      .where('job_id', '=', jobId)
      .where('event_type', '=', 'ReviewRoundCompleted')
      .executeTakeFirstOrThrow();
    return Number(done.rounds) + 1;
  }

  /**
   * Keep what a review round came to and tell the machine the round is done, in one transaction:
   * a round is either on record with its findings or has not happened.
   */
  async reviewRoundCompleted(jobId: string, round: ReviewRound): Promise<TransitionResult> {
    const at = this.now().toISOString();
    return this.db.transaction().execute(async (trx) => {
      const ofJob = () => trx.updateTable('findings').where('job_id', '=', jobId);
      if (round.resolved.length > 0) await ofJob().set({ status: 'resolved', updated_at: at }).where('id', 'in', round.resolved).execute();
      for (const { id, reply } of round.stillOpen) await ofJob().set({ reply, updated_at: at }).where('id', '=', id).execute();
      if (round.raised.length > 0) {
        await trx
          .insertInto('findings')
          .values(
            round.raised.map((finding) => ({
              job_id: jobId,
              id: finding.id,
              role: finding.role,
              round: finding.round,
              file: finding.file,
              line: finding.line,
              severity: finding.severity,
              title: finding.title,
              detail: finding.detail,
              status: 'open',
              answer: null,
              answer_reason: null,
              reply: null,
              advisory: finding.advisory === true ? 1 : 0,
              raised_at: at,
              updated_at: at,
            })),
          )
          .execute();
      }
      await trx.updateTable('jobs').set({ reviewed_head: round.head }).where('id', '=', jobId).execute();
      return this.applyIn(trx, jobId, { type: 'ReviewRoundCompleted', fixable: round.fixable });
    });
  }

  /**
   * The runtime brought the base into the branch with no conflict, by a rebase before the first push
   * or a merge after it (decided 2026-11-22): what came in is other people's reviewed code, so when
   * everything up to `from` was reviewed, the review is carried over to `to`. Then `event`, if any,
   * is applied, in the same transaction.
   */
  async baseTakenIn(jobId: string, from: string, to: string, event?: JobEvent): Promise<TransitionResult | null> {
    return this.db.transaction().execute(async (trx) => {
      await trx.updateTable('jobs').set({ reviewed_head: to }).where('id', '=', jobId).where('reviewed_head', '=', from).execute();
      // The same for the proof (decided 2026-11-23): what came in is not the next round's own change.
      await trx.updateTable('jobs').set({ proved_head: to }).where('id', '=', jobId).where('proved_head', '=', from).execute();
      return event === undefined ? null : this.applyIn(trx, jobId, event);
    });
  }

  /** The round the proof covered was pushed at `head` (decided 2026-11-23): a later round's proof starts there. */
  async roundPushed(jobId: string, head: string): Promise<void> {
    await this.db.updateTable('jobs').set({ proved_head: head }).where('id', '=', jobId).execute();
  }

  /**
   * Keep the engineer's answers to the findings it was sent, and report what they mean for the job,
   * in one transaction, so a decline is never counted twice.
   */
  async fixAnswered(jobId: string, answers: readonly Answer[], event: JobEvent): Promise<TransitionResult> {
    const at = this.now().toISOString();
    return this.db.transaction().execute(async (trx) => {
      for (const answer of answers) {
        await trx
          .updateTable('findings')
          .set((eb) => ({
            answer: answer.answer,
            answer_reason: answer.answer === 'declined' ? answer.reason : null,
            declines: eb('declines', '+', answer.answer === 'declined' ? 1 : 0),
            updated_at: at,
          }))
          .where('job_id', '=', jobId)
          .where('id', '=', answer.id)
          .execute();
      }
      return this.applyIn(trx, jobId, event);
    });
  }

  /** The runs of a job's sessions, oldest first. */
  async sessions(jobId: string): Promise<BookedSession[]> {
    const rows = await this.db.selectFrom('sessions').selectAll().where('job_id', '=', jobId).orderBy('seq').execute();
    return rows.map(toBookedSession);
  }

  /** What every job has spent on sessions, over its whole life, by job id. Jobs with no session are absent. */
  async spendByJob(): Promise<Map<string, Spend>> {
    const rows = await this.db.selectFrom('sessions').selectAll().execute();
    const runs = new Map<string, BookedSession[]>();
    for (const run of rows.map(toBookedSession)) runs.set(run.jobId, [...(runs.get(run.jobId) ?? []), run]);
    return new Map([...runs].map(([jobId, ofJob]) => [jobId, spendOf(ofJob)]));
  }

  /**
   * What each person's jobs spent on sessions since each of the moments given (setup decision 14),
   * by the email fixed on the job when it was taken, in lower case; jobs made before people were
   * kept are under null. Per window: the jobs and sessions with a run started in it, and the spend
   * of those runs, a session begun before the window counted only for its part inside it.
   */
  async spendByPerson(since: readonly string[]): Promise<Map<string | null, PersonSpend[]>> {
    const rows = await this.db.selectFrom('sessions').innerJoin('jobs', 'jobs.id', 'sessions.job_id').selectAll('sessions').select('jobs.person as person').execute();
    const runs = new Map<string | null, BookedSession[]>();
    for (const row of rows) runs.set(row.person, [...(runs.get(row.person) ?? []), toBookedSession(row)]);
    return new Map(
      [...runs].map(([person, ofPerson]) => [
        person,
        since.map((from) => {
          const inside = ofPerson.filter((run) => run.startedAt >= from);
          return { since: from, jobs: new Set(inside.map((run) => run.jobId)).size, sessions: new Set(inside.map((run) => run.sessionId)).size, ...spendSince(ofPerson, from) };
        }),
      ]),
    );
  }

  /**
   * From when the job's budget counts: its latest resume, or its creation. A resume gives a job a
   * fresh budget, as it gives every loop a fresh cap.
   */
  async budgetStart(jobId: string): Promise<string> {
    const resumed = await this.db
      .selectFrom('job_events')
      .select('at')
      .where('job_id', '=', jobId)
      .where('event_type', '=', 'ResumeRequested')
      .orderBy('seq', 'desc')
      .executeTakeFirst();
    return resumed?.at ?? (await this.get(jobId)).createdAt;
  }

  /** Whether the job has an effect of this kind that is not settled yet, due or not. */
  async hasPendingEffect(jobId: string, kind: EffectSpec['kind']): Promise<boolean> {
    const row = await this.db.selectFrom('effects').select('id').where('job_id', '=', jobId).where('kind', '=', kind).where('status', '=', 'pending').executeTakeFirst();
    return row !== undefined;
  }

  /**
   * Whether the job has any effect that is not settled yet, due or not. A scheduled resume does not
   * count: it is no work, and it may wait hours for a job a person already resumed.
   */
  async hasPendingEffects(jobId: string): Promise<boolean> {
    const row = await this.db
      .selectFrom('effects')
      .select('id')
      .where('job_id', '=', jobId)
      .where('status', '=', 'pending')
      .where('kind', '!=', 'schedule-resume')
      .executeTakeFirst();
    return row !== undefined;
  }

  /**
   * Queue the cleanup of an ended job again, unless one is queued already: at startup, for a job
   * whose cleanup failed or was cut off, or ended before cleanup was built (DESIGN.md section 8).
   * Answers whether it queued one.
   */
  async queueCleanup(jobId: string): Promise<boolean> {
    if (await this.hasPendingEffect(jobId, 'cleanup-worktree')) return false;
    const job = await this.get(jobId);
    if (job.endedAt === null) throw new Error(`job ${jobId} has not ended, so it is not cleaned up`);
    const at = this.now().toISOString();
    const spec: EffectSpec = { kind: 'cleanup-worktree' };
    await this.db
      .insertInto('effects')
      .values({
        id: `${jobId}:${job.version}:cleanup:${at}`,
        job_id: jobId,
        kind: spec.kind,
        payload: JSON.stringify(spec),
        status: 'pending',
        attempts: 0,
        last_error: null,
        next_attempt_at: at,
        created_at: at,
        executed_at: null,
      })
      .execute();
    return true;
  }

  /** The job's folder has moved from `from` to `to`: its transcripts are found in the new place. */
  async jobFolderMoved(jobId: string, from: string, to: string): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      const rows = await trx.selectFrom('sessions').select(['seq', 'transcript_path']).where('job_id', '=', jobId).execute();
      for (const row of rows) {
        if (!row.transcript_path.startsWith(`${from}/`)) continue;
        await trx
          .updateTable('sessions')
          .set({ transcript_path: to + row.transcript_path.slice(from.length) })
          .where('seq', '=', row.seq)
          .execute();
      }
    });
  }

  /** The newest issue a check filed for this scope in this repository, if it filed one. */
  async filedIssueOf(repo: string, check: string, scope: string): Promise<FiledIssue | null> {
    const row = await this.db
      .selectFrom('filed_issues')
      .selectAll()
      .where('repo', '=', repo)
      .where('check_name', '=', check)
      .where('scope', '=', scope)
      .orderBy('seq', 'desc')
      .executeTakeFirst();
    return row ? toFiledIssue(row) : null;
  }

  /**
   * The job an issue the runtime filed as the coder came from (setup decision 6): a check after
   * that job's merge filed it, or a person filed one of its findings from its page. Null when the
   * runtime has no record of filing it.
   */
  async jobOfFiledIssue(repo: string, issueNumber: number): Promise<Job | null> {
    const filed = await this.db.selectFrom('filed_issues').select('job_id').where('repo', '=', repo).where('issue_number', '=', issueNumber).orderBy('seq', 'desc').executeTakeFirst();
    const followUp = filed
      ? undefined
      : await this.db
          .selectFrom('findings')
          .innerJoin('jobs', 'jobs.id', 'findings.job_id')
          .select('findings.job_id as job_id')
          .where('jobs.repo', '=', repo)
          .where('findings.follow_up_issue', '=', issueNumber)
          .executeTakeFirst();
    const jobId = filed?.job_id ?? followUp?.job_id;
    return jobId === undefined ? null : this.get(jobId);
  }

  /** Whether a check filed this issue: a job taken from it is not checked itself. */
  async filedByCheck(repo: string, issueNumber: number): Promise<boolean> {
    const row = await this.db.selectFrom('filed_issues').select('seq').where('repo', '=', repo).where('issue_number', '=', issueNumber).executeTakeFirst();
    return row !== undefined;
  }

  async issueFiled(issue: Omit<FiledIssue, 'filedAt'>): Promise<void> {
    await this.db
      .insertInto('filed_issues')
      .values({ repo: issue.repo, check_name: issue.check, scope: issue.scope, issue_number: issue.issueNumber, job_id: issue.jobId, filed_at: this.now().toISOString() })
      .execute();
  }

  /** Whether intake refused this issue since it last became a job. */
  async wasRefused(repo: string, issueNumber: number): Promise<boolean> {
    const row = await this.db.selectFrom('refused_issues').select('seq').where('repo', '=', repo).where('issue_number', '=', issueNumber).executeTakeFirst();
    return row !== undefined;
  }

  /** Intake refused this issue: a sub-issue is then taken again only once the coder is assigned to it. */
  async issueRefused(repo: string, issueNumber: number): Promise<void> {
    if (await this.wasRefused(repo, issueNumber)) return;
    await this.db.insertInto('refused_issues').values({ repo, issue_number: issueNumber, refused_at: this.now().toISOString() }).execute();
  }

  /** The issue became a job: an earlier refusal no longer holds it back. */
  async refusalCleared(repo: string, issueNumber: number): Promise<void> {
    await this.db.deleteFrom('refused_issues').where('repo', '=', repo).where('issue_number', '=', issueNumber).execute();
  }

  /**
   * A job waits on a red CI job of its base branch (decided 2026-11-22): it is recorded with the CI
   * job, and `first` says whether it is the first to wait on it while it is red, so a person is told
   * once for the base.
   */
  async redBaseWaiting(input: { repo: string; branch: string; check: RedBaseCheck; commit: string; tests: readonly string[]; job: string }): Promise<{ first: boolean }> {
    const at = this.now().toISOString();
    return this.db.transaction().execute(async (trx) => {
      const inserted = await trx
        .insertInto('red_bases')
        .values({
          repo: input.repo,
          branch: input.branch,
          workflow: input.check.workflow,
          job_name: input.check.job,
          url: input.check.url,
          commit_sha: input.commit,
          tests: JSON.stringify([...input.tests]),
          waiting: JSON.stringify([input.job]),
          open: 1,
          opened_at: at,
          passed_url: null,
          passed_at: null,
        })
        .onConflict((conflict) => conflict.columns(['repo', 'branch', 'workflow', 'job_name', 'open']).doNothing())
        .executeTakeFirst();
      if (inserted.numInsertedOrUpdatedRows === 1n) return { first: true };
      const row = await trx
        .selectFrom('red_bases')
        .selectAll()
        .where('repo', '=', input.repo)
        .where('branch', '=', input.branch)
        .where('workflow', '=', input.check.workflow)
        .where('job_name', '=', input.check.job)
        .where('open', '=', 1)
        .executeTakeFirstOrThrow();
      const waiting = [...new Set([...(JSON.parse(row.waiting) as string[]), input.job])];
      const tests = [...new Set([...(JSON.parse(row.tests) as string[]), ...input.tests])];
      await trx.updateTable('red_bases').set({ waiting: JSON.stringify(waiting), tests: JSON.stringify(tests) }).where('seq', '=', row.seq).execute();
      return { first: false };
    });
  }

  /**
   * A red CI job of a base branch passed again: it is closed, and the jobs that waited on it and their
   * tests are answered, or null when it was not open, because another job's look closed it first.
   */
  async redBasePassed(input: { repo: string; branch: string; check: { workflow: string; job: string }; passedUrl: string }): Promise<{ waiting: string[]; tests: string[] } | null> {
    const at = this.now().toISOString();
    return this.db.transaction().execute(async (trx) => {
      const row = await trx
        .selectFrom('red_bases')
        .selectAll()
        .where('repo', '=', input.repo)
        .where('branch', '=', input.branch)
        .where('workflow', '=', input.check.workflow)
        .where('job_name', '=', input.check.job)
        .where('open', '=', 1)
        .executeTakeFirst();
      if (!row) return null;
      const closed = await trx.updateTable('red_bases').set({ open: null, passed_url: input.passedUrl, passed_at: at }).where('seq', '=', row.seq).where('open', '=', 1).executeTakeFirst();
      if (closed.numUpdatedRows !== 1n) return null;
      return { waiting: JSON.parse(row.waiting) as string[], tests: JSON.parse(row.tests) as string[] };
    });
  }

  /** Effects that are due, oldest first. */
  async pendingEffects(): Promise<PendingEffect[]> {
    // Only the effects of jobs this runtime holds: another runtime's job is worked on there.
    const rows = await this.db
      .selectFrom('effects')
      .innerJoin('jobs', 'jobs.id', 'effects.job_id')
      .selectAll('effects')
      .where('effects.status', '=', 'pending')
      .where('effects.next_attempt_at', '<=', this.now().toISOString())
      .where((eb) => eb.or([eb('jobs.runner_id', 'is', null), eb('jobs.runner_id', '=', this.runnerId)]))
      .orderBy('effects.created_at')
      .orderBy('effects.id')
      .execute();
    return rows.map(toPendingEffect);
  }

  async effectSucceeded(effect: PendingEffect, detail: Record<string, unknown> = {}): Promise<void> {
    // Stays pending once the runtime stops, and runs again at the next start: effects are idempotent.
    if (this.stopping) return;
    const at = this.now().toISOString();
    await this.db.transaction().execute(async (trx) => {
      const done = await trx
        .updateTable('effects')
        .set({ status: 'done', executed_at: at, attempts: effect.attempts + 1 })
        .where('id', '=', effect.id)
        .where('status', '=', 'pending')
        .executeTakeFirst();
      if (done.numUpdatedRows !== 1n) return; // already settled by an earlier delivery
      await appendLedger(trx, effect.jobId, at, {
        kind: 'EffectExecuted',
        detail: { effect: effect.id, kind: effect.spec.kind, ...detail },
      });
    });
  }

  /** Retry with backoff up to the cap, then park the job with the error as the reason. */
  async effectFailed(effect: PendingEffect, error: unknown): Promise<void> {
    // A failure while the runtime stops is most likely the stop itself; it spends no attempt.
    if (this.stopping) return;
    const now = this.now();
    const at = now.toISOString();
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof NotYet) {
      const until = new Date(Math.max(error.until.getTime(), now.getTime())).toISOString();
      await this.db.updateTable('effects').set({ status: 'pending', last_error: message, next_attempt_at: until }).where('id', '=', effect.id).where('status', '=', 'pending').execute();
      return;
    }
    // A rate limit is nothing wrong with the effect: it runs again when the limit ends, without
    // spending an attempt (decided 2026-11-21).
    if (error instanceof RateLimited) {
      const until = new Date(Math.max(error.until.getTime(), now.getTime())).toISOString();
      await this.db.transaction().execute(async (trx) => {
        await trx.updateTable('effects').set({ status: 'pending', last_error: message, next_attempt_at: until }).where('id', '=', effect.id).execute();
        await appendLedger(trx, effect.jobId, at, { kind: 'EffectDeferred', detail: { effect: effect.id, kind: effect.spec.kind, until, error: message } });
      });
      return;
    }
    const attempts = effect.attempts + 1;
    const exhausted = attempts >= MAX_EFFECT_ATTEMPTS;
    await this.db.transaction().execute(async (trx) => {
      await trx
        .updateTable('effects')
        .set({
          status: exhausted ? 'failed' : 'pending',
          attempts,
          last_error: message,
          next_attempt_at: new Date(now.getTime() + backoffMs(attempts)).toISOString(),
        })
        .where('id', '=', effect.id)
        .execute();
      await appendLedger(trx, effect.jobId, at, {
        kind: 'EffectFailed',
        detail: { effect: effect.id, kind: effect.spec.kind, attempts, error: message, exhausted },
      });
      if (exhausted) {
        await this.applyIn(trx, effect.jobId, { type: 'Fault', reason: `${effect.spec.kind} failed: ${message}` });
      }
    });
  }
}

function backoffMs(attempts: number): number {
  return Math.min(2 ** attempts * 1000, 5 * 60 * 1000);
}

interface LedgerInput {
  kind: LedgerKind;
  eventType?: string;
  from?: State;
  to?: State;
  detail: Record<string, unknown>;
}

async function appendLedger(trx: Trx, jobId: string, at: string, entry: LedgerInput): Promise<void> {
  await trx
    .insertInto('job_events')
    .values({
      job_id: jobId,
      at,
      kind: entry.kind,
      event_type: entry.eventType ?? null,
      from_state: entry.from ?? null,
      to_state: entry.to ?? null,
      detail: JSON.stringify(entry.detail),
    })
    .execute();
}

async function enqueueEffects(trx: Trx, jobId: string, version: number, at: string, effects: EffectSpec[]): Promise<void> {
  if (effects.length === 0) return;
  await trx
    .insertInto('effects')
    .values(
      effects.map((spec, index) => ({
        id: `${jobId}:${version}:${index}`,
        job_id: jobId,
        kind: spec.kind,
        payload: JSON.stringify(spec),
        status: 'pending',
        attempts: 0,
        last_error: null,
        next_attempt_at: dueAt(spec, at),
        created_at: at,
        executed_at: null,
      })),
    )
    .execute();
}

/** How long after a rate limit's reset time the job is resumed, so the limit has surely lifted. */
export const RESUME_MARGIN_MS = 60_000;

/** When an effect is due: at once, except a scheduled resume, which waits for its time. */
function dueAt(spec: EffectSpec, now: string): string {
  if (spec.kind !== 'schedule-resume') return now;
  const due = new Date(Date.parse(spec.at) + RESUME_MARGIN_MS).toISOString();
  return due > now ? due : now;
}

function toJob(row: Selectable<JobsTable>): Job {
  const counters = Object.fromEntries(COUNTERS.map((c) => [c, row[c]])) as Counters;
  return {
    id: row.id,
    name: row.name,
    specHash: row.spec_hash,
    repo: row.repo,
    branch: row.branch,
    worktreePath: row.worktree_path,
    reviewedHead: row.reviewed_head,
    provedHead: row.proved_head,
    issueNumber: row.issue_number,
    issueSynced: row.issue_synced as State | null,
    person: row.person,
    title: row.title,
    teampackCommit: row.teampack_commit,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    endedAt: row.ended_at,
    state: row.state as State,
    flow: row.flow as Flow,
    autoMerge: row.auto_merge === 1,
    approvalRequired: row.approval_required === 1,
    counters,
    published: row.published === 1,
    coverageDone: row.coverage_done === 1,
    rebased: row.rebased === 1,
    resumeState: row.resume_state as State | null,
    stateBeforeQuestion: row.state_before_question as State | null,
    awaitingReviewers: row.awaiting_reviewers === 1,
    takenOver: row.taken_over === 1,
    wholeReviewed: row.whole_reviewed === 1,
    wholeProved: row.whole_proved === 1,
    takenOverPr: row.taken_over_pr,
    labelEvent: row.label_event,
    prSynced: row.pr_synced as State | null,
    reason: row.reason,
  };
}

function toLedgerEntry(row: Selectable<JobEventsTable>): LedgerEntry {
  return {
    seq: row.seq,
    at: row.at,
    kind: row.kind as LedgerKind,
    eventType: row.event_type,
    from: row.from_state as State | null,
    to: row.to_state as State | null,
    detail: JSON.parse(row.detail) as Record<string, unknown>,
  };
}

function toBookedSession(row: Selectable<SessionsTable>): BookedSession {
  return {
    jobId: row.job_id,
    label: row.label,
    role: row.role,
    harness: row.harness,
    sessionId: row.session_id,
    transcriptPath: row.transcript_path,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    isError: row.is_error === null ? null : row.is_error === 1,
    errorKind: row.error_kind,
    costUsd: row.cost_usd,
    tokens: row.tokens,
    turns: row.turns,
    model: row.model,
  };
}

function toFinding(row: Selectable<FindingsTable>): JobFinding {
  return {
    id: row.id,
    role: row.role,
    round: row.round,
    file: row.file,
    line: row.line,
    severity: row.severity as Severity,
    title: row.title,
    detail: row.detail,
    status: row.status as JobFinding['status'],
    answer: row.answer as JobFinding['answer'],
    answerReason: row.answer_reason,
    declines: row.declines,
    reply: row.reply,
    advisory: row.advisory === 1,
    followUp: toFollowUp(row),
  };
}

function toFollowUp(row: Selectable<FindingsTable>): FollowUp | null {
  const at = row.follow_up_at ?? '';
  if (row.follow_up === 'filing' || row.follow_up === 'dismissed') return { decision: row.follow_up, at };
  if (row.follow_up === 'filed') return { decision: 'filed', at, issue: row.follow_up_issue ?? 0, url: row.follow_up_url ?? '' };
  return null;
}

function toPullRequest(row: Selectable<PullRequestsTable>): JobPullRequest {
  return {
    jobId: row.job_id,
    repo: row.repo,
    number: row.number,
    url: row.url,
    baseBranch: row.base_branch,
    headBranch: row.head_branch,
    state: row.state as PullRequestState,
    requiredChecks: JSON.parse(row.required_checks) as string[],
    replacedHead: row.replaced_head,
    handledChangeRequest: row.handled_change_request,
    handledQuestion: row.handled_question,
    written: row.title_written === null || row.part_written === null ? null : { title: row.title_written, part: row.part_written },
    descriptionStopped: row.description_stopped,
    openedAt: row.opened_at,
    updatedAt: row.updated_at,
  };
}

function toPendingEffect(row: Selectable<EffectsTable>): PendingEffect {
  return { id: row.id, jobId: row.job_id, spec: JSON.parse(row.payload) as EffectSpec, attempts: row.attempts, createdAt: row.created_at };
}

function toFiledIssue(row: Selectable<FiledIssuesTable>): FiledIssue {
  return { repo: row.repo, check: row.check_name, scope: row.scope, issueNumber: row.issue_number, jobId: row.job_id, filedAt: row.filed_at };
}

/** SQLite's extended result code SQLITE_CONSTRAINT_UNIQUE, and Postgres's unique_violation. */
function isUniqueViolation(error: unknown): boolean {
  const { code, errcode } = (error ?? {}) as { code?: string; errcode?: number };
  return errcode === 2067 || code === '23505';
}
