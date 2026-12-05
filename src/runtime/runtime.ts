import { existsSync } from 'node:fs';
import { mkdir, readdir, rm } from 'node:fs/promises';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { hostname } from 'node:os';
import { join } from 'node:path';
import type { Config } from './config/config.js';
import { createDashboard } from './dashboard/server.js';
import { BUILT_DASHBOARD } from './dashboard/static.js';
import { ForgeError, RateLimited, type ForgeAdapter } from '../adapters/forge/forge.js';
import { GitError } from './git.js';
import { resumeRefusal as resumeRefusalOf } from './park/park.js';
import { AccountCalls, asSource } from '../adapters/forge/github/calls.js';
import { githubForge } from '../adapters/forge/github/github.js';
import { pollPullRequests } from './pull-request/poller.js';
import { HARNESSES } from '../adapters/harness/harnesses.js';
import { STACKS } from '../adapters/stack/stacks.js';
import { createEffectExecutor } from './effects/handlers.js';
import { createNotifier } from './notify/notify.js';
import { containerExecutor, endLeftoverContainers } from './executor/container.js';
import { createScheduler, type EffectExecutor } from './effects/worker.js';
import { hostExecutor } from './executor/host.js';
import { Worktrees } from './worktree/worktrees.js';
import { listedEnvironment, sessionEnvironment } from './executor/listed-env.js';
import { scanIssues, syncIssues } from './intake/issues.js';
import { scanTakeovers, syncTakenOver } from './intake/takeover.js';
import type { TrackerAdapter } from '../adapters/tracker/tracker.js';
import { githubTracker } from '../adapters/tracker/github/github.js';
import { stdoutLogger, type Logger } from './log.js';
import { INTERVIEWER_ROLE, loadTeampack, type Teampack } from './teampack/teampack.js';
import { TeampackRepository, TeampackRepositoryError, fixedTeampack, type TeampackSource } from './teampack/teampacks.js';
import { loginRoundDue, runLoginRound } from './people/health.js';
import { harnessesUsed } from './people/people.js';
import { openDatabase } from './store/database.js';
import { InterviewStore } from './store/interview-store.js';
import { JobStore } from './store/job-store.js';
import { SpecReviewStore } from './store/spec-review-store.js';
import { createSpecReviews, sessionReviewer, type Reviewer } from './intake/spec-review.js';
import { createInterviewRunner } from './interviews/runner.js';
import type { HarnessAdapter } from '../adapters/harness/harness.js';

/** The runtime cannot start as configured. The message says what to change. */
export class StartupError extends Error {}

export interface Runtime {
  readonly store: JobStore;
  readonly teampack: Teampack;
  /** Where the dashboard is listening. */
  readonly address: { host: string; port: number };
  /** Start no more work, let the work under way finish, then close the dashboard and the database. */
  stop(): Promise<void>;
}

export interface RuntimeOptions {
  logger?: Logger;
  /** Pause between scheduler passes. */
  tickMs?: number;
  /**
   * What executes a job's effects, in place of the real handlers. For tests that drive a job purely
   * by injected events, with nothing run on the machine.
   */
  effects?: EffectExecutor;
  /** The code host, in place of the one the config names. For tests. */
  forge?: ForgeAdapter;
  /** Pause between looks at the open pull requests. */
  pollMs?: number;
  /** The issue tracker, in place of the one the config names. For tests. */
  tracker?: TrackerAdapter;
  /** Pause between looks at the issues. */
  issuePollMs?: number;
  /** Pause between looks at whether a day passed since the agent logins were last checked. */
  loginLookMs?: number;
  /** The built dashboard, in place of the one `npm run build` writes. For tests. */
  dashboardDir?: string;
  /**
   * The agent tools the dashboard's interviews run on, in place of the real ones. For tests: a test
   * that hands in its effects runs no interview turn unless it hands these in too.
   */
  interviewHarnesses?: Readonly<Record<string, HarnessAdapter>>;
  /**
   * What runs the spec review of an issue before it becomes a job, in place of a session of the
   * teampack's spec-reviewer role (DESIGN.md section 14, item 12). For tests.
   */
  specReviewer?: Reviewer;
}

/** The folders of the runtime root (DESIGN.md section 8), and the interviews' (section 14, item 122). */
const LAYOUT = ['repos', 'worktrees', 'jobs', 'jobs/archive', 'interviews', 'spec-reviews'];

/** The kill switch: while this file exists in the runtime root, the scheduler does nothing. */
const STOP_FILE = 'STOP';

/** The empty gh config folder every session is pointed at, so gh finds no login there. */
const NO_GH_LOGIN = 'no-gh-login';

const TICK_MS = 1000;

/** How often the open pull requests are looked at on the code host. */
const POLL_MS = 30_000;

/** How often the issues are looked at, every minute (DESIGN.md section 15, assumption 6). */
const ISSUE_POLL_MS = 60_000;

/**
 * How often the runtime looks at whether a day passed since the agent logins were last checked.
 * The time of the last round is kept in the people folder, so a restart does not check again.
 */
const LOGIN_LOOK_MS = 10 * 60_000;

/** How often the calls to the code host are reported in the log. */
const COUNT_MS = 10 * 60_000;

/**
 * The one process (DESIGN.md section 3): it owns the database, the state machine, the scheduler
 * loop, and the dashboard. A job's work is done by the effect handlers, for real. With
 * `dry_run: true` the push and the pull request are recorded, not made.
 */
export async function startRuntime(config: Config, options: RuntimeOptions = {}): Promise<Runtime> {
  const logger = options.logger ?? stdoutLogger;
  const tickMs = options.tickMs ?? TICK_MS;

  // A plain folder is read once, at startup: every cap and switch a job runs under comes from the
  // teampack. A teampack repository is opened below, once the database is (DESIGN.md section 14,
  // item 11): each job then runs under the commit it started with.
  const folderTeampack = config.teampackRepo === null ? loadTeampack(config.teampack) : undefined;

  // Checked now so a variable that is listed but not set stops the start, not a job's first build.
  const commandEnv = listedEnvironment('command_env', config.commandEnv, config.file);
  const noGhLogin = join(config.runtimeRoot, NO_GH_LOGIN);
  const sessionEnv = sessionEnvironment(config.sessionEnv, config.file, noGhLogin);

  // Even a dry run fetches the repository for real, so the coder's token is needed from the start.
  const coderToken = config.forge.coderToken;
  if (options.effects === undefined && coderToken === undefined) {
    throw new StartupError(
      `${config.secretsFile} has no CODER_PAT. The runtime fetches every repository with the coder's token. ` +
        'Add a line CODER_PAT=<token> to that file, and keep its mode at 600.',
    );
  }
  // Every job runs on the agent logins of the person whose issue it is (DESIGN.md section 13, setup
  // decision 5). With nobody listed, every issue would be refused; say so now instead.
  if (options.effects === undefined && config.people.length === 0) {
    throw new StartupError(
      `${config.file} lists no people. Each job runs on the agent logins of the person who opened its issue, so every issue would be refused. ` +
        'Add a person with agentsatwork people add <email>.',
    );
  }
  // Two identities, always (decided 2026-09-19): the author of a pull request cannot approve it.
  const reviewerToken = config.forge.reviewerToken;
  if (options.effects === undefined && reviewerToken === undefined) {
    throw new StartupError(
      `${config.secretsFile} has no REVIEWER_PAT. A second account approves the pull requests, since the coder cannot approve its own. ` +
        'Add a line REVIEWER_PAT=<token> of that account to the file, and keep its mode at 600.',
    );
  }

  for (const folder of LAYOUT) await mkdir(join(config.runtimeRoot, folder), { recursive: true });
  // The inbox was dropped (decided 2026-11-21): a spec still lying in an old one is never taken.
  const inbox = join(config.runtimeRoot, 'inbox');
  const waiting = existsSync(inbox) ? (await readdir(inbox)).filter((name) => name.endsWith('.md')) : [];
  if (waiting.length > 0) {
    logger.info('the inbox is gone, and specs are still in it; file each as an issue with agentsatwork submit <file>', { inbox, specs: waiting });
  }
  // Emptied at every start: whatever a session wrote there is not handed to the next one.
  await rm(noGhLogin, { recursive: true, force: true });
  await mkdir(noGhLogin);
  let db;
  try {
    ({ db } = await openDatabase(config.database));
  } catch (error) {
    const where = config.database.kind === 'sqlite' ? config.database.file : 'the Postgres database DATABASE_URL names';
    const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
    throw new StartupError(`cannot open ${where}: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
  // The same on every start of this runtime, so a restart finds its jobs still its own; another
  // runtime on another machine, or with another root, is another runner (DESIGN.md section 8).
  // The caps of a job are those of the teampack it runs under, which the source gives once it is open.
  let teampacks: TeampackSource | undefined = folderTeampack ? fixedTeampack(folderTeampack) : undefined;
  const runnerId = `${hostname()}:${config.runtimeRoot}`;
  const store = new JobStore(db, (commit) => teampacks!.of(commit).policy, { logger, runnerId });
  await store.claimJobs();
  // The dashboard's interviews, held by the same runner id as the jobs (DESIGN.md section 14, item 122).
  const interviewStore = new InterviewStore(db, { runnerId });
  // The spec reviews at intake, held by the same runner id (DESIGN.md section 14, item 12).
  const specReviewStore = new SpecReviewStore(db, { runnerId });
  let repository: TeampackRepository | undefined;
  if (config.teampackRepo !== null) {
    if (coderToken === undefined) {
      await db.destroy();
      throw new StartupError(`${config.secretsFile} has no CODER_PAT, and the runtime fetches the teampack repository ${config.teampackRepo} with the coder's token.`);
    }
    try {
      repository = await TeampackRepository.open({
        repo: config.teampackRepo,
        dir: config.teampack,
        runtimeRoot: config.runtimeRoot,
        remoteUrl: `https://x-access-token:${coderToken}@github.com/${config.teampackRepo}.git`,
        store,
        logger,
      });
    } catch (error) {
      await db.destroy();
      if (error instanceof TeampackRepositoryError) throw new StartupError(error.message);
      if (error instanceof GitError) {
        throw new StartupError(`the teampack repository ${config.teampackRepo} could not be read with the coder's token: ${error.message}. Check the name in teampack_repo, and that the coder's token covers that repository.`);
      }
      throw error;
    }
    teampacks = repository;
  }
  const source = teampacks!;
  // The teampack new jobs get now: the one the runtime-wide work (the agent tools, the login round) reads.
  const teampack = source.of(null);

  const dashboardUrl = `http://${config.dashboard.host.includes(':') ? `[${config.dashboard.host}]` : config.dashboard.host}:${config.dashboard.port}/dashboard`;
  const notify = config.notify ? { send: createNotifier({ format: config.notify.format, webhookUrl: config.notify.webhookUrl }), dashboardUrl } : undefined;
  // The agent tools the teampack's roles use, each person's login to which runs their jobs.
  const toolsUsed = harnessesUsed(teampack).flatMap((id) => HARNESSES[id] ?? []);
  // No agent reads the secrets file or anyone's logins, its own person's included.
  const secretPaths = [config.secretsFile, config.peopleDir];

  // The work itself: on this machine it is real, also in dry run. Only what would leave the
  // machine (the push, the pull request) is withheld in dry run and written to the ledger instead.
  let execute = options.effects;
  let abort: ((jobId: string) => boolean) | undefined;
  // Each account's rate limit and call count, shared by every adapter of its token (decided 2026-11-21).
  const coderCalls = new AccountCalls(config.forge.coder);
  const reviewerCalls = new AccountCalls(config.forge.reviewer);
  const forge = options.forge ?? (coderToken === undefined ? undefined : githubForge({ executor: hostExecutor, coderToken, path: process.env.PATH ?? '', calls: coderCalls }));
  const reviewerForge = reviewerToken === undefined ? undefined : githubForge({ executor: hostExecutor, coderToken: reviewerToken, path: process.env.PATH ?? '', calls: reviewerCalls });
  // From the config, never asked of the code host at run time (decided 2026-11-01); doctor checks them.
  const pipelineLogins = [config.forge.coder, config.forge.reviewer];
  // Issues are read and written with the coder's token: they are assigned to that account.
  // Only a test runs without the token, and then without issues unless it hands in a tracker.
  const tracker = options.tracker ?? (coderToken === undefined ? undefined : githubTracker({ executor: hostExecutor, coderToken, path: process.env.PATH ?? '', calls: coderCalls }));
  // One for the jobs and the interviews alike, so git work on one clone queues behind itself.
  const worktrees = forge === undefined ? undefined : new Worktrees({ runtimeRoot: config.runtimeRoot, remoteUrl: forge.remoteUrl });
  if (execute === undefined) {
    const worker = createEffectExecutor({
      store,
      runtimeRoot: config.runtimeRoot,
      teampacks: source,
      worktrees: worktrees!,
      harnesses: HARNESSES,
      stacks: STACKS,
      executor: hostExecutor,
      commandEnv,
      sessionEnv,
      peopleDir: config.peopleDir,
      secretPaths,
      forge: forge!,
      reviewerForge: reviewerForge!,
      pipelineLogins,
      ...(tracker ? { tracker } : {}),
      dryRun: config.dryRun,
      logger,
      containers: (how) => containerExecutor({ ...how, cliEnv: containerCliEnv() }),
      dashboardUrl,
      ...(notify ? { notify } : {}),
    });
    execute = worker;
    abort = worker.abort;
  }
  const effects = execute;

  // The dashboard's interviews run their turns on this machine, as jobs do. A test that hands in its
  // effects runs none, unless it hands in the agent tools to run them on.
  const interviewHarnesses = options.interviewHarnesses ?? (options.effects === undefined ? HARNESSES : undefined);
  const interviews =
    interviewHarnesses === undefined
      ? undefined
      : createInterviewRunner({
          store: interviewStore,
          runtimeRoot: config.runtimeRoot,
          teampack: () => source.of(null),
          harnesses: interviewHarnesses,
          executor: hostExecutor,
          sessionEnv,
          peopleDir: config.peopleDir,
          secretPaths,
          checkout: async (repo, path) => {
            if (!worktrees) throw new Error('the runtime has no code host to check the repository out from');
            await worktrees.checkout(repo, path);
          },
          removeCheckout: async (repo, path) => {
            await worktrees?.removeCheckout(repo, path);
          },
          logger,
        });
  // Before any turn runs: a run started and never closed was cut off when the runtime last stopped.
  // Its interview's turn is still due, and continues the session.
  const cutOff = await interviewStore.closeInterruptedRuns();
  if (cutOff.length > 0) logger.info('interview turns were interrupted when the runtime last stopped', { interviews: cutOff });

  // Each issue is reviewed before it becomes a job, in the background, on this machine. A review cut
  // off when the runtime last stopped runs again when the scan next sees its issue.
  await specReviewStore.closeInterruptedRuns();
  const specReviews = createSpecReviews({
    store: specReviewStore,
    reviewer:
      options.specReviewer ??
      sessionReviewer({
        store: specReviewStore,
        runtimeRoot: config.runtimeRoot,
        teampack: () => source.of(null),
        harnesses: HARNESSES,
        executor: hostExecutor,
        sessionEnv,
        peopleDir: config.peopleDir,
        secretPaths,
        checkout: async (repo, path) => {
          if (!worktrees) throw new Error('the runtime has no code host to check the repository out from');
          return worktrees.checkout(repo, path);
        },
        removeCheckout: async (repo, path) => {
          await worktrees?.removeCheckout(repo, path);
        },
      }),
    logger,
  });

  const waits = () => [coderCalls, reviewerCalls].flatMap((calls) => calls.waiting() ?? []);
  // A resume of a park only a person's answer can lift is refused while nothing is new (decided
  // 2026-11-21). When the code host cannot be read, the resume goes on, as the earlier pipeline lets it.
  const resumeRefusal = async (jobId: string): Promise<string | null> => {
    if (forge === undefined) return null;
    try {
      const job = await store.get(jobId);
      const reads = { forge, ...(tracker ? { tracker } : {}), pipelineLogins, cwd: config.runtimeRoot, ledger: await store.ledger(jobId), pullRequest: await store.pullRequestOf(jobId) };
      return await asSource('resume guard', () => resumeRefusalOf(reads, job));
    } catch (error) {
      if (!(error instanceof ForgeError) && !(error instanceof GitError)) throw error;
      logger.error('whether anything changed since the park could not be read; the resume goes on', { jobId, error: error.message });
      return null;
    }
  };
  // A finding nobody fixed, filed by a person from the merged job's page, is assigned to the coder
  // so it becomes a job (decided 2026-11-21).
  const createIssue = tracker?.createIssue?.bind(tracker);
  const fileIssue = createIssue
    ? (repo: string, text: { title: string; body: string }) => asSource('follow-up', () => createIssue(repo, { ...text, assignee: config.forge.coder }))
    : undefined;
  const server = createDashboard({
    config,
    store,
    interviews: interviewStore,
    specReviews: specReviewStore,
    interviewsOn: () => source.of(null).roles[INTERVIEWER_ROLE] !== undefined,
    capsOf: (job) => source.loadedOf(job.teampackCommit)?.policy.caps ?? null,
    logger,
    waits,
    resumeRefusal,
    jobView: { runtimeRoot: config.runtimeRoot, harnesses: HARNESSES },
    dashboardUrl,
    dashboardDir: options.dashboardDir ?? BUILT_DASHBOARD,
    ...(abort ? { abort } : {}),
    ...(fileIssue ? { fileIssue } : {}),
  });
  try {
    await listen(server, config.dashboard);
  } catch (error) {
    await db.destroy();
    throw error;
  }

  // Before any effect runs: a session that was started and never closed was cut off when the
  // runtime last stopped. Its job goes to session recovery.
  const interrupted = await store.recoverInterrupted((leftover) => hostExecutor.endLeftover(leftover));
  if (interrupted.length > 0) {
    logger.info('sessions were interrupted when the runtime last stopped', { jobs: interrupted });
    // A session in a container outlives the container CLI the runtime ended. Asked only after a
    // crash, and only of a container CLI that is there.
    const killed = await endLeftoverContainers(config.runtimeRoot, containerCliEnv());
    if (killed) logger.info('ended containers that outlived the runtime', { count: killed });
  }

  // An ended job that still has something to clean up: its cleanup failed, was cut off, or never
  // ran, since the job ended before cleanup was built. It is tried again (DESIGN.md section 8).
  const unclean: string[] = [];
  for (const job of await store.list()) {
    if (job.endedAt === null || !(await store.holds(job.id))) continue;
    const left =
      existsSync(join(config.runtimeRoot, 'jobs', job.name)) ||
      existsSync(join(config.runtimeRoot, 'worktrees', job.name)) ||
      // A pull request a job took over is never closed by its cleanup (assumption 123 (j)).
      (job.state === 'Cancelled' && !job.takenOver && (await store.pullRequestOf(job.id))?.state === 'open');
    if (left && (await store.queueCleanup(job.id))) unclean.push(job.name);
  }
  if (unclean.length > 0) logger.info('ended jobs are cleaned up again', { jobs: unclean });

  // Each effect's calls to the code host are counted under its kind.
  const counted: EffectExecutor = (effect) => asSource(`effect ${effect.spec.kind}`, () => effects(effect));
  const scheduler = createScheduler(store, counted, config.maxConcurrentJobs, (error) => logger.error('effect could not be settled', { error: String(error) }));

  const stopFile = join(config.runtimeRoot, STOP_FILE);
  const pollMs = options.pollMs ?? POLL_MS;
  const issuePollMs = options.issuePollMs ?? ISSUE_POLL_MS;
  let nextPoll = 0;
  let nextIssuePoll = 0;
  let nextTakeoverScan = 0;
  let nextCount = Date.now() + COUNT_MS;
  let nextCleanUp = 0;
  const limitLogged = new Map<string, string | null>();
  const reportCalls = async (): Promise<void> => {
    for (const [calls, adapter] of [[coderCalls, forge], [reviewerCalls, reviewerForge]] as const) {
      const counts = calls.takeCounts();
      let left: Record<string, unknown> | string = 'not read';
      if (adapter?.rateLimits && calls.waiting() === null) {
        try {
          left = await asSource('counting', () => adapter.rateLimits!());
        } catch (error) {
          left = `could not be read: ${error instanceof Error ? error.message : String(error)}`;
        }
      }
      logger.info('calls to the code host', { account: calls.account, minutes: COUNT_MS / 60_000, calls: counts, left });
    }
  };
  // Every person's agent logins are looked at once a day (DESIGN.md section 13, setup decision 13),
  // in the background: a round of sessions takes minutes, and no pass waits on it. Only the real
  // runtime looks; a test that hands in its effects runs no sessions.
  const loginLookMs = options.loginLookMs ?? LOGIN_LOOK_MS;
  let nextLoginLook = 0;
  let loginRound: Promise<void> | undefined;
  const lookAtLogins = (): void => {
    if (options.effects !== undefined || loginRound !== undefined || Date.now() < nextLoginLook) return;
    nextLoginLook = Date.now() + loginLookMs;
    if (!loginRoundDue(config.peopleDir, new Date())) return;
    loginRound = runLoginRound({
      people: config.people,
      harnesses: toolsUsed,
      peopleDir: config.peopleDir,
      teampack: source.of(null),
      base: sessionEnv,
      executor: hostExecutor,
      secretPaths,
      logger,
      dryRun: config.dryRun,
      ...(notify ? { notify } : {}),
    })
      .then(
        () => undefined,
        (error: unknown) => logger.error('the agent logins could not be checked', { error: String(error) }),
      )
      .finally(() => {
        loginRound = undefined;
      });
  };

  let paused = false;
  const pass = async (): Promise<void> => {
    const stop = existsSync(stopFile);
    if (stop !== paused) logger.info(stop ? 'paused: STOP file present' : 'resumed: STOP file removed', { file: stopFile });
    paused = stop;
    // A paused runtime takes no new work, and still holds its own jobs: otherwise another runtime
    // on the same database would take them over once the leases ran out.
    if (paused) {
      await interviewStore.renew();
      await specReviews.renew();
      return store.renewLeases();
    }
    lookAtLogins();
    await specReviews.renew();
    // The jobs this runtime holds stay held; a job another runtime let go is taken over, and its
    // cut-off sessions go to session recovery here, since that runtime cannot end them.
    // A job taken over runs under its own teampack commit, which this runtime may not have loaded yet.
    if ((await store.claimJobs()).length > 0) {
      if (repository) for (const commit of await store.unfinishedTeampackCommits()) await repository.ensure(commit);
      await store.recoverInterrupted();
    }
    // Checkouts of teampack commits no unfinished job runs under any more are removed.
    if (repository && Date.now() >= nextCleanUp) {
      nextCleanUp = Date.now() + COUNT_MS;
      const removed = await repository.cleanUp().catch((error: unknown) => {
        logger.error('teampack checkouts could not be removed', { error: String(error) });
        return [];
      });
      if (removed.length > 0) logger.info('removed teampack checkouts no job runs under', { commits: removed });
    }
    // While an account waits out a rate limit, intake and the poller skip their rounds: every call
    // would be refused (decided 2026-11-21). Effects wait on their own, by the time they are due.
    for (const calls of [coderCalls, reviewerCalls]) {
      const wait = calls.waiting();
      const until = wait?.until.toISOString() ?? null;
      if (until !== (limitLogged.get(calls.account) ?? null)) {
        if (wait) logger.info('waiting out a rate limit of the code host', { account: wait.account, limit: wait.limit, until });
        else logger.info('the rate limit of the code host has ended', { account: calls.account });
        limitLogged.set(calls.account, until);
      }
    }
    const coderWaits = coderCalls.waiting() !== null;
    try {
      // The issues assigned to the coder become jobs, and each issue hears what its job is doing.
      // Reading happens in dry run too; writing to an issue is logged instead.
      // Reading the issues, and asking whether each job's issue is closed, happen every minute; an
      // issue hears of its job's new state on the next pass.
      if (tracker && forge && !coderWaits) {
        const deps = {
          runtimeRoot: config.runtimeRoot,
          repos: config.repos,
          store,
          tracker,
          forge,
          coder: config.forge.coder,
          people: { list: config.people, dir: config.peopleDir, harnesses: toolsUsed },
          attachments: config.attachments,
          dryRun: config.dryRun,
          logger,
          interviews: interviewStore,
          specReviews,
          ...(abort ? { abort } : {}),
        };
        const full = Date.now() >= nextIssuePoll;
        await asSource('intake', async () => {
          if (full) {
            nextIssuePoll = Date.now() + issuePollMs;
            await scanIssues(deps);
          }
          await syncIssues(deps, { checkClosed: full });
        });
      }
      // Pull requests someone else opened and gave the auto-merge label become jobs (assumption 123),
      // read as often as the issues, and each hears what its job is doing.
      if (forge?.takeOver && worktrees && !coderWaits) {
        const takeOver = forge.takeOver;
        const deps = {
          runtimeRoot: config.runtimeRoot,
          repos: config.repos,
          store,
          forge,
          takeOver,
          repoConfig: (repo: string) => worktrees.repoConfig(repo),
          pipelineLogins,
          people: { list: config.people, dir: config.peopleDir, harnesses: toolsUsed },
          dryRun: config.dryRun,
          logger,
          dashboardUrl,
        };
        const full = Date.now() >= nextTakeoverScan;
        await asSource('takeover', async () => {
          if (full) {
            nextTakeoverScan = Date.now() + issuePollMs;
            await scanTakeovers(deps);
          }
          await syncTakenOver(deps);
        });
      }
      // The open pull requests are looked at every so often, not on every pass: each look is a call
      // to the code host. Looking only reads, so it happens in dry run too.
      if (forge && !coderWaits && Date.now() >= nextPoll) {
        nextPoll = Date.now() + pollMs;
        await asSource('poller', () => pollPullRequests({ store, forge, runtimeRoot: config.runtimeRoot, dryRun: config.dryRun, pipelineLogins, logger, ...(abort ? { abort } : {}) }));
      }
    } catch (error) {
      // The round stopped at the rate limit; the account now waits it out, and the log says so next pass.
      if (!(error instanceof RateLimited)) throw error;
    }
    // How many calls each part made, and what is left of each account's limits (decided 2026-11-21).
    if (Date.now() >= nextCount) {
      nextCount = Date.now() + COUNT_MS;
      await reportCalls();
    }
    // Starts what there is room for and comes back: a long session does not hold up the next pass.
    await scheduler.dispatch();
    // The interviews' turns, the same way: started here, and the pass does not wait on them.
    if (interviews) {
      await interviews.dispatch();
      if (Date.now() >= nextInterviewCleanUp) {
        nextInterviewCleanUp = Date.now() + COUNT_MS;
        await interviews.cleanUp().catch((error: unknown) => logger.error('the folders of deleted or filed interviews could not be removed', { error: String(error) }));
      }
    }
  };
  let nextInterviewCleanUp = 0;

  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> = Promise.resolve();
  const loop = (): void => {
    running = pass()
      .catch((error: unknown) => logger.error('scheduler pass failed', { error: String(error) }))
      .then(() => {
        if (!stopped) timer = setTimeout(loop, tickMs);
      });
  };
  loop();

  const { port } = server.address() as AddressInfo;
  return {
    store,
    teampack,
    address: { host: config.dashboard.host, port },
    async stop() {
      // First, before anything can settle: from here no job moves, and a session that ends is kept
      // as cut off by this stop, so the next start resumes it without using the job's recoveries.
      store.beginStop();
      stopped = true;
      clearTimeout(timer);
      // The work under way is ended at once, not waited for: a session can run for an hour, and a
      // restart for a config change should not. What was cut off runs again at the next start.
      for (const jobId of scheduler.busy()) abort?.(jobId);
      interviews?.abortAll();
      specReviews.abortAll();
      await running;
      await scheduler.idle();
      await interviews?.idle();
      await specReviews.idle();
      await loginRound;
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await db.destroy();
    },
  };
}

/**
 * What the container CLI runs with: the runtime's own PATH and HOME, where Docker keeps its
 * contexts, and any DOCKER_ variable that says which daemon to talk to. The CLI is the runtime's
 * own tool, as gh is; nothing of this reaches inside a container.
 */
function containerCliEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && (key === 'PATH' || key === 'HOME' || key.startsWith('DOCKER_'))) env[key] = value;
  }
  return env;
}

function listen(server: Server, { host, port }: Config['dashboard']): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', (error: NodeJS.ErrnoException) => {
      const why = error.code === 'EADDRINUSE' ? 'the address is already in use' : error.message;
      reject(new StartupError(`cannot open the dashboard on ${host}:${port}: ${why}. Change dashboard.bind.`));
    });
    server.listen(port, host, () => resolve());
  });
}
