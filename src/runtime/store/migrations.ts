import { sql, type ColumnDefinitionBuilder, type Kysely } from 'kysely';
import type { Migration, MigrationProvider } from 'kysely/migration';
/**
 * Migrations live in code so the same set runs at startup on every supported database.
 * Never edit one that has shipped; add the next.
 */

/** The two databases the runtime supports (DESIGN.md section 8). */
export type Dialect = 'sqlite' | 'postgres';

/**
 * A column numbered by the database itself. The one place the two databases are written apart:
 * Kysely writes `autoincrement` for SQLite and MySQL's `auto_increment` for Postgres, which
 * Postgres refuses, so Postgres gets its own `serial`. SQLite's tables are as they always were.
 */
const SEQUENCE: Record<Dialect, { type: 'integer' | 'serial'; key: (column: ColumnDefinitionBuilder) => ColumnDefinitionBuilder }> = {
  sqlite: { type: 'integer', key: (column) => column.primaryKey().autoIncrement() },
  postgres: { type: 'serial', key: (column) => column.primaryKey() },
};

/**
 * The loop counters as the first migration made them. Written out here, since the list in the
 * machine grows, and a counter added later gets its column from a migration of its own.
 */
const FIRST_COUNTERS = [
  'build_repairs',
  'migrations',
  'test_repairs',
  'review_rounds',
  'coverage_topups',
  'ci_fixes',
  'human_review_rounds',
  'question_rounds',
  'conflict_resolutions',
  'session_recoveries',
] as const;
const migrations = (dialect: Dialect): Record<string, Migration> => ({
  '0001_jobs_ledger_effects': {
    async up(db: Kysely<unknown>): Promise<void> {
      let jobs = db.schema
        .createTable('jobs')
        .addColumn('id', 'text', (c) => c.primaryKey())
        .addColumn('spec_id', 'text', (c) => c.notNull())
        .addColumn('repo', 'text', (c) => c.notNull())
        .addColumn('flow', 'text', (c) => c.notNull())
        .addColumn('auto_merge', 'integer', (c) => c.notNull())
        .addColumn('approval_required', 'integer', (c) => c.notNull())
        .addColumn('state', 'text', (c) => c.notNull())
        .addColumn('resume_state', 'text')
        .addColumn('state_before_question', 'text')
        .addColumn('reason', 'text')
        .addColumn('published', 'integer', (c) => c.notNull().defaultTo(0))
        .addColumn('coverage_done', 'integer', (c) => c.notNull().defaultTo(0));
      for (const counter of FIRST_COUNTERS) {
        jobs = jobs.addColumn(counter, 'integer', (c) => c.notNull().defaultTo(0));
      }
      await jobs
        .addColumn('branch', 'text')
        .addColumn('worktree_path', 'text')
        .addColumn('runner_id', 'text')
        .addColumn('lease_until', 'text')
        .addColumn('version', 'integer', (c) => c.notNull())
        .addColumn('created_at', 'text', (c) => c.notNull())
        .addColumn('updated_at', 'text', (c) => c.notNull())
        .addColumn('ended_at', 'text')
        .execute();

      // A second drop of the same spec id is rejected until the first job ends.
      await db.schema
        .createIndex('jobs_live_spec_id')
        .unique()
        .on('jobs')
        .column('spec_id')
        .where(sql.ref('ended_at'), 'is', null)
        .execute();
      await db.schema.createIndex('jobs_state').on('jobs').column('state').execute();

      await db.schema
        .createTable('job_events')
        .addColumn('seq', SEQUENCE[dialect].type, SEQUENCE[dialect].key)
        .addColumn('job_id', 'text', (c) => c.notNull().references('jobs.id'))
        .addColumn('at', 'text', (c) => c.notNull())
        .addColumn('kind', 'text', (c) => c.notNull())
        .addColumn('event_type', 'text')
        .addColumn('from_state', 'text')
        .addColumn('to_state', 'text')
        .addColumn('detail', 'text', (c) => c.notNull())
        .execute();
      await db.schema.createIndex('job_events_job').on('job_events').columns(['job_id', 'seq']).execute();

      await db.schema
        .createTable('effects')
        .addColumn('id', 'text', (c) => c.primaryKey())
        .addColumn('job_id', 'text', (c) => c.notNull().references('jobs.id'))
        .addColumn('kind', 'text', (c) => c.notNull())
        .addColumn('payload', 'text', (c) => c.notNull())
        .addColumn('status', 'text', (c) => c.notNull())
        .addColumn('attempts', 'integer', (c) => c.notNull().defaultTo(0))
        .addColumn('last_error', 'text')
        .addColumn('next_attempt_at', 'text', (c) => c.notNull())
        .addColumn('created_at', 'text', (c) => c.notNull())
        .addColumn('executed_at', 'text')
        .execute();
      await db.schema.createIndex('effects_pending').on('effects').columns(['status', 'next_attempt_at']).execute();
    },
  },
  '0002_sessions': {
    async up(db: Kysely<unknown>): Promise<void> {
      await db.schema
        .createTable('sessions')
        .addColumn('seq', SEQUENCE[dialect].type, SEQUENCE[dialect].key)
        .addColumn('transcript_path', 'text', (c) => c.notNull().unique())
        .addColumn('job_id', 'text', (c) => c.notNull().references('jobs.id'))
        .addColumn('label', 'text', (c) => c.notNull())
        .addColumn('role', 'text', (c) => c.notNull())
        .addColumn('harness', 'text', (c) => c.notNull())
        .addColumn('session_id', 'text', (c) => c.notNull())
        .addColumn('started_at', 'text', (c) => c.notNull())
        .addColumn('ended_at', 'text')
        .addColumn('is_error', 'integer')
        .addColumn('error_kind', 'text')
        .addColumn('cost_usd', 'double precision')
        .addColumn('tokens', 'integer')
        .addColumn('turns', 'integer', (c) => c.notNull().defaultTo(0))
        .addColumn('model', 'text')
        .execute();
      await db.schema.createIndex('sessions_job').on('sessions').columns(['job_id', 'seq']).execute();
    },
  },
  '0003_session_process': {
    async up(db: Kysely<unknown>): Promise<void> {
      await db.schema.alterTable('sessions').addColumn('pid', 'integer').execute();
      await db.schema.alterTable('sessions').addColumn('process_started_at', 'text').execute();
    },
  },
  '0004_pull_requests': {
    async up(db: Kysely<unknown>): Promise<void> {
      // One row per job, since every job opens exactly one pull request (DESIGN.md section 8).
      await db.schema
        .createTable('pull_requests')
        .addColumn('job_id', 'text', (c) => c.primaryKey().references('jobs.id'))
        .addColumn('repo', 'text', (c) => c.notNull())
        .addColumn('number', 'integer', (c) => c.notNull())
        .addColumn('url', 'text', (c) => c.notNull())
        .addColumn('base_branch', 'text', (c) => c.notNull())
        .addColumn('head_branch', 'text', (c) => c.notNull())
        .addColumn('state', 'text', (c) => c.notNull())
        .addColumn('opened_at', 'text', (c) => c.notNull())
        .addColumn('updated_at', 'text', (c) => c.notNull())
        .execute();
      await db.schema.createIndex('pull_requests_state').on('pull_requests').column('state').execute();
    },
  },
  '0005_pinned_required_checks': {
    async up(db: Kysely<unknown>): Promise<void> {
      // A JSON list of check names. A row from before this column has none, which never reads as green.
      await db.schema.alterTable('pull_requests').addColumn('required_checks', 'text', (c) => c.notNull().defaultTo('[]')).execute();
    },
  },
  '0006_findings': {
    async up(db: Kysely<unknown>): Promise<void> {
      // One row per finding of a review, kept for as long as the job is (DESIGN.md section 5).
      await db.schema
        .createTable('findings')
        .addColumn('seq', SEQUENCE[dialect].type, SEQUENCE[dialect].key)
        .addColumn('job_id', 'text', (c) => c.notNull().references('jobs.id'))
        .addColumn('id', 'text', (c) => c.notNull())
        .addColumn('role', 'text', (c) => c.notNull())
        .addColumn('round', 'integer', (c) => c.notNull())
        .addColumn('file', 'text', (c) => c.notNull())
        .addColumn('line', 'integer')
        .addColumn('severity', 'text', (c) => c.notNull())
        .addColumn('title', 'text', (c) => c.notNull())
        .addColumn('detail', 'text', (c) => c.notNull())
        .addColumn('status', 'text', (c) => c.notNull())
        .addColumn('answer', 'text')
        .addColumn('answer_reason', 'text')
        .addColumn('declines', 'integer', (c) => c.notNull().defaultTo(0))
        .addColumn('reply', 'text')
        .addColumn('raised_at', 'text', (c) => c.notNull())
        .addColumn('updated_at', 'text', (c) => c.notNull())
        .execute();
      await db.schema.createIndex('findings_job_id').unique().on('findings').columns(['job_id', 'id']).execute();
    },
  },
  '0007_replaced_head': {
    async up(db: Kysely<unknown>): Promise<void> {
      // The commit the pipeline's last push replaced on the code host. Null until a push replaces one.
      await db.schema.alterTable('pull_requests').addColumn('replaced_head', 'text').execute();
    },
  },
  '0008_job_name': {
    async up(db: Kysely<unknown>): Promise<void> {
      // The runtime names a job, and the spec's own id is gone (decided 2026-10-17). A job from
      // before keeps its spec id as its name. Spec ids were unique only among live jobs, so ended
      // jobs could share one; such a name gets the start of the job id appended to stay unique.
      await db.schema.dropIndex('jobs_live_spec_id').execute();
      await db.schema.alterTable('jobs').renameColumn('spec_id', 'name').execute();
      await sql`update jobs set name = name || '-' || substr(id, 1, 8)
                where exists (select 1 from jobs other where other.name = jobs.name and other.id <> jobs.id)`.execute(db);
      await db.schema.createIndex('jobs_name').unique().on('jobs').column('name').execute();
      // An exact duplicate of a spec whose job has not ended is refused, by a hash of its text.
      await db.schema.alterTable('jobs').addColumn('spec_hash', 'text').execute();
      await db.schema
        .createIndex('jobs_live_spec_hash')
        .unique()
        .on('jobs')
        .column('spec_hash')
        .where(sql.ref('ended_at'), 'is', null)
        .execute();
    },
  },
  '0009_reviewed_head': {
    async up(db: Kysely<unknown>): Promise<void> {
      // The commit the last review round saw. Approval waits for a review of anything after it
      // (decided 2026-11-01). Null until a round completes.
      await db.schema.alterTable('jobs').addColumn('reviewed_head', 'text').execute();
    },
  },
  '0010_merge_queue_evictions': {
    async up(db: Kysely<unknown>): Promise<void> {
      // How often a pull request that came back unmerged was handed over again (decided 2026-11-01).
      await db.schema.alterTable('jobs').addColumn('merge_queue_evictions', 'integer', (c) => c.notNull().defaultTo(0)).execute();
    },
  },
  '0011_handled_reviews': {
    async up(db: Kysely<unknown>): Promise<void> {
      // The newest review of a person the job has acted on, for change requests and questions apart
      // (decided 2026-11-01). Null until one is.
      await db.schema.alterTable('pull_requests').addColumn('handled_change_request', 'integer').execute();
      await db.schema.alterTable('pull_requests').addColumn('handled_question', 'integer').execute();
    },
  },
  '0012_awaiting_reviewer': {
    async up(db: Kysely<unknown>): Promise<void> {
      // The person whose fixed change request waits for their approval (decided 2026-11-01).
      await db.schema.alterTable('jobs').addColumn('awaiting_reviewer', 'text').execute();
    },
  },
  '0013_awaiting_reviewers': {
    async up(db: Kysely<unknown>): Promise<void> {
      // Every person whose change request stands is waited for, as GitHub counts them, not one
      // named person (decided 2026-11-01), so the job keeps only whether it waits.
      await db.schema.alterTable('jobs').addColumn('awaiting_reviewers', 'integer', (c) => c.notNull().defaultTo(0)).execute();
      await sql`update jobs set awaiting_reviewers = 1 where awaiting_reviewer is not null`.execute(db);
      await db.schema.alterTable('jobs').dropColumn('awaiting_reviewer').execute();
    },
  },
  '0014_no_test_repairs': {
    async up(db: Kysely<unknown>): Promise<void> {
      // A coverage measurement that fails parks the job at once, so its repair loop and cap are gone
      // (decided 2026-11-06).
      await db.schema.alterTable('jobs').dropColumn('test_repairs').execute();
    },
  },
  '0015_issues': {
    async up(db: Kysely<unknown>): Promise<void> {
      // The issue of the job's repository a job was taken from, and the last state of the job the
      // issue was told about (decided 2026-11-07). Both null for a job from the inbox.
      await db.schema.alterTable('jobs').addColumn('issue_number', 'integer').execute();
      await db.schema.alterTable('jobs').addColumn('issue_synced', 'text').execute();
    },
  },
  '0016_filed_issues': {
    async up(db: Kysely<unknown>): Promise<void> {
      // Every issue a check after a merge filed (decided 2026-11-21): a finding of the same check
      // and scope is told on the open issue instead of filed again, and a job taken from one is not
      // checked itself.
      await db.schema
        .createTable('filed_issues')
        .addColumn('seq', SEQUENCE[dialect].type, SEQUENCE[dialect].key)
        .addColumn('repo', 'text', (c) => c.notNull())
        .addColumn('check_name', 'text', (c) => c.notNull())
        .addColumn('scope', 'text', (c) => c.notNull())
        .addColumn('issue_number', 'integer', (c) => c.notNull())
        .addColumn('job_id', 'text', (c) => c.notNull())
        .addColumn('filed_at', 'text', (c) => c.notNull())
        .execute();
      await db.schema.createIndex('filed_issues_scope').on('filed_issues').columns(['repo', 'check_name', 'scope']).execute();
      await db.schema.createIndex('filed_issues_issue').on('filed_issues').columns(['repo', 'issue_number']).execute();
    },
  },
  '0017_finding_follow_ups': {
    async up(db: Kysely<unknown>): Promise<void> {
      // What a person decided about a finding nobody fixed, once its job merged (decided 2026-11-21):
      // filed as an issue that becomes a job, or dismissed.
      await db.schema.alterTable('findings').addColumn('follow_up', 'text').execute();
      await db.schema.alterTable('findings').addColumn('follow_up_at', 'text').execute();
      await db.schema.alterTable('findings').addColumn('follow_up_issue', 'integer').execute();
      await db.schema.alterTable('findings').addColumn('follow_up_url', 'text').execute();
    },
  },
  '0018_refused_issues': {
    async up(db: Kysely<unknown>): Promise<void> {
      // The sub-issues refused at intake (decided 2026-11-22): one is taken again only once the
      // coder is assigned to it, as an issue the coder was taken off is.
      await db.schema
        .createTable('refused_issues')
        .addColumn('seq', SEQUENCE[dialect].type, SEQUENCE[dialect].key)
        .addColumn('repo', 'text', (c) => c.notNull())
        .addColumn('issue_number', 'integer', (c) => c.notNull())
        .addColumn('refused_at', 'text', (c) => c.notNull())
        .execute();
      await db.schema.createIndex('refused_issues_issue').on('refused_issues').columns(['repo', 'issue_number']).execute();
    },
  },
  '0019_description_written': {
    async up(db: Kysely<unknown>): Promise<void> {
      // What the runtime last wrote as the pull request's title and its part of the description, so
      // a person's edit is told from its own, and when it stopped updating them (decided 2026-11-22).
      await db.schema.alterTable('pull_requests').addColumn('title_written', 'text').execute();
      await db.schema.alterTable('pull_requests').addColumn('part_written', 'text').execute();
      await db.schema.alterTable('pull_requests').addColumn('description_stopped', 'text').execute();
    },
  },
  '0020_rebased': {
    async up(db: Kysely<unknown>): Promise<void> {
      // Whether the branch was rebased on the base right before the first push and not changed
      // since, so a passing gate leads straight to the push, with no review (decided 2026-11-22).
      await db.schema.alterTable('jobs').addColumn('rebased', 'integer', (c) => c.notNull().defaultTo(0)).execute();
    },
  },
  '0021_red_bases': {
    async up(db: Kysely<unknown>): Promise<void> {
      // A CI job of a base branch that failed the tests a job's checks failed, from the first job that
      // waited on it until it passed again (decided 2026-11-22), so a person is told once for the
      // base, not once per job. `open` is 1 while it is red and null once it passed: the unique index
      // holds one open row per CI job, and leaves the closed ones be.
      await db.schema
        .createTable('red_bases')
        .addColumn('seq', SEQUENCE[dialect].type, SEQUENCE[dialect].key)
        .addColumn('repo', 'text', (c) => c.notNull())
        .addColumn('branch', 'text', (c) => c.notNull())
        .addColumn('workflow', 'text', (c) => c.notNull())
        .addColumn('job_name', 'text', (c) => c.notNull())
        .addColumn('url', 'text', (c) => c.notNull())
        .addColumn('commit_sha', 'text', (c) => c.notNull())
        .addColumn('tests', 'text', (c) => c.notNull())
        .addColumn('waiting', 'text', (c) => c.notNull())
        .addColumn('open', 'integer')
        .addColumn('opened_at', 'text', (c) => c.notNull())
        .addColumn('passed_url', 'text')
        .addColumn('passed_at', 'text')
        .execute();
      await db.schema.createIndex('red_bases_open').on('red_bases').columns(['repo', 'branch', 'workflow', 'job_name', 'open']).unique().execute();
    },
  },
  '0022_proved_head': {
    async up(db: Kysely<unknown>): Promise<void> {
      // Where the last round the proof covered ended once the pull request is open: the commit last
      // pushed, carried over a clean merge of the base (decided 2026-11-23). A later round's proof
      // undoes only what changed since.
      await db.schema.alterTable('jobs').addColumn('proved_head', 'text').execute();
      // The loop counter of the sessions that make the new tests prove the change.
      await db.schema.alterTable('jobs').addColumn('proof_fixes', 'integer', (c) => c.notNull().defaultTo(0)).execute();
    },
  },
  '0023_job_person': {
    async up(db: Kysely<unknown>): Promise<void> {
      // The email of the person whose agent logins run the job, fixed when the job is taken from its
      // issue (DESIGN.md section 13, setup decisions 5 and 14), so a later change to the people list
      // never moves a running job. Null for a job from before people were kept.
      await db.schema.alterTable('jobs').addColumn('person', 'text').execute();
    },
  },
  '0024_teampack_commit': {
    async up(db: Kysely<unknown>): Promise<void> {
      // The teampack commit a job runs under, kept to its end (DESIGN.md section 14, item 11,
      // decision (d)). Null while the teampack is a plain folder, and for a job from before; with a
      // teampack repository such a job takes the last good commit at its next step (decision (i)).
      await db.schema.alterTable('jobs').addColumn('teampack_commit', 'text').execute();
      // The teampack's repository as the runtimes on this database last found it (decision (h)), one
      // row: the last commit that loaded, which new jobs get, and the newest that did not, with why.
      // In the database, so a restart starts from the last good commit and every runtime agrees.
      await db.schema
        .createTable('teampack_state')
        .addColumn('id', 'integer', (c) => c.primaryKey())
        .addColumn('repo', 'text', (c) => c.notNull())
        .addColumn('good_commit', 'text')
        .addColumn('good_at', 'text')
        .addColumn('failed_commit', 'text')
        .addColumn('failed_reason', 'text')
        .addColumn('failed_at', 'text')
        .execute();
    },
  },
  '0025_job_title': {
    async up(db: Kysely<unknown>): Promise<void> {
      // The spec's title, the issue's title for a job from an issue (decided by Kristian,
      // 2026-11-28), shown on the dashboard in place of the job's name. In the database, so every
      // runtime on it can show it, not only the one holding the spec file. Null for a job from before.
      await db.schema.alterTable('jobs').addColumn('title', 'text').execute();
    },
  },
  '0026_interviews': {
    async up(db: Kysely<unknown>): Promise<void> {
      // The interviews on the dashboard (DESIGN.md section 14, item 122): a person uploads a PRD and
      // is interviewed on it, and the TRD it leads to is filed as an issue. In the database (decision
      // (e)), held by the runtime that started it with a lease, since the agent tool keeps the
      // session on that machine's disk.
      await db.schema
        .createTable('interviews')
        .addColumn('id', 'text', (c) => c.primaryKey())
        .addColumn('person', 'text', (c) => c.notNull())
        .addColumn('repo', 'text', (c) => c.notNull())
        .addColumn('flow', 'text', (c) => c.notNull())
        .addColumn('prd_name', 'text', (c) => c.notNull())
        .addColumn('prd', 'text', (c) => c.notNull())
        .addColumn('step', 'text', (c) => c.notNull())
        .addColumn('status', 'text', (c) => c.notNull())
        .addColumn('pending', 'text')
        .addColumn('error', 'text')
        .addColumn('trd', 'text')
        .addColumn('interview_session', 'text')
        .addColumn('check_session', 'text')
        .addColumn('auto_merge', 'integer')
        .addColumn('approval', 'text')
        .addColumn('issue_number', 'integer')
        .addColumn('issue_url', 'text')
        .addColumn('runner_id', 'text')
        .addColumn('lease_until', 'text')
        .addColumn('created_at', 'text', (c) => c.notNull())
        .addColumn('updated_at', 'text', (c) => c.notNull())
        .addColumn('filed_at', 'text')
        .execute();
      await db.schema.createIndex('interviews_issue').on('interviews').columns(['repo', 'issue_number']).execute();
      await db.schema
        .createTable('interview_messages')
        .addColumn('seq', SEQUENCE[dialect].type, SEQUENCE[dialect].key)
        .addColumn('interview_id', 'text', (c) => c.notNull())
        .addColumn('at', 'text', (c) => c.notNull())
        .addColumn('author', 'text', (c) => c.notNull())
        .addColumn('text', 'text', (c) => c.notNull())
        .execute();
      await db.schema.createIndex('interview_messages_interview').on('interview_messages').columns(['interview_id', 'seq']).execute();
      // One row per run of an interview's sessions. No reference to the interview: deleting an
      // interview keeps its runs, so the People page's spend stays true (decisions (k) and (n)).
      await db.schema
        .createTable('interview_runs')
        .addColumn('seq', SEQUENCE[dialect].type, SEQUENCE[dialect].key)
        .addColumn('interview_id', 'text', (c) => c.notNull())
        .addColumn('person', 'text', (c) => c.notNull())
        .addColumn('label', 'text', (c) => c.notNull())
        .addColumn('harness', 'text', (c) => c.notNull())
        .addColumn('session_id', 'text', (c) => c.notNull())
        .addColumn('transcript_path', 'text', (c) => c.notNull())
        .addColumn('started_at', 'text', (c) => c.notNull())
        .addColumn('ended_at', 'text')
        .addColumn('is_error', 'integer')
        .addColumn('error_kind', 'text')
        .addColumn('cost_usd', 'double precision')
        .addColumn('tokens', 'integer')
        .addColumn('turns', 'integer', (c) => c.notNull().defaultTo(0))
        .addColumn('model', 'text')
        .execute();
      await db.schema.createIndex('interview_runs_interview').on('interview_runs').columns(['interview_id', 'seq']).execute();
    },
  },
  '0027_spec_reviews': {
    async up(db) {
      // The spec review at intake (DESIGN.md section 14, item 12). One row per text of an issue
      // reviewed, held with a lease by the runtime that runs it, as a job is.
      await db.schema
        .createTable('spec_reviews')
        .addColumn('id', 'text', (c) => c.primaryKey())
        .addColumn('repo', 'text', (c) => c.notNull())
        .addColumn('issue_number', 'integer', (c) => c.notNull())
        .addColumn('fingerprint', 'text', (c) => c.notNull())
        .addColumn('person', 'text', (c) => c.notNull())
        .addColumn('status', 'text', (c) => c.notNull())
        .addColumn('problems', 'text')
        .addColumn('refusal_sent_at', 'text')
        .addColumn('job_id', 'text')
        .addColumn('runner_id', 'text')
        .addColumn('lease_until', 'text')
        .addColumn('created_at', 'text', (c) => c.notNull())
        .addColumn('updated_at', 'text', (c) => c.notNull())
        .execute();
      await db.schema.createIndex('spec_reviews_issue').on('spec_reviews').columns(['repo', 'issue_number', 'fingerprint']).unique().execute();
      // No reference to the review: a run's cost stays on the People page whatever happens to it.
      await db.schema
        .createTable('spec_review_runs')
        .addColumn('seq', SEQUENCE[dialect].type, SEQUENCE[dialect].key)
        .addColumn('review_id', 'text', (c) => c.notNull())
        .addColumn('person', 'text', (c) => c.notNull())
        .addColumn('label', 'text', (c) => c.notNull())
        .addColumn('harness', 'text', (c) => c.notNull())
        .addColumn('session_id', 'text', (c) => c.notNull())
        .addColumn('transcript_path', 'text', (c) => c.notNull())
        .addColumn('started_at', 'text', (c) => c.notNull())
        .addColumn('ended_at', 'text')
        .addColumn('is_error', 'integer')
        .addColumn('error_kind', 'text')
        .addColumn('cost_usd', 'double precision')
        .addColumn('tokens', 'integer')
        .addColumn('turns', 'integer', (c) => c.notNull().defaultTo(0))
        .addColumn('model', 'text')
        .execute();
      await db.schema.createIndex('spec_review_runs_review').on('spec_review_runs').columns(['review_id', 'seq']).execute();
    },
  },
  '0028_taken_over': {
    async up(db) {
      // Taking over a pull request someone else opened (DESIGN.md section 15, assumption 123).
      await db.schema.alterTable('jobs').addColumn('taken_over', 'integer', (c) => c.notNull().defaultTo(0)).execute();
      await db.schema.alterTable('jobs').addColumn('taken_over_pr', 'integer').execute();
      await db.schema.alterTable('jobs').addColumn('label_event', 'text').execute();
      await db.schema.alterTable('jobs').addColumn('whole_reviewed', 'integer', (c) => c.notNull().defaultTo(0)).execute();
      await db.schema.alterTable('jobs').addColumn('whole_proved', 'integer', (c) => c.notNull().defaultTo(0)).execute();
      await db.schema.alterTable('jobs').addColumn('pr_synced', 'text').execute();
      // One job that has not ended per pull request taken over (r): two runtimes on one database
      // cannot both take the same one.
      await db.schema
        .createIndex('jobs_live_taken_over_pr')
        .unique()
        .on('jobs')
        .columns(['repo', 'taken_over_pr'])
        .where(sql.ref('ended_at'), 'is', null)
        .execute();
      await db.schema.alterTable('findings').addColumn('advisory', 'integer', (c) => c.notNull().defaultTo(0)).execute();
      await db.schema
        .createTable('takeover_answers')
        .addColumn('seq', SEQUENCE[dialect].type, SEQUENCE[dialect].key)
        .addColumn('repo', 'text', (c) => c.notNull())
        .addColumn('pr_number', 'integer', (c) => c.notNull())
        .addColumn('label_event', 'text', (c) => c.notNull())
        .addColumn('about', 'text', (c) => c.notNull())
        .addColumn('answered_at', 'text', (c) => c.notNull())
        .execute();
      await db.schema.createIndex('takeover_answers_once').unique().on('takeover_answers').columns(['repo', 'pr_number', 'label_event', 'about']).execute();
    },
  },
});

export const migrationProvider = (dialect: Dialect): MigrationProvider => ({
  getMigrations: async () => migrations(dialect),
});
