import { randomUUID } from 'node:crypto';
import type { Selectable } from 'kysely';
import { spendOf, spendSince, type BookedRun, type Spend } from '../sessions/spend.js';
import type { Db } from './database.js';
import { LEASE_GRACE_MS, LEASE_MS, LOCAL_RUNNER } from './job-store.js';
import type { InterviewRunsTable, InterviewsTable } from './schema.js';

/**
 * The interviews on the dashboard (DESIGN.md section 14, item 122): a person uploads a PRD, is
 * interviewed on it by the teampack's `interviewer` role, and the TRD it leads to is filed as an
 * issue. Kept in the database (decision (e)); an interview is held with a lease by the runtime that
 * started it and never taken over, since its agent sessions are on that machine's disk.
 */

export type InterviewFlow = 'greenfield' | 'brownfield';
/** Which session the next or the last turn belongs to; `review` once the check has passed. */
export type InterviewStep = 'interview' | 'check' | 'review';
export type InterviewStatus = 'working' | 'waiting' | 'failed' | 'filing' | 'filed';
export type MessageAuthor = 'person' | 'interviewer' | 'check' | 'runtime';

export interface Interview {
  id: string;
  person: string;
  repo: string;
  flow: InterviewFlow;
  prdName: string;
  prd: string;
  step: InterviewStep;
  status: InterviewStatus;
  /** What the next turn sends: the person's message, or null for the opening message of a new session. */
  pending: string | null;
  error: string | null;
  trd: string | null;
  interviewSession: string | null;
  checkSession: string | null;
  autoMerge: boolean | null;
  approval: 'required' | 'not_required' | null;
  issueNumber: number | null;
  issueUrl: string | null;
  runnerId: string | null;
  leaseUntil: string | null;
  createdAt: string;
  updatedAt: string;
  filedAt: string | null;
}

export interface InterviewMessage {
  seq: number;
  at: string;
  author: MessageAuthor;
  text: string;
}

export interface InterviewRun extends BookedRun {
  seq: number;
  interviewId: string;
  person: string;
  label: 'interview' | 'check';
  harness: string;
  transcriptPath: string;
  endedAt: string | null;
  isError: boolean | null;
  errorKind: string | null;
  model: string | null;
}

export interface NewInterview {
  person: string;
  repo: string;
  flow: InterviewFlow;
  prdName: string;
  prd: string;
}

/** What may change on an interview between turns. */
export type InterviewPatch = Partial<Pick<Interview, 'step' | 'status' | 'pending' | 'error' | 'trd' | 'interviewSession' | 'checkSession'>>;

export class InterviewNotFoundError extends Error {
  constructor(id: string) {
    super(`no interview ${id}`);
  }
}

/** Spend per person in one window, as the People page shows it. */
export interface InterviewSpend extends Spend {
  since: string;
  interviews: number;
  sessions: number;
}

export interface InterviewStoreOptions {
  now?: () => Date;
  newId?: () => string;
  runnerId?: string;
  leaseMs?: number;
}

export class InterviewStore {
  private readonly now: () => Date;
  private readonly newId: () => string;
  readonly runnerId: string;
  private readonly leaseMs: number;

  constructor(
    private readonly db: Db,
    options: InterviewStoreOptions = {},
  ) {
    this.now = options.now ?? (() => new Date());
    this.newId = options.newId ?? randomUUID;
    this.runnerId = options.runnerId ?? LOCAL_RUNNER;
    this.leaseMs = options.leaseMs ?? LEASE_MS;
  }

  private stamp(): string {
    return this.now().toISOString();
  }

  private leaseUntil(): string {
    return new Date(this.now().getTime() + this.leaseMs).toISOString();
  }

  /** Start an interview, held by this runtime. Its first turn, the interviewer's opening, is due at once. */
  async create(input: NewInterview): Promise<Interview> {
    const at = this.stamp();
    const id = this.newId();
    await this.db
      .insertInto('interviews')
      .values({
        id,
        person: input.person.toLowerCase(),
        repo: input.repo,
        flow: input.flow,
        prd_name: input.prdName,
        prd: input.prd,
        step: 'interview',
        status: 'working',
        pending: null,
        error: null,
        trd: null,
        interview_session: null,
        check_session: null,
        auto_merge: null,
        approval: null,
        issue_number: null,
        issue_url: null,
        runner_id: this.runnerId,
        lease_until: this.leaseUntil(),
        created_at: at,
        updated_at: at,
        filed_at: null,
      })
      .execute();
    return this.get(id);
  }

  async get(id: string): Promise<Interview> {
    const row = await this.db.selectFrom('interviews').selectAll().where('id', '=', id).executeTakeFirst();
    if (!row) throw new InterviewNotFoundError(id);
    return toInterview(row);
  }

  /** Every interview, newest first. */
  async list(): Promise<Interview[]> {
    const rows = await this.db.selectFrom('interviews').selectAll().orderBy('created_at', 'desc').execute();
    return rows.map(toInterview);
  }

  async messages(id: string): Promise<InterviewMessage[]> {
    const rows = await this.db.selectFrom('interview_messages').selectAll().where('interview_id', '=', id).orderBy('seq').execute();
    return rows.map((row) => ({ seq: row.seq, at: row.at, author: row.author as MessageAuthor, text: row.text }));
  }

  /** Add a message to the chat, only while the interview is there: a turn that ends after a delete adds nothing. */
  async say(id: string, author: MessageAuthor, text: string): Promise<void> {
    await this.db
      .insertInto('interview_messages')
      .columns(['interview_id', 'at', 'author', 'text'])
      .expression((eb) =>
        eb
          .selectFrom('interviews')
          .select([eb.val(id).as('interview_id'), eb.val(this.stamp()).as('at'), eb.val(author).as('author'), eb.val(text).as('text')])
          .where('id', '=', id),
      )
      .execute();
  }

  /**
   * Change an interview, but only while its status is `from`: two requests, or a request and a turn,
   * never both move it. Answers whether it changed.
   */
  async update(id: string, from: InterviewStatus | readonly InterviewStatus[], patch: InterviewPatch): Promise<boolean> {
    const statuses = typeof from === 'string' ? [from] : [...from];
    const result = await this.db
      .updateTable('interviews')
      .set({
        ...(patch.step !== undefined ? { step: patch.step } : {}),
        ...(patch.status !== undefined ? { status: patch.status } : {}),
        ...(patch.pending !== undefined ? { pending: patch.pending } : {}),
        ...(patch.error !== undefined ? { error: patch.error } : {}),
        ...(patch.trd !== undefined ? { trd: patch.trd } : {}),
        ...(patch.interviewSession !== undefined ? { interview_session: patch.interviewSession } : {}),
        ...(patch.checkSession !== undefined ? { check_session: patch.checkSession } : {}),
        updated_at: this.stamp(),
      })
      .where('id', '=', id)
      .where('status', 'in', statuses)
      .executeTakeFirst();
    return Number(result.numUpdatedRows) > 0;
  }

  /**
   * The person's message, while the interview waits for them: kept in the chat, and sent by the next
   * turn. Answers false when it does not wait for them.
   */
  async reply(id: string, text: string): Promise<boolean> {
    if (!(await this.update(id, 'waiting', { status: 'working', pending: text, error: null }))) return false;
    await this.say(id, 'person', text);
    return true;
  }

  /** Run a failed turn again, with what it was sending. */
  async retry(id: string): Promise<boolean> {
    return this.update(id, 'failed', { status: 'working', error: null });
  }

  /**
   * Hold this runtime's own interviews, renewed when half the lease has run, and any nobody holds.
   * One held by another runtime is never taken over, even when its lease has run out: its sessions
   * are on that machine's disk (decision (e)). Filed interviews are no longer held.
   */
  async claim(): Promise<void> {
    await this.hold(true);
  }

  /** Renew this runtime's own interviews and take no others: a paused runtime keeps what it holds. */
  async renew(): Promise<void> {
    await this.hold(false);
  }

  private async hold(unheldToo: boolean): Promise<void> {
    const renewBefore = new Date(this.now().getTime() + this.leaseMs / 2).toISOString();
    await this.db
      .updateTable('interviews')
      .set({ runner_id: this.runnerId, lease_until: this.leaseUntil() })
      .where('status', '!=', 'filed')
      .where((eb) => {
        const own = eb.and([eb('runner_id', '=', this.runnerId), eb.or([eb('lease_until', 'is', null), eb('lease_until', '<', renewBefore)])]);
        return unheldToo ? eb.or([eb('runner_id', 'is', null), own]) : own;
      })
      .execute();
  }

  /** The interviews this runtime holds whose next turn is due. */
  async due(): Promise<Interview[]> {
    const rows = await this.db.selectFrom('interviews').selectAll().where('runner_id', '=', this.runnerId).where('status', '=', 'working').orderBy('updated_at').execute();
    return rows.map(toInterview);
  }

  /** Whether this runtime holds the interview. */
  holds(interview: Interview): boolean {
    return interview.runnerId === this.runnerId;
  }

  /**
   * Whether the runtime holding the interview has been gone longer than a lease and its grace: it
   * cannot continue, and the person starts again (decision (e)).
   */
  stranded(interview: Interview): boolean {
    if (interview.status === 'filed' || interview.leaseUntil === null || interview.runnerId === this.runnerId) return false;
    return interview.leaseUntil < new Date(this.now().getTime() - LEASE_GRACE_MS).toISOString();
  }

  /** The ids of every interview there is, for the cleanup of folders whose interview was deleted. */
  async ids(): Promise<Set<string>> {
    const rows = await this.db.selectFrom('interviews').select('id').execute();
    return new Set(rows.map((row) => row.id));
  }

  /**
   * Delete an interview that is not filed (decision (l)): it and its chat are gone, its runs stay for
   * the spend (decision (n)). Answers false when it is filed or being filed.
   */
  async delete(id: string): Promise<boolean> {
    return this.db.transaction().execute(async (trx) => {
      const result = await trx.deleteFrom('interviews').where('id', '=', id).where('status', 'not in', ['filing', 'filed']).executeTakeFirst();
      if (Number(result.numDeletedRows) === 0) return false;
      await trx.deleteFrom('interview_messages').where('interview_id', '=', id).execute();
      return true;
    });
  }

  /** Claim the filing, so a second click files nothing: only an interview whose check has passed. */
  async startFiling(id: string): Promise<boolean> {
    const result = await this.db
      .updateTable('interviews')
      .set({ status: 'filing', updated_at: this.stamp() })
      .where('id', '=', id)
      .where('status', '=', 'waiting')
      .where('step', '=', 'review')
      .executeTakeFirst();
    return Number(result.numUpdatedRows) > 0;
  }

  async undoFiling(id: string): Promise<void> {
    await this.db.updateTable('interviews').set({ status: 'waiting', updated_at: this.stamp() }).where('id', '=', id).where('status', '=', 'filing').execute();
  }

  /** The issue is filed: kept with the choices it was filed with, and the interview is let go. */
  async filed(id: string, issue: { number: number; url: string }, choices: { autoMerge: boolean; approval: 'required' | 'not_required' }): Promise<void> {
    const at = this.stamp();
    await this.db
      .updateTable('interviews')
      .set({ status: 'filed', issue_number: issue.number, issue_url: issue.url, auto_merge: choices.autoMerge ? 1 : 0, approval: choices.approval, filed_at: at, updated_at: at, runner_id: null, lease_until: null })
      .where('id', '=', id)
      .execute();
  }

  /** The person an interview filed this issue for, in lower case, or null when no interview did. */
  async personOfFiledIssue(repo: string, issueNumber: number): Promise<string | null> {
    const row = await this.db.selectFrom('interviews').select('person').where('repo', '=', repo).where('issue_number', '=', issueNumber).executeTakeFirst();
    return row?.person ?? null;
  }

  /** A run starts: on record before the tool runs, so a run the runtime died under is known. */
  async startRun(run: { interviewId: string; person: string; label: 'interview' | 'check'; harness: string; sessionId: string; transcriptPath: string }): Promise<void> {
    await this.db
      .insertInto('interview_runs')
      .values({
        interview_id: run.interviewId,
        person: run.person.toLowerCase(),
        label: run.label,
        harness: run.harness,
        session_id: run.sessionId,
        transcript_path: run.transcriptPath,
        started_at: this.stamp(),
        ended_at: null,
        is_error: null,
        error_kind: null,
        cost_usd: null,
        tokens: null,
        model: null,
      })
      .execute();
  }

  /** A run ended, with what it came to. The session id is the tool's, for a tool that names its own. */
  async endRun(
    transcriptPath: string,
    result: { sessionId: string; isError: boolean; errorKind?: string; costUsd?: number; tokens?: number; turns: number; model?: string },
  ): Promise<void> {
    await this.db
      .updateTable('interview_runs')
      .set({
        ...(result.sessionId !== '' ? { session_id: result.sessionId } : {}),
        ended_at: this.stamp(),
        is_error: result.isError ? 1 : 0,
        error_kind: result.errorKind ?? null,
        cost_usd: result.costUsd ?? null,
        tokens: result.tokens ?? null,
        turns: result.turns,
        model: result.model ?? null,
      })
      .where('transcript_path', '=', transcriptPath)
      .execute();
  }

  /**
   * The runs this runtime started and never saw end: cut off when it last stopped. Closed as errors;
   * their interviews' turns are due again and run once more.
   */
  async closeInterruptedRuns(): Promise<string[]> {
    const held = this.db.selectFrom('interviews').select('id').where('runner_id', '=', this.runnerId);
    const open = await this.db.selectFrom('interview_runs').select(['transcript_path', 'interview_id']).where('ended_at', 'is', null).where('interview_id', 'in', held).execute();
    if (open.length === 0) return [];
    await this.db
      .updateTable('interview_runs')
      .set({ ended_at: this.stamp(), is_error: 1, error_kind: 'interrupted' })
      .where(
        'transcript_path',
        'in',
        open.map((run) => run.transcript_path),
      )
      .execute();
    return [...new Set(open.map((run) => run.interview_id))];
  }

  async runs(id: string): Promise<InterviewRun[]> {
    const rows = await this.db.selectFrom('interview_runs').selectAll().where('interview_id', '=', id).orderBy('seq').execute();
    return rows.map(toRun);
  }

  /** What each interview has spent, by id. Interviews with no run are absent. */
  async spendByInterview(): Promise<Map<string, Spend>> {
    const rows = await this.db.selectFrom('interview_runs').selectAll().execute();
    const runs = new Map<string, InterviewRun[]>();
    for (const run of rows.map(toRun)) runs.set(run.interviewId, [...(runs.get(run.interviewId) ?? []), run]);
    return new Map([...runs].map(([id, ofInterview]) => [id, spendOf(ofInterview)]));
  }

  /**
   * What each person's interviews spent since each of the moments given, by email in lower case,
   * counted as the jobs' spend is: the interviews and sessions with a run started in the window, a
   * session begun before it counted only for its part inside. Deleted interviews count too.
   */
  async spendByPerson(since: readonly string[]): Promise<Map<string, InterviewSpend[]>> {
    const rows = await this.db.selectFrom('interview_runs').selectAll().execute();
    const runs = new Map<string, InterviewRun[]>();
    for (const run of rows.map(toRun)) runs.set(run.person, [...(runs.get(run.person) ?? []), run]);
    return new Map(
      [...runs].map(([person, ofPerson]) => [
        person,
        since.map((from) => {
          const inside = ofPerson.filter((run) => run.startedAt >= from);
          return { since: from, interviews: new Set(inside.map((run) => run.interviewId)).size, sessions: new Set(inside.map((run) => run.sessionId)).size, ...spendSince(ofPerson, from) };
        }),
      ]),
    );
  }
}

function toInterview(row: Selectable<InterviewsTable>): Interview {
  return {
    id: row.id,
    person: row.person,
    repo: row.repo,
    flow: row.flow as InterviewFlow,
    prdName: row.prd_name,
    prd: row.prd,
    step: row.step as InterviewStep,
    status: row.status as InterviewStatus,
    pending: row.pending,
    error: row.error,
    trd: row.trd,
    interviewSession: row.interview_session,
    checkSession: row.check_session,
    autoMerge: row.auto_merge === null ? null : row.auto_merge === 1,
    approval: row.approval as Interview['approval'],
    issueNumber: row.issue_number,
    issueUrl: row.issue_url,
    runnerId: row.runner_id,
    leaseUntil: row.lease_until,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    filedAt: row.filed_at,
  };
}

function toRun(row: Selectable<InterviewRunsTable>): InterviewRun {
  return {
    seq: row.seq,
    interviewId: row.interview_id,
    person: row.person,
    label: row.label as InterviewRun['label'],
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
