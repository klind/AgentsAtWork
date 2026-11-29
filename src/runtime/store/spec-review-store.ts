import { randomUUID } from 'node:crypto';
import type { Selectable } from 'kysely';
import { spendSince, type BookedRun, type Spend } from '../sessions/spend.js';
import type { Db } from './database.js';
import { LEASE_GRACE_MS, LEASE_MS, LOCAL_RUNNER } from './job-store.js';
import type { SpecReviewRunsTable, SpecReviewsTable } from './schema.js';

/**
 * The spec reviews at intake (DESIGN.md section 14, item 12): before an issue becomes a job, the
 * teampack's `spec-reviewer` role reads it and says whether the agents can build and prove the work
 * with what they will have. One row per text of an issue, so the same text is never paid for twice.
 * A review that is running is held with a lease by the runtime running it, as a job is. Unlike an
 * interview's, a review keeps nothing on that machine's disk it needs, so a review whose runtime has
 * been gone past its lease and the grace is taken over and run again.
 */

export type SpecReviewStatus = 'running' | 'ok' | 'refused' | 'failed';

export interface SpecReview {
  id: string;
  repo: string;
  issueNumber: number;
  fingerprint: string;
  person: string;
  status: SpecReviewStatus;
  /** The lines of the refusal, for `refused` and `failed`. */
  problems: string[] | null;
  refusalSentAt: string | null;
  jobId: string | null;
  runnerId: string | null;
  leaseUntil: string | null;
  createdAt: string;
  updatedAt: string;
}

export type SpecReviewLabel = 'spec-review' | 'spec-review-retry';

export interface SpecReviewRun extends BookedRun {
  seq: number;
  reviewId: string;
  person: string;
  label: SpecReviewLabel;
  harness: string;
  transcriptPath: string;
  endedAt: string | null;
  isError: boolean | null;
  errorKind: string | null;
  model: string | null;
}

/** Spend per person in one window, as the People page shows it: issues reviewed that never became a job. */
export interface SpecReviewSpend extends Spend {
  since: string;
  reviews: number;
  sessions: number;
}

export interface SpecReviewStoreOptions {
  now?: () => Date;
  newId?: () => string;
  runnerId?: string;
  leaseMs?: number;
}

export class SpecReviewStore {
  private readonly now: () => Date;
  private readonly newId: () => string;
  readonly runnerId: string;
  private readonly leaseMs: number;

  constructor(
    private readonly db: Db,
    options: SpecReviewStoreOptions = {},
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

  /**
   * Start the review of this text of the issue, held by this runtime. Answers null when there is a
   * review of it already: another runtime, scanning the same issue, started it first.
   */
  async start(input: { repo: string; issueNumber: number; fingerprint: string; person: string }): Promise<SpecReview | null> {
    const at = this.stamp();
    const id = this.newId();
    const result = await this.db
      .insertInto('spec_reviews')
      .values({
        id,
        repo: input.repo,
        issue_number: input.issueNumber,
        fingerprint: input.fingerprint,
        person: input.person.toLowerCase(),
        status: 'running',
        problems: null,
        refusal_sent_at: null,
        job_id: null,
        runner_id: this.runnerId,
        lease_until: this.leaseUntil(),
        created_at: at,
        updated_at: at,
      })
      .onConflict((conflict) => conflict.columns(['repo', 'issue_number', 'fingerprint']).doNothing())
      .executeTakeFirst();
    if (Number(result.numInsertedOrUpdatedRows ?? 0) === 0) return null;
    return this.get(id);
  }

  async get(id: string): Promise<SpecReview> {
    const row = await this.db.selectFrom('spec_reviews').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
    return toReview(row);
  }

  /** The review of this text of the issue, if there is one. */
  async of(repo: string, issueNumber: number, fingerprint: string): Promise<SpecReview | null> {
    const row = await this.db
      .selectFrom('spec_reviews')
      .selectAll()
      .where('repo', '=', repo)
      .where('issue_number', '=', issueNumber)
      .where('fingerprint', '=', fingerprint)
      .executeTakeFirst();
    return row ? toReview(row) : null;
  }

  /** The reviews of the issue still running, whatever text they are of. */
  async runningOf(repo: string, issueNumber: number): Promise<SpecReview[]> {
    const rows = await this.db.selectFrom('spec_reviews').selectAll().where('repo', '=', repo).where('issue_number', '=', issueNumber).where('status', '=', 'running').execute();
    return rows.map(toReview);
  }

  /** Whether this runtime holds the review. */
  holds(review: SpecReview): boolean {
    return review.runnerId === this.runnerId;
  }

  /** Whether the runtime holding a running review has been gone longer than a lease and its grace. */
  stranded(review: SpecReview): boolean {
    if (review.status !== 'running' || review.runnerId === this.runnerId) return false;
    return review.leaseUntil === null || review.leaseUntil < new Date(this.now().getTime() - LEASE_GRACE_MS).toISOString();
  }

  /**
   * Take over a running review whose runtime is gone, to run it again here. Answers false when
   * another runtime took it over first, or it ended meanwhile.
   */
  async takeOver(review: SpecReview): Promise<boolean> {
    const result = await this.db
      .updateTable('spec_reviews')
      .set({ runner_id: this.runnerId, lease_until: this.leaseUntil(), updated_at: this.stamp() })
      .where('id', '=', review.id)
      .where('status', '=', 'running')
      .where((eb) => (review.runnerId === null ? eb('runner_id', 'is', null) : eb('runner_id', '=', review.runnerId)))
      .where((eb) => (review.leaseUntil === null ? eb('lease_until', 'is', null) : eb('lease_until', '=', review.leaseUntil)))
      .executeTakeFirst();
    if (Number(result.numUpdatedRows) === 0) return false;
    // The gone runtime's run never saw its end, and that runtime cannot close it.
    await this.db
      .updateTable('spec_review_runs')
      .set({ ended_at: this.stamp(), is_error: 1, error_kind: 'interrupted' })
      .where('review_id', '=', review.id)
      .where('ended_at', 'is', null)
      .execute();
    return true;
  }

  /**
   * Throw away a running review of an earlier text of the issue, as it was read: its answer would be
   * of a text the issue no longer has. Its runs stay, for the People page.
   */
  async discard(review: SpecReview): Promise<void> {
    await this.db
      .deleteFrom('spec_reviews')
      .where('id', '=', review.id)
      .where('status', '=', 'running')
      .where((eb) => (review.runnerId === null ? eb('runner_id', 'is', null) : eb('runner_id', '=', review.runnerId)))
      .execute();
  }

  /**
   * Review a text again whose review gave no answer, once its refusal was posted and the coder was
   * assigned to the issue again. Answers false when it is not such a review.
   */
  async again(id: string): Promise<boolean> {
    const result = await this.db
      .updateTable('spec_reviews')
      .set({ status: 'running', problems: null, refusal_sent_at: null, runner_id: this.runnerId, lease_until: this.leaseUntil(), updated_at: this.stamp() })
      .where('id', '=', id)
      .where('status', '=', 'failed')
      .where('refusal_sent_at', 'is not', null)
      .executeTakeFirst();
    return Number(result.numUpdatedRows) > 0;
  }

  /** Renew the leases of the running reviews this runtime holds, once half the lease has run. */
  async renew(): Promise<void> {
    const renewBefore = new Date(this.now().getTime() + this.leaseMs / 2).toISOString();
    await this.db
      .updateTable('spec_reviews')
      .set({ lease_until: this.leaseUntil() })
      .where('status', '=', 'running')
      .where('runner_id', '=', this.runnerId)
      .where((eb) => eb.or([eb('lease_until', 'is', null), eb('lease_until', '<', renewBefore)]))
      .execute();
  }

  /** The running reviews this runtime holds. */
  async held(): Promise<SpecReview[]> {
    const rows = await this.db.selectFrom('spec_reviews').selectAll().where('status', '=', 'running').where('runner_id', '=', this.runnerId).execute();
    return rows.map(toReview);
  }

  /**
   * The review's answer, and it is let go. Only while this runtime holds it running: a review taken
   * over by another runtime meanwhile keeps that one's answer. Answers whether it was kept.
   */
  async verdict(id: string, outcome: { status: 'ok' } | { status: 'refused' | 'failed'; problems: readonly string[] }): Promise<boolean> {
    const result = await this.db
      .updateTable('spec_reviews')
      .set({
        status: outcome.status,
        problems: outcome.status === 'ok' ? null : JSON.stringify(outcome.problems),
        runner_id: null,
        lease_until: null,
        updated_at: this.stamp(),
      })
      .where('id', '=', id)
      .where('status', '=', 'running')
      .where('runner_id', '=', this.runnerId)
      .executeTakeFirst();
    return Number(result.numUpdatedRows) > 0;
  }

  /** The refusal was written on the issue and the coder taken off it. */
  async refusalSent(id: string): Promise<void> {
    await this.db.updateTable('spec_reviews').set({ refusal_sent_at: this.stamp(), updated_at: this.stamp() }).where('id', '=', id).execute();
  }

  /**
   * The issue became this job: the review's runs move into the job's sessions, counted in its cost
   * and budget from now on, and are no longer the person's on the People page. One transaction, so a
   * run is counted in one place.
   */
  async accept(id: string, jobId: string, role: string): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      const marked = await trx.updateTable('spec_reviews').set({ job_id: jobId, updated_at: this.stamp() }).where('id', '=', id).where('job_id', 'is', null).executeTakeFirst();
      if (Number(marked.numUpdatedRows) === 0) return;
      const runs = await trx.selectFrom('spec_review_runs').selectAll().where('review_id', '=', id).orderBy('seq').execute();
      for (const run of runs) {
        // A run left open would read as a session the job's runtime died under, and send it to recovery.
        const open = run.ended_at === null;
        await trx
          .insertInto('sessions')
          .values({
            transcript_path: run.transcript_path,
            job_id: jobId,
            label: run.label,
            role,
            harness: run.harness,
            session_id: run.session_id,
            started_at: run.started_at,
            ended_at: open ? this.stamp() : run.ended_at,
            is_error: open ? 1 : run.is_error,
            error_kind: open ? 'interrupted' : run.error_kind,
            cost_usd: run.cost_usd,
            tokens: run.tokens,
            turns: run.turns,
            model: run.model,
            pid: null,
            process_started_at: null,
          })
          .onConflict((conflict) => conflict.column('transcript_path').doNothing())
          .execute();
      }
      await trx.deleteFrom('spec_review_runs').where('review_id', '=', id).execute();
    });
  }

  /**
   * The issue's job was made, and its accepted review never moved over: the runtime stopped between
   * the two. Moves it now.
   */
  async acceptLeftOver(repo: string, issueNumber: number, jobId: string, role: string): Promise<void> {
    const rows = await this.db
      .selectFrom('spec_reviews')
      .select('id')
      .where('repo', '=', repo)
      .where('issue_number', '=', issueNumber)
      .where('status', '=', 'ok')
      .where('job_id', 'is', null)
      .execute();
    for (const row of rows) await this.accept(row.id, jobId, role);
  }

  /** A run starts: on record before the tool runs, so a run the runtime died under is known. */
  async startRun(run: { reviewId: string; person: string; label: SpecReviewLabel; harness: string; sessionId: string; transcriptPath: string }): Promise<void> {
    await this.db
      .insertInto('spec_review_runs')
      .values({
        review_id: run.reviewId,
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
      .updateTable('spec_review_runs')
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

  /** The runs that never saw their end, of reviews this runtime holds: cut off when it last stopped. Closed as errors. */
  async closeInterruptedRuns(): Promise<void> {
    const held = this.db.selectFrom('spec_reviews').select('id').where('runner_id', '=', this.runnerId);
    await this.db
      .updateTable('spec_review_runs')
      .set({ ended_at: this.stamp(), is_error: 1, error_kind: 'interrupted' })
      .where('ended_at', 'is', null)
      .where('review_id', 'in', held)
      .execute();
  }

  async runs(id: string): Promise<SpecReviewRun[]> {
    const rows = await this.db.selectFrom('spec_review_runs').selectAll().where('review_id', '=', id).orderBy('seq').execute();
    return rows.map(toRun);
  }

  /**
   * What the reviews of issues that never became a job spent since each of the moments given, by
   * email in lower case, counted as the interviews' spend is. A review that became a job moved its
   * runs to the job, so every run left here counts.
   */
  async spendByPerson(since: readonly string[]): Promise<Map<string, SpecReviewSpend[]>> {
    const rows = await this.db.selectFrom('spec_review_runs').selectAll().execute();
    const runs = new Map<string, SpecReviewRun[]>();
    for (const run of rows.map(toRun)) runs.set(run.person, [...(runs.get(run.person) ?? []), run]);
    return new Map(
      [...runs].map(([person, ofPerson]) => [
        person,
        since.map((from) => {
          const inside = ofPerson.filter((run) => run.startedAt >= from);
          return { since: from, reviews: new Set(inside.map((run) => run.reviewId)).size, sessions: new Set(inside.map((run) => run.sessionId)).size, ...spendSince(ofPerson, from) };
        }),
      ]),
    );
  }
}

function toReview(row: Selectable<SpecReviewsTable>): SpecReview {
  return {
    id: row.id,
    repo: row.repo,
    issueNumber: row.issue_number,
    fingerprint: row.fingerprint,
    person: row.person,
    status: row.status as SpecReviewStatus,
    problems: row.problems === null ? null : (JSON.parse(row.problems) as string[]),
    refusalSentAt: row.refusal_sent_at,
    jobId: row.job_id,
    runnerId: row.runner_id,
    leaseUntil: row.lease_until,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toRun(row: Selectable<SpecReviewRunsTable>): SpecReviewRun {
  return {
    seq: row.seq,
    reviewId: row.review_id,
    person: row.person,
    label: row.label as SpecReviewLabel,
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
