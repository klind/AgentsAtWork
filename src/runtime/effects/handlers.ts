import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ForgeError, RateLimited, type ForgeAdapter } from '../../adapters/forge/forge.js';
import { sleep as realSleep } from '../../adapters/forge/github/calls.js';
import type { HarnessAdapter } from '../../adapters/harness/harness.js';
import { runCommand } from '../../adapters/stack/commands.js';
import type { RepoContext, StackAdapter } from '../../adapters/stack/stack.js';
import { CoverageReportError, measure, parseChangedLines, parseReport, type Measured } from '../coverage/coverage.js';
import { ConfigError } from '../config/reader.js';
import type { Executor } from '../executor/executor.js';
import type { ContainerOptions } from '../executor/container.js';
import type { Logger } from '../log.js';
import type { EffectSpec, Phase } from '../machine/effects.js';
import { budgetReason } from '../machine/budget.js';
import type { BudgetCap, BudgetSpent, EventOf, JobEvent, RedBaseCheck } from '../machine/events.js';
import { isTerminal, type State } from '../machine/states.js';
import type { Teampack } from '../teampack/teampack.js';
import type { TeampackSource } from '../teampack/teampacks.js';
import { NoLogin, harnessesUsed, personDir, personsSessionEnv } from '../people/people.js';
import { REPO_CONFIG_FILE, RepoConfigNotFoundError, parseRepoConfig, type RepoConfig } from '../repo/repo-config.js';
import { renderPrompt } from '../teampack/prompts.js';
import { SAMPLE_DIR, runGenerate } from '../sessions/generate.js';
import { runImplement } from '../sessions/implement.js';
import { AnswersError, parseAnswers, type Answer } from '../sessions/answers.js';
import { FINDINGS_DIR, findingId, writeFindingsFiles, type JobFinding } from '../sessions/findings.js';
import { PLAN_FILE, RequirementsError, readRequirements, type PlanRequirement } from '../sessions/requirements.js';
import { runReview } from '../sessions/review.js';
import { runSession, type SessionRun, type SessionSetup } from '../sessions/session.js';
import { reachedCap, spendSince, type Spend } from '../sessions/spend.js';
import { fixedSeverities, isFixable } from '../sessions/verdict.js';
import { GitError, git, type PushLease } from '../git.js';
import { workAfterOpening } from '../pull-request/after-opening.js';
import { EngineerAccountError, checkEngineerAccount, readEngineerAccount, type EngineerAccount } from '../pull-request/engineer.js';
import {
  approvalText,
  descriptionStoppedText,
  humanMergeText,
  pullRequestText,
  type CoverageOutcome,
  questionAnswerText,
  questionLimitText,
  reviewAddressedText,
  reviewAfterHandOverText,
  runtimePart,
  samePart,
  withPart,
} from '../pull-request/text.js';
import { PersonReviewError, parseQuestionAnswers, parseReviewOutcome } from '../sessions/person-review.js';
import { underPaths } from '../repo/paths.js';
import { parseSpec, type Spec } from '../spec/spec.js';
import { failedRequired } from '../pull-request/checks.js';
import type { NotifyEvent } from '../notify/notify.js';
import { nextReview } from '../pull-request/reviews.js';
import { NotYet, type Job, type JobPullRequest, type JobStore, type LedgerEntry, type PendingEffect } from '../store/job-store.js';
import * as postMerge from '../postmerge/postmerge.js';
import * as redBase from '../pull-request/red-base.js';
import { parseNameStatus, splitChanges, testFilesCommand, type Change, type ProofRound } from '../proof/proof.js';
import {
  MergeError,
  abortMerge,
  abortRebase,
  commitAll,
  commitMerge,
  continueRebase,
  mergeBase,
  mergeProgress,
  rebaseOnto,
  rebaseProgress,
  rebaseUnderway,
  takeIn as takeInRef,
  type AsOperator,
  type MergeProgress,
} from '../worktree/merge.js';
import type { TrackerAdapter } from '../../adapters/tracker/tracker.js';
import { lastPark, publishedHeads, publishedWork, sinceParkText, snapshot, writtenSincePark, type ParkReads } from '../park/park.js';
import { personActions } from '../park/actions.js';
import { runTriage, type TriageValues } from '../park/triage.js';
import { triageOfPark } from '../park/told.js';
import { WorktreeError, branchName, type Worktrees } from '../worktree/worktrees.js';
import type { EffectExecutor } from './worker.js';

export interface WorkerDeps {
  store: JobStore;
  runtimeRoot: string;
  /** Where each job's teampack comes from: the plain folder, or the commit the job runs under. */
  teampacks: TeampackSource;
  worktrees: Worktrees;
  /** The adapters this runtime has, by the id a teampack's role or a repo config names. */
  harnesses: Record<string, HarnessAdapter>;
  stacks: Record<string, StackAdapter>;
  executor: Executor;
  /** From `command_env` and `session_env` in the runtime config. */
  commandEnv: Record<string, string>;
  sessionEnv: Record<string, string>;
  /**
   * Where each person's agent logins are kept, from the runtime config. A job's sessions run on the
   * logins of its person (DESIGN.md section 13, setup decision 4), on top of `sessionEnv`.
   */
  peopleDir: string;
  /** Files and folders no agent may read. */
  secretPaths: string[];
  forge: ForgeAdapter;
  /** The code host as the reviewer account sees it, with `REVIEWER_PAT`. It approves pull requests. */
  reviewerForge: ForgeAdapter;
  /** The coder's and the reviewer's accounts, from the runtime config, whose reviews are not a person's. */
  pipelineLogins: readonly string[];
  /** From `dry_run` in the runtime config: every outward write is logged, not executed. */
  dryRun: boolean;
  logger: Logger;
  /**
   * Makes the executor of a job whose repository says `isolation: container`: one container per
   * process, of the image, seeing only the mounted folders.
   */
  containers?: (options: Pick<ContainerOptions, 'image' | 'mounts' | 'home' | 'runtimeRoot'>) => Executor;
  /** When notifications are on: what posts them, and the dashboard address they link to. */
  /** A job's notifications; the runtime's notifier, which also posts the daily login look, fits. */
  notify?: { send: (event: NotifyEvent) => Promise<void>; dashboardUrl: string };
  /** The dashboard's address, `http://host:port/dashboard`, for the links the park triage may name. */
  dashboardUrl?: string;
  /** How a rate limit met after paid work is waited out. For tests. */
  sleep?: (ms: number) => Promise<void>;
  /** The issue tracker, when the runtime has one: what people write on a job's issue after a park is read from it. */
  tracker?: TrackerAdapter;
}

type Detail = Record<string, unknown>;
type Handler<K extends EffectSpec['kind']> = (job: Job, spec: Extract<EffectSpec, { kind: K }>) => Promise<Detail>;

/** Where a failed gate leaves what the command printed, for the repair session. */
/**
 * What the reviewers of a pull request taken over are told in place of the plan's list (assumption
 * 123 (f) and (g)): there is no plan and no engineer's account, and every requirement is their own.
 */
const TAKEN_OVER_NO_PLAN =
  "(None. This job took over a pull request a person opened, so there is no plan, and no engineer's account in `.agent/pull-request.md` to check: their absence is not a finding. " +
  'Read what the change is meant to do from the spec below and from the code itself, and list each requirement you find with an id S1, S2, and so on. ' +
  "A requirement the branch does not meet still needs a finding that names it; that finding is noted for the pull request's author and blocks nothing.)";

const BUILD_FAILURE_FILE = join('.agent', 'build-failure.log');

/** Where the logs of the red checks are left, for the CI fix session. */
const CI_FAILURE_FILE = join('.agent', 'ci-failure.log');
/** How the CI failure file's second line starts: the failed tests that fail on the base branch too, as JSON. */
const ALSO_ON_BASE = 'also failing on the base branch: ';

/** Where the coverage gate leaves the changed lines no test ran, for the top-up session. */
const COVERAGE_GAPS_FILE = join('.agent', 'coverage-gaps.json');

/** Where a coverage command that failed leaves what it printed, for a person. */
const COVERAGE_FAILURE_FILE = join('.agent', 'coverage-failure.log');

/** Where a person's review is left for the engineer: its text and its line comments. */
const PERSON_REVIEW_FILE = join('.agent', 'person-review.json');

/** Where the engineer's note on a fixed change request waits for the push that posts it. */
const REVIEW_NOTE_FILE = join('.agent', 'review-note.json');

/** What the repository's migration command printed, for the migrate session. */
const MIGRATION_LOG_FILE = join('.agent', 'migration.log');

/**
 * Where a proof that found the tests passing with the code undone leaves, for the fix session, the
 * tests and the code of the round as JSON on its first two lines, then what the tests printed.
 */
const PROOF_FAILURE_FILE = join('.agent', 'proof-failure.log');

/**
 * The commit the rebase before the first push is made onto, written when the rebase starts and read
 * when it is settled, so a rebase finished on a base that moved meanwhile is told from one abandoned.
 */
const REBASE_ONTO_FILE = join('.agent', 'rebase-onto');
const PROOF_TESTS = 'tests: ';
const PROOF_CODE = 'code: ';

/**
 * In the job's folder, not its worktree: what people wrote and pushed since the last park, put
 * before the prompt of each session until a paid step after the resume has run (decided 2026-11-21).
 */
const SINCE_PARK_FILE = 'since-park.md';

/** The people's reviews a session is for, as they are left in the worktree, and the commit the worktree was at then. */
interface PersonReviewFile {
  head: string;
  reviews: { review_id: number; reviewer: string; text: string; comments: PersonComment[] }[];
}

interface PersonComment {
  id: number;
  thread: number;
  path: string;
  line: number;
  body: string;
}

/** Everyone who wrote the reviews, each once, in the order they first wrote. */
const peopleOf = (left: PersonReviewFile): string[] => [...new Set(left.reviews.map((review) => review.reviewer))];

/** The people by name, for a prompt or a reason: `alice`, `alice and bob`, `alice, bob and carol`. */
function namesOf(left: PersonReviewFile): string {
  const people = peopleOf(left);
  return people.length === 1 ? people[0]! : `${people.slice(0, -1).join(', ')} and ${people.at(-1)!}`;
}

const commentsOf = (left: PersonReviewFile): PersonComment[] => left.reviews.flatMap((review) => review.comments);

/** A job cannot go on as it is, and trying again would not help. It parks with the reason. */
class Stuck extends Error {}

/**
 * The effects that do real work. Each handler does the work on this machine and reports what
 * happened to the state machine as an event. An effect kind with no handler yet is listed in
 * `NOT_BUILT` and is recorded as such, never run in a made-up way.
 */
export function createEffectExecutor(deps: WorkerDeps): EffectWorker {
  const report = (job: Job, event: JobEvent) => deps.store.apply(job.id, event);  /** What is running right now, per job, and the switch that stops it. */
  const running = new Map<string, AbortController>();
  const signalOf = (job: Job): AbortSignal => running.get(job.id)!.signal;
  /** The environment of a session of the job on a tool: `session_env` with the login of the job's person (setup decision 4). */
  const envOf =
    (job: Job) =>
    (harness: HarnessAdapter): Record<string, string> =>
      personsSessionEnv(deps.sessionEnv, deps.peopleDir, job.person, harness);
  /**
   * A call to the code host made after the effect's paid work, which making the effect again would
   * repeat: a rate limit is waited out here instead (decided 2026-11-21).
   */
  const pastLimit = async <T>(job: Job, call: () => Promise<T>): Promise<T> => {
    for (;;) {
      try {
        return await call();
      } catch (error) {
        if (!(error instanceof RateLimited)) throw error;
        deps.logger.info('waiting out a rate limit of the code host after paid work', { jobId: job.id, until: error.until.toISOString() });
        await (deps.sleep ?? realSleep)(Math.max(0, error.until.getTime() - Date.now()));
      }
    }
  };
  /** The teampack the job runs under (DESIGN.md section 14, item 11, decision (d)). */
  const teampackOf = (job: Job): Teampack => deps.teampacks.of(job.teampackCommit);
  const jobDir = (job: Job) => join(deps.runtimeRoot, 'jobs', job.name);
  const pinnedConfig = (job: Job) => join(jobDir(job), 'repo-config.yml');
  /** The coverage gate's last measurement, kept for the pull request's description. */
  const coverageFile = (job: Job) => join(jobDir(job), 'coverage.json');
  /** How each round's proof ended (decided 2026-11-23), kept for the pull request's description. */
  const proofFile = (job: Job) => join(jobDir(job), 'proof.json');
  /** The throwaway copy of the branch a proof undoes the code in. */
  const proofCopy = (job: Job) => join(jobDir(job), 'proof');
  const sinceParkFile = (job: Job) => join(jobDir(job), SINCE_PARK_FILE);
  const parkReads = (): ParkReads => ({ forge: deps.forge, ...(deps.tracker ? { tracker: deps.tracker } : {}), pipelineLogins: deps.pipelineLogins, cwd: deps.runtimeRoot });

  /** The repo config the job runs under: the text kept when its worktree was prepared. */
  const repoConfig = (job: Job): RepoConfig => {
    const file = pinnedConfig(job);
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      throw new Stuck(`no repo config kept for this job at ${file}; its worktree has not been prepared`);
    }
    return parseRepoConfig(text, file);
  };

  const worktreeOf = (job: Job): { path: string; branch: string } => {
    if (job.worktreePath === null || job.branch === null) throw new Stuck('the job has no worktree yet');
    return { path: job.worktreePath, branch: job.branch };
  };

  const stackContext = (job: Job): { stack: StackAdapter; ctx: RepoContext } => {
    const config = repoConfig(job);
    const stack = deps.stacks[config.stack];
    if (!stack) {
      throw new Stuck(`${config.file} says stack: ${config.stack}, and this runtime has no such stack adapter. It has: ${Object.keys(deps.stacks).join(', ')}`);
    }
    return { stack, ctx: { worktree: worktreeOf(job).path, repoConfig: config, executor: executorFor(job), env: deps.commandEnv } };
  };

  /**
   * Where the job's sessions and the repository's commands run (DESIGN.md section 9): on the
   * machine, or with `isolation: container` in a container of the repository's image that sees only
   * the job's worktree, the job's own home folder, and the login folders of the job's person, which
   * a Codex or OpenCode session reads its login from (setup decision 7). The runtime's own git stays
   * on the machine.
   */
  const executorFor = (job: Job, folder: string = worktreeOf(job).path): Executor => {
    const config = repoConfig(job);
    if (config.isolation === 'host') return deps.executor;
    if (!deps.containers) throw new Stuck(`${config.file} says isolation: container, and this runtime has no container command to run one`);
    const home = join(jobDir(job), 'home');
    mkdirSync(home, { recursive: true });
    const logins = job.person === null || !existsSync(personDir(deps.peopleDir, job.person)) ? [] : [personDir(deps.peopleDir, job.person)];
    return deps.containers({ image: config.containerImage!, mounts: [folder, home, ...logins], home, runtimeRoot: deps.runtimeRoot });
  };

  /**
   * The pre-job check: is git there, and could each agent tool the teampack uses start a session right
   * now (its program is there, it is logged in). It costs a moment and no session, so a broken
   * environment parks the job at once with the doctor line as the reason (DESIGN.md section 13).
   * The rest of the checks belong to `doctor`.
   */
  const preflight: Handler<'preflight'> = async (job) => {
    const failed: string[] = [];
    const checked = ['git'];
    const git = await deps.executor.run({ command: { shell: 'command -v git' }, cwd: deps.runtimeRoot, env: deps.commandEnv, timeoutMs: 10_000 });
    if (git.exitCode !== 0) failed.push('git is not on the PATH that command_env passes on');
    // Each tool as the job's sessions will see it: with the login of the job's person.
    for (const harnessId of harnessesUsed(teampackOf(job))) {
      const harness = deps.harnesses[harnessId];
      if (!harness) continue;
      checked.push(harnessId);
      let env: Record<string, string>;
      try {
        env = personsSessionEnv(deps.sessionEnv, deps.peopleDir, job.person, harness);
      } catch (error) {
        if (!(error instanceof NoLogin)) throw error;
        failed.push(error.message);
        continue;
      }
      const lines = await harness.check({ executor: deps.executor, env, cwd: deps.runtimeRoot });
      failed.push(...lines.filter((line) => !line.passed).map((line) => line.found));
    }
    if (failed.length > 0) {
      await report(job, { type: 'PreflightFailed', reason: failed.join('; ') });
      return { passed: false, failed };
    }
    await report(job, { type: 'PreflightPassed' });
    return { passed: true, checked };
  };

  const prepareWorktree: Handler<'prepare-worktree'> = async (job) => {
    let prepared;
    try {
      // A job keeps the branch it was given; a new one is named by the job and its title.
      // A pull request taken over is worked on in its own branch, as the code host has it (assumption 123).
      prepared = job.takenOver
        ? await deps.worktrees.prepare(job, job.branch!, { existing: true })
        : await deps.worktrees.prepare(job, job.branch ?? branchName(job.name, specOf(job).title));
    } catch (error) {
      // What the repository says, or lacks, does not change by trying again. A failed fetch may.
      if (error instanceof RepoConfigNotFoundError || error instanceof ConfigError || error instanceof WorktreeError) {
        throw new Stuck(error.message);
      }
      throw error;
    }
    // The job runs under the repo config as it was now, whatever the repository changes later.
    mkdirSync(jobDir(job), { recursive: true });
    writeFileSync(pinnedConfig(job), prepared.repoConfigText);
    await deps.store.setWorktree(job.id, { branch: prepared.branch, path: prepared.path });
    await report(job, { type: 'WorktreeReady', approval: prepared.repoConfig.approval });
    return { worktree: prepared.path, branch: prepared.branch, baseBranch: prepared.repoConfig.baseBranch };
  };

  const specOf = (job: Job): Spec => {
    const specFile = join(jobDir(job), 'spec.md');
    let specText: string;
    try {
      specText = readFileSync(specFile, 'utf8');
    } catch {
      throw new Stuck(`no spec at ${specFile}`);
    }
    return parseSpec(specText, specFile);
  };
  const specBody = (job: Job): string => specOf(job).body;

  /**
   * The step where the job's work leaves the machine: push the branch, open the pull request. In
   * dry run neither happens (safety invariant 3): what would be sent is recorded in the ledger, the
   * pull request gets number 0, and the job goes on as if it had been opened. First, every time the
   * job comes here from review or approval, the branch is brought up to date with the base (decided
   * 2026-11-22); after a clean rebase whose gate passed, it is pushed with nothing fetched again.
   */
  const openPullRequest: Handler<'open-pull-request'> = async (job) => {
    const { path, branch } = worktreeOf(job);
    const config = repoConfig(job);
    await refuseProtected(job);

    // Only committed work is pushed, so work the engineer left uncommitted would be silently lost.
    const uncommitted = (await git(path, ['status', '--porcelain'])).trim();
    if (uncommitted !== '') {
      const files = uncommitted.split('\n');
      throw new Stuck(`the worktree has ${files.length} uncommitted change(s), starting with: ${files.slice(0, 3).join('; ')}`);
    }
    let lease: PushLease | undefined;
    if (job.rebased) {
      lease = leaseOf(await deps.store.ledger(job.id));
    } else {
      const updated = await updateBeforePush(job);
      if ('detail' in updated) return updated.detail;
      lease = updated.lease;
    }
    const commits = Number((await git(path, ['rev-list', '--count', `refs/remotes/origin/${config.baseBranch}..HEAD`])).trim());
    if (commits === 0) throw new Stuck(`the branch ${branch} has no commit that ${config.baseBranch} lacks, so there is nothing to open a pull request with`);

    const { title, body, part } = await describedAs(job);
    const pullRequest = { repo: job.repo, baseBranch: config.baseBranch, branch, title, body, labels: job.autoMerge ? [config.autoMergeLabel] : [] };

    // The checks this pull request must pass are fixed now, from where the repo config says they
    // come from. Reading them only reads, so it is done in dry run too.
    const requiredChecks = config.requiredChecks.source === 'list' ? config.requiredChecks.names : await deps.forge.requiredChecks(job.repo, config.baseBranch);

    // The first round the proof covered ends here; a later round's proof starts here (decided 2026-11-23).
    const head = (await git(path, ['rev-parse', 'HEAD'])).trim();
    if (deps.dryRun) {
      deps.logger.info('dry run: the branch is not pushed and the pull request is not opened', { jobId: job.id, branch, title });
      await deps.store.roundPushed(job.id, head);
      await report(job, { type: 'PullRequestOpened' });
      return { dryRun: true, commits, requiredChecks, pullRequest: { repo: job.repo, number: 0, url: `dryrun://${job.repo}/pull/${branch}` }, wouldOpen: pullRequest };
    }
    await deps.forge.push(path, job.repo, branch, lease);
    const opened = await deps.forge.openPullRequest(pullRequest);
    // On record before the job moves on, so the pull request is watched from its first moment.
    await deps.store.pullRequestOpened(job.id, { repo: job.repo, number: opened.number, url: opened.url, baseBranch: config.baseBranch, headBranch: branch, requiredChecks, written: { title, part } });
    await deps.store.roundPushed(job.id, head);
    await report(job, { type: 'PullRequestOpened' });
    return { commits, requiredChecks, pullRequest: opened, title, ...(lease === undefined ? {} : { lease: lease.expected ?? 'the branch must not exist' }) };
  };

  /**
   * Right before the first push, the branch is brought up to date with the base (decided
   * 2026-11-22). A person's commits on the branch published at a park are taken in first, by a
   * merge, and built and reviewed before anything else. Then, when the base has moved, the job's
   * commits are rebased on it: a clean rebase carries the review over and goes to the gate, a
   * conflict undoes the rebase and goes to the conflict session. Answers the lease to push with when
   * the base has not moved and the push can go ahead. Fetching only reads, and the rebase is local,
   * so dry run does all of it too.
   *
   * The branch on the code host can still hold the job's own commits from before an earlier rebase:
   * the work a park published, which the rebase gave new hashes. When it stands exactly at a commit
   * the job itself published, nobody pushed since, so nothing is taken in and the push replaces it,
   * with a lease on that commit (seen 2026-11-29: a rebase settled by the conflict session, then a
   * review round, sent the job here again, and its own published commits were taken for a person's).
   */
  const updateBeforePush = async (job: Job): Promise<{ detail: Detail } | { lease: PushLease | undefined }> => {
    const { path, branch } = worktreeOf(job);
    const base = repoConfig(job).baseBranch;
    await deps.worktrees.fetch(job.repo);
    const remoteRef = `refs/remotes/origin/${branch}`;
    const remote = (await gitSucceeds(path, ['rev-parse', '--verify', '--quiet', `${remoteRef}^{commit}`])) ? (await git(path, ['rev-parse', remoteRef])).trim() : null;
    const own = remote !== null && publishedHeads(await deps.store.ledger(job.id)).has(remote);
    if (remote !== null && !own && !(await gitSucceeds(path, ['merge-base', '--is-ancestor', remote, 'HEAD']))) {
      const commits = (await git(path, ['log', '--oneline', '--no-decorate', `HEAD..${remoteRef}`])).trim().split('\n').filter((line) => line !== '');
      let tookIn: 'fast-forward' | 'merge';
      try {
        tookIn = await takeInRef(asOperator(job), remoteRef, `Merge the commits pushed to ${branch}`);
      } catch (error) {
        if (error instanceof MergeError) throw new Stuck(`a person pushed commits to ${branch} before the pull request opened, and they cannot be taken in: ${error.message}`);
        throw error;
      }
      await report(job, { type: 'BranchTakenIn' });
      return { detail: { tookIn, commits } };
    }
    if (await gitSucceeds(path, ['merge-base', '--is-ancestor', baseRef(job), 'HEAD'])) return { lease: own ? { expected: remote } : undefined };

    const from = (await git(path, ['rev-parse', 'HEAD'])).trim();
    let rebased: Awaited<ReturnType<typeof rebaseOnto>>;
    try {
      rebased = await rebaseOnto(asOperator(job), baseRef(job));
    } catch (error) {
      if (!(error instanceof MergeError)) throw error;
      if (await rebaseUnderway(path)) await abortRebase(path);
      throw new Stuck(`the branch could not be rebased on ${base}: ${error.message}`);
    }
    if (rebased.at === 'conflicted') {
      await abortRebase(path);
      await report(job, { type: 'ConflictDetected' });
      return { detail: { conflicted: rebased.files, onto: base } };
    }
    const head = (await git(path, ['rev-parse', 'HEAD'])).trim();
    await deps.store.baseTakenIn(job.id, from, head, { type: 'BaseRebased', head, remote });
    return { detail: { rebased: { from, head, onto: base }, remote } };
  };

  /**
   * The lease the first push of a rebased branch holds to: where the branch stood on the code host
   * when the rebase was made, as its event recorded it. Never the clone's view of it now, which
   * another job's fetch may have moved past commits nobody took in.
   */
  const leaseOf = (ledger: readonly LedgerEntry[]): PushLease => {
    const entry = ledger.findLast((one) => one.kind === 'Transition' && one.eventType === 'BaseRebased');
    const event = entry?.detail.event as EventOf<'BaseRebased'> | undefined;
    if (event === undefined) throw new Stuck('the branch is marked as rebased, and the ledger has no record of the rebase to push it with');
    return { expected: event.remote };
  };

  /**
   * The engineer's summary and test plan from its file in the worktree. The build gate checked the
   * file after the last session that changed code, so a file that cannot be read here was changed
   * by hand since, and a person looks.
   */
  const engineerAccountOf = (job: Job): EngineerAccount => {
    try {
      return readEngineerAccount(worktreeOf(job).path);
    } catch (error) {
      if (error instanceof EngineerAccountError) throw new Stuck(`the engineer's account for the pull request cannot be read: ${error.message}`);
      throw error;
    }
  };

  /**
   * The pull request's title and description as the runtime would write them now: the spec, the
   * engineer's account, the review rounds, the coverage gate's measurement, and once it is open, the rounds of work since.
   */
  const describedAs = async (job: Job, opened?: JobPullRequest): Promise<{ title: string; body: string; part: string }> => {
    const rounds = (await deps.store.reviewRound(job.id)) - 1;
    const measured = existsSync(coverageFile(job)) ? (JSON.parse(readFileSync(coverageFile(job), 'utf8')) as CoverageOutcome) : undefined;
    const proof = proofRounds(job);
    return pullRequestText({
      ...(proof.length === 0 ? {} : { proof }),
      job: job.name,
      spec: specOf(job),
      engineer: engineerAccountOf(job),
      rounds,
      reviewers: teampackOf(job).reviewers,
      findings: await deps.store.findings(job.id),
      ...(measured === undefined ? {} : { coverage: measured }),
      ...(job.issueNumber === null ? {} : { issue: job.issueNumber }),
      ...(opened === undefined ? {} : { afterOpening: { work: workAfterOpening(await deps.store.ledger(job.id)), url: opened.url, base: opened.baseBranch } }),
    });
  };

  /**
   * Bring the runtime's part of the description up to date after a push or a review round (decided
   * 2026-11-22), and the title while it is still the runtime's. Only the part between the markers is
   * rewritten, and only when it changed. A part a person edited, or markers they removed, stop the
   * updates with one comment that gives the last version; the updates take up again once the part
   * is back as the runtime last wrote it. A refusal of the code host is logged and left for the next
   * round: a description never holds up a job.
   */
  const describePullRequest: Handler<'describe-pull-request'> = async (job) => {
    if (deps.dryRun) {
      deps.logger.info('dry run: the description of the pull request is not brought up to date', { jobId: job.id });
      return { dryRun: true };
    }
    const pullRequest = await pullRequestOf(job);
    const written = pullRequest.written;
    // A pull request taken over keeps its title and description as its author wrote them (assumption 123).
    if (job.takenOver) return { skipped: "the pull request was taken over, and its title and description are its author's" };
    // Opened before the runtime kept what it wrote: nothing tells its own text from a person's.
    if (written === null) return { skipped: 'the pull request was opened before the runtime kept what it wrote in it, so its description is left as it is' };
    const ref = { repo: pullRequest.repo, number: pullRequest.number, url: pullRequest.url };
    const wanted = await describedAs(job, pullRequest);
    try {
      const live = await deps.forge.pullRequestText(ref);
      const livePart = runtimePart(live.body);
      if (livePart === null || !samePart(livePart, written.part)) {
        if (pullRequest.descriptionStopped !== null) return { stopped: 'its part of the description was edited, and it was said so before' };
        await deps.forge.comment(ref, descriptionStoppedText({ job: job.name, part: written.part }));
        await deps.store.descriptionStopped(job.id, true);
        deps.logger.info('the description of the pull request is no longer brought up to date: a person edited its part', { jobId: job.id, pullRequest: pullRequest.url });
        return { stopped: livePart === null ? 'the markers of its part were removed' : 'its part was edited' };
      }
      const resumed = pullRequest.descriptionStopped !== null;
      if (resumed) await deps.store.descriptionStopped(job.id, false);
      // The title is the runtime's until a person changes it.
      const edit: { title?: string; body?: string } = {};
      if (live.title === written.title && wanted.title !== live.title) edit.title = wanted.title;
      if (!samePart(wanted.part, written.part)) edit.body = withPart(live.body, wanted.part);
      if (edit.title === undefined && edit.body === undefined) return { unchanged: true, ...(resumed ? { resumed: true } : {}) };
      await deps.forge.editPullRequest(ref, edit);
      await deps.store.descriptionWritten(job.id, { title: edit.title ?? written.title, part: wanted.part });
      return { ...(edit.body === undefined ? {} : { described: true }), ...(edit.title === undefined ? {} : { title: edit.title }), ...(resumed ? { resumed: true } : {}) };
    } catch (error) {
      if (!(error instanceof ForgeError) || error instanceof RateLimited) throw error;
      deps.logger.error('the description of the pull request could not be brought up to date; tried again after the next round', { jobId: job.id, error: error.message });
      return { failed: error.message };
    }
  };

  /**
   * Push a fix that was made after the pull request opened and has passed the build gate here
   * (DESIGN.md section 5). Never a force push. In dry run nothing is pushed.
   */
  /**
   * Safety invariant 5: a change that touches a protected path goes no further, not to review, not
   * to the code host. The branch's changes against the base branch as last fetched, committed or
   * not, are matched by the same rule as the human-merge paths: a prefix, ignoring case.
   */
  const refuseProtected = async (job: Job): Promise<void> => {
    const config = repoConfig(job);
    if (config.protectedPaths.length === 0) return;
    const { path } = worktreeOf(job);
    const committed = (await git(path, ['diff', '--name-only', `${baseRef(job)}...HEAD`])).split('\n');
    const uncommitted = (await git(path, ['status', '--porcelain', '--untracked-files=all'])).split('\n').map((line) => line.slice(3));
    const files = [...new Set([...committed, ...uncommitted].map((file) => file.trim()).filter((file) => file !== ''))];
    const touched = underPaths(files, config.protectedPaths);
    if (touched.length > 0) {
      throw new Stuck(`the change touches protected paths, which the pipeline never changes: ${touched.slice(0, 5).join(', ')}${touched.length > 5 ? ` and ${touched.length - 5} more` : ''}`);
    }
  };

  const push: Handler<'push'> = async (job, spec) => {
    const { path, branch } = worktreeOf(job);
    await refuseProtected(job);
    const pullRequest = await pullRequestOf(job);
    const uncommitted = (await git(path, ['status', '--porcelain'])).trim();
    if (uncommitted !== '') {
      const files = uncommitted.split('\n');
      throw new Stuck(`the worktree has ${files.length} uncommitted change(s), starting with: ${files.slice(0, 3).join('; ')}`);
    }
    const head = (await git(path, ['rev-parse', 'HEAD'])).trim();
    const status = await deps.forge.status({ repo: pullRequest.repo, number: pullRequest.number, url: pullRequest.url });
    // The whole change of a pull request taken over was reviewed and proved, and nothing was added to
    // it: the checks have seen this commit already (assumption 123 (i)).
    if (status.headSha === head && spec.unchanged === 'allowed') {
      await deps.store.roundPushed(job.id, head);
      return { unchanged: head };
    }
    // A fix that changed nothing would leave the pull request as red as it was, and be asked for again.
    if (status.headSha === head) throw new Stuck(`there is nothing to push: ${pullRequest.url} is already at ${head.slice(0, 7)}, so the last session committed nothing`);

    if (deps.dryRun) {
      deps.logger.info('dry run: the branch is not pushed', { jobId: job.id, branch, head });
      await deps.store.roundPushed(job.id, head);
      return { dryRun: true, wouldPush: head, ...(await postReviewNote(job, pullRequest)) };
    }
    await deps.forge.push(path, job.repo, branch);
    // The code host goes on naming the old commit for a moment after the push, and what it says
    // then about a conflict or the checks is about that commit (decided 2026-10-17).
    await deps.store.pullRequestPushed(job.id, status.headSha);
    // The next round's proof starts here (decided 2026-11-23).
    await deps.store.roundPushed(job.id, head);
    return { pushed: head, replaced: status.headSha, ...(await postReviewNote(job, pullRequest)) };
  };

  /**
   * A fixed change request is pushed: the engineer's note goes on the pull request, asking the
   * person to look again (decided 2026-11-01). The push is out, so a comment the code host refuses
   * is logged and not tried again: trying again would push nothing and park the job.
   */
  const postReviewNote = async (job: Job, pullRequest: JobPullRequest): Promise<Detail> => {
    const file = join(worktreeOf(job).path, REVIEW_NOTE_FILE);
    if (!existsSync(file)) return {};
    const { reviewers, note } = JSON.parse(readFileSync(file, 'utf8')) as { reviewers: string[]; note: string };
    const body = reviewAddressedText({ job: job.name, reviewers, note, pipelineMerges: job.autoMerge });
    rmSync(file);
    if (deps.dryRun) {
      deps.logger.info('dry run: the note on the change request is not posted', { jobId: job.id, pullRequest: pullRequest.url });
      return { wouldPostNote: reviewers };
    }
    try {
      await pastLimit(job, () => deps.forge.comment({ repo: pullRequest.repo, number: pullRequest.number, url: pullRequest.url }, body));
      return { notePosted: reviewers };
    } catch (error) {
      if (!(error instanceof ForgeError)) throw error;
      deps.logger.error('the note on the change request could not be posted', { jobId: job.id, pullRequest: pullRequest.url, error: error.message });
      return { noteFailed: error.message };
    }
  };

  /**
   * The one comment past the cap on questions, or the one telling people their reviews came after the
   * merge was handed over and are not acted on. In dry run it is not written.
   */
  const comment: Handler<'comment'> = async (job, spec) => {
    const pullRequest = await pullRequestOf(job);
    const ref = { repo: pullRequest.repo, number: pullRequest.number, url: pullRequest.url };
    if (deps.dryRun) {
      deps.logger.info('dry run: no comment is written on the pull request', { jobId: job.id, pullRequest: pullRequest.url });
      return { dryRun: true, about: spec.about };
    }
    let body: string;
    if (spec.about === 'question-limit-reached') {
      body = questionLimitText({ job: job.name, cap: teampackOf(job).policy.caps.question_rounds });
    } else {
      // The merge may be done by now, and then there is nobody to tell anything to.
      if ((await deps.forge.status(ref)).state !== 'OPEN') return { commented: false, about: spec.about };
      const late = (await deps.forge.reviews(ref)).filter((review) => spec.reviewIds.includes(review.id));
      body = reviewAfterHandOverText({ job: job.name, reviewers: [...new Set(late.map((review) => review.author))] });
    }
    await deps.forge.comment(ref, body);
    return { commented: spec.about };
  };

  /**
   * The rate limit a job parked on has lifted: resume it, as a person pressing resume would
   * (DESIGN.md section 5). The effect is due a minute after the reset time. A job that is no longer
   * parked on that same limit, because a person resumed or cancelled it, or it parked again on
   * something else, is left alone.
   */
  const scheduleResume: Handler<'schedule-resume'> = async (job, spec) => {
    if (job.state !== 'NeedsHuman' || job.reason !== `rate limited until ${spec.at}`) {
      return { skipped: `the job is ${job.state}${job.reason ? `: ${job.reason}` : ''}, no longer parked on the rate limit that lifted at ${spec.at}` };
    }
    await report(job, { type: 'ResumeRequested', by: 'rate limit lifted' });
    return { resumed: spec.at };
  };

  /**
   * A job without a pull request parked: its work exists only in its worktree, so it is pushed to
   * its branch for a person to fix on the code host (decided 2026-11-21, as the earlier pipeline does).
   * What is not committed becomes one checkpoint commit, never built or tested. One plain push with
   * the coder's account, never a force push: a branch a person pushed newer commits to refuses it,
   * and nothing on the code host changes. Never a pull request. A failure is recorded and changes
   * nothing about the job; the next park tries again. In dry run nothing is committed or pushed.
   */
  const publishWork: Handler<'publish-work'> = async (job) => {
    // A person resumed or cancelled the job before this came up: its work goes on, or has ended.
    if (job.state !== 'NeedsHuman') return { unavailable: `the job is ${job.state}` };
    if ((await deps.store.pullRequestOf(job.id)) !== null) return { unavailable: 'the job has a pull request, whose branch holds its work' };
    if (job.worktreePath === null || job.branch === null || !existsSync(job.worktreePath)) return { unavailable: 'the job has no worktree' };
    const { path, branch } = worktreeOf(job);
    if (deps.dryRun) {
      deps.logger.info('dry run: the work of the parked job is not published', { jobId: job.id, branch });
      return { dryRun: true, wouldPublish: branch };
    }
    const current = (await git(path, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
    if (current !== branch) return { publishFailed: `the worktree is on ${current}, not on the job's branch ${branch}` };
    if (await mergeUnderway(path)) return { publishFailed: 'a merge is under way in the worktree, and its half-done state is not published' };
    if (await rebaseUnderway(path)) return { publishFailed: 'a rebase is under way in the worktree, and its half-done state is not published' };
    try {
      // Safety invariant 5 holds here too: a change to a protected path never reaches the code host.
      await refuseProtected(job);
    } catch (error) {
      if (!(error instanceof Stuck)) throw error;
      return { unavailable: error.message };
    }
    let checkpoint: string | null;
    try {
      checkpoint = await commitAll(
        asOperator(job),
        `Checkpoint: unfinished work of parked job ${job.name}\n\n` +
          'The job stopped and waits for a person. This commit holds what was not committed yet. It was not built or tested.\n\n' +
          `AgentsAtWork-Checkpoint: ${job.id}`,
      );
    } catch (error) {
      if (!(error instanceof MergeError)) throw error;
      return { publishFailed: error.message };
    }
    const commits = Number((await git(path, ['rev-list', '--count', `${baseRef(job)}..HEAD`])).trim());
    if (commits === 0) return { unavailable: `no work yet: the branch has no commit that ${repoConfig(job).baseBranch} lacks` };
    const head = (await git(path, ['rev-parse', 'HEAD'])).trim();
    try {
      await deps.forge.push(path, job.repo, branch);
    } catch (error) {
      if (!(error instanceof ForgeError) || error instanceof RateLimited) throw error;
      deps.logger.error('the work of the parked job could not be published', { jobId: job.id, branch, error: error.message });
      return { publishFailed: error.message, ...(checkpoint === null ? {} : { checkpoint }) };
    }
    return { published: deps.forge.branchUrl(job.repo, branch), head, ...(checkpoint === null ? {} : { checkpoint }) };
  };

  /**
   * A park only a person's answer can lift: what the branch, the pull request, and the issue look
   * like now, kept so a resume can tell whether a person did anything since (decided 2026-11-21).
   * It only reads, so it is done in dry run too.
   */
  const rememberPark: Handler<'remember-park'> = async (job) => {
    if (job.state !== 'NeedsHuman') return { skipped: `the job is ${job.state}` };
    return { snapshot: await snapshot(parkReads(), job, await deps.store.pullRequestOf(job.id)) };
  };

  /**
   * First on every resume (decided 2026-11-21). A job whose work was published at the park takes in
   * the commits a person pushed to its branch since: a fast forward, or a merge commit when both
   * sides moved, never a rebase or a reset. A conflict, a deleted branch, or uncommitted changes
   * change nothing and park the job again. Then what people wrote on the pull request and the issue
   * since the park is kept for the next session, with those commits. Reading only reads, so that is
   * done in dry run too.
   */
  const takeIn: Handler<'take-in'> = async (job) => {
    const ledger = await deps.store.ledger(job.id);
    const park = lastPark(ledger);
    if (park === null) return { nothing: 'the job never parked' };
    rmSync(sinceParkFile(job), { force: true });
    const pullRequest = await deps.store.pullRequestOf(job.id);
    const commits: string[] = [];
    const detail: Detail = {};
    if (pullRequest === null && publishedWork(ledger) !== null) {
      const { path, branch } = worktreeOf(job);
      await deps.worktrees.fetch(job.repo);
      const ref = `refs/remotes/origin/${branch}`;
      if (!(await gitSucceeds(path, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]))) {
        throw new Stuck(`the job's work was published to ${branch}, and that branch is gone from the code host. Push the branch again, or cancel the job.`);
      }
      if (!(await gitSucceeds(path, ['merge-base', '--is-ancestor', ref, 'HEAD']))) {
        const uncommitted = (await git(path, ['status', '--porcelain'])).trim();
        if (uncommitted !== '') throw new Stuck(`a person pushed commits to ${branch}, and the worktree has uncommitted changes, so they are not taken in: ${uncommitted.split('\n').slice(0, 3).join('; ')}`);
        commits.push(...(await git(path, ['log', '--oneline', '--no-decorate', `HEAD..${ref}`])).trim().split('\n').filter((line) => line !== ''));
        detail.tookIn = await takeInRef(asOperator(job), ref, `Merge the commits pushed to ${branch} while the job was parked`);
        detail.commits = commits;
      }
    }
    const written = await writtenSincePark(parkReads(), job, pullRequest, new Date(park.at));
    if (written.length > 0 || commits.length > 0) {
      mkdirSync(jobDir(job), { recursive: true });
      writeFileSync(sinceParkFile(job), `${sinceParkText(written, commits)}\n`);
    }
    return { ...detail, written: written.map((one) => `${one.author}, ${one.where}`) };
  };

  /**
   * Tell the team's channel (decided 2026-09-19). A failure is logged and never touches the job, and
   * in dry run nothing is posted, since the webhook is outside this machine.
   */
  const notify: Handler<'notify'> = async (job, spec) => {
    // A person resumed or cancelled the job while its park was being explained: that park is over.
    if (spec.about === 'parked' && job.state !== 'NeedsHuman') return { skipped: `the job is ${job.state}, no longer parked`, about: spec.about };
    if (!deps.notify) return { notify: 'off', about: spec.about };
    const pullRequest = await deps.store.pullRequestOf(job.id);
    // The park's own publication and its explanation ran just before this, in the same transition's effects.
    const ledger = spec.about === 'parked' ? await deps.store.ledger(job.id) : [];
    const work = spec.about === 'parked' ? publishedWork(ledger) : null;
    const explanation = spec.about === 'parked' ? triageOfPark(ledger) : null;
    const event = {
      about: spec.about,
      job: { id: job.id, name: job.name, repo: job.repo, state: job.state, reason: job.reason },
      pullRequest: pullRequest?.url ?? null,
      ...(work === null ? {} : { workBranch: work.url }),
      ...(explanation === null ? {} : { explanation }),
      dashboard: deps.notify.dashboardUrl,
    };
    if (deps.dryRun) {
      deps.logger.info('dry run: no notification is posted', { jobId: job.id, about: spec.about });
      return { dryRun: true, about: spec.about };
    }
    try {
      await deps.notify.send(event);
      return { notified: spec.about };
    } catch (error) {
      const said = error instanceof Error ? error.message : String(error);
      deps.logger.error('the notification could not be posted', { jobId: job.id, about: spec.about, error: said });
      return { notifyFailed: said, about: spec.about };
    }
  };

  // The checks after a merge (decided 2026-11-21, DESIGN.md section 14 item 6). Each reads only the
  // code host's CI runs, and none ever changes the job: a check that cannot run says why in its
  // ledger entry, which the job's page shows, and there is no button to run it again.

  /** The merged pull request, or why the checks have none to look at. */
  const mergedPullRequest = async (job: Job): Promise<postMerge.MergedPullRequest | string> => {
    if (!deps.forge.ci) return 'the code host does not report CI runs';
    const pr = await deps.store.pullRequestOf(job.id);
    if (pr === null) return 'the job has no pull request';
    return { repo: pr.repo, number: pr.number, url: pr.url, baseBranch: pr.baseBranch, headBranch: pr.headBranch };
  };

  /** The repo config kept in the job's folder, which has moved to the archive by the time the checks run. */
  const keptRepoConfig = (job: Job): RepoConfig | string => {
    for (const dir of [jobDir(job), join(deps.runtimeRoot, 'jobs', 'archive', job.name)]) {
      const file = join(dir, 'repo-config.yml');
      if (!existsSync(file)) continue;
      try {
        return parseRepoConfig(readFileSync(file, 'utf8'), file);
      } catch (error) {
        return `the repo config kept for the job cannot be read: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`;
      }
    }
    return 'no repo config is kept for the job';
  };

  /** Look again in a minute, unless the check has waited two hours since the merge. Answers why it gave up. */
  // Timed by the store's clock, which stamped the merge time the effect carries.
  const lookAgain = (askedAt: Date, why: string): string => {
    const giveUp = askedAt.getTime() + postMerge.CHECK_HOURS * 3_600_000;
    const now = deps.store.time().getTime();
    if (now < giveUp) throw new NotYet(why, new Date(Math.min(giveUp, now + postMerge.LOOK_AGAIN_MS)));
    return `gave up ${postMerge.CHECK_HOURS} hours after the merge: ${why}`;
  };

  /** A job a check started is not checked itself, so a fix cannot file an issue about itself. */
  const startedByCheck = async (job: Job): Promise<boolean> => job.issueNumber !== null && (await deps.store.filedByCheck(job.repo, job.issueNumber));

  /**
   * File a finding as an issue assigned to the coder, so it becomes a job (decided 2026-11-21); when
   * the same check filed the same thing before and that issue is still open, say it again there.
   */
  const fileFinding = async (job: Job, check: 'flaky-tests' | 'slow-tests', scope: string, text: postMerge.IssueText): Promise<Detail> => {
    if (deps.dryRun) {
      deps.logger.info('dry run: no issue is filed', { jobId: job.id, check, title: text.title });
      return { scope, dryRun: text.title };
    }
    const tracker = deps.tracker!;
    const before = await deps.store.filedIssueOf(job.repo, check, scope);
    if (before && (await tracker.issueState(job.repo, before.issueNumber)) === 'open') {
      await tracker.comment(job.repo, before.issueNumber, text.again);
      return { scope, toldAgain: before.issueNumber, url: `https://github.com/${job.repo}/issues/${before.issueNumber}` };
    }
    // The coder's account, as the runtime config names it, first among the pipeline's two.
    const issue = await tracker.createIssue!(job.repo, { title: text.title, body: text.body, assignee: deps.pipelineLogins[0]! });
    await deps.store.issueFiled({ repo: job.repo, check, scope, issueNumber: issue.number, jobId: job.id });
    deps.logger.info('a check after the merge filed an issue', { jobId: job.id, check, issue: issue.url });
    return { scope, filed: issue.number, url: issue.url };
  };

  /** A failure to read the code host, as a check's outcome: the check ends and says why. */
  const unreadable = (error: unknown): string => {
    if (error instanceof ForgeError && !(error instanceof RateLimited)) return `the code host could not be read: ${error.message}`;
    throw error;
  };

  /**
   * Follow the base branch's CI run that contains the merge, for up to two hours, and tell the team
   * once when it ends red (decided 2026-11-21). Nothing else is done: that run may hold other
   * people's merges too, and a person decides.
   */
  const followBaseCi = async (job: Job, askedAt: Date): Promise<Detail> => {
    const pr = await mergedPullRequest(job);
    if (typeof pr === 'string') return { skipped: pr };
    let outcome: postMerge.BaseCi;
    try {
      const commit = await deps.forge.ci!.mergeCommit({ repo: pr.repo, number: pr.number, url: pr.url });
      if (commit === null) return { gaveUp: lookAgain(askedAt, 'the code host names no merge commit yet') };
      outcome = await postMerge.baseCi(deps.forge.ci!, pr, commit, askedAt, deps.store.time());
    } catch (error) {
      return { failure: unreadable(error) };
    }
    if (!outcome.settled) return { gaveUp: lookAgain(askedAt, outcome.why) };
    if (outcome.outcome === 'none') return { none: outcome.why };
    const detail: Detail = { outcome: outcome.outcome, branch: pr.baseBranch, commit: outcome.commit, runs: outcome.runs, failed: outcome.failed };
    if (outcome.outcome !== 'red') return detail;
    if (!deps.notify) return { ...detail, notify: 'off' };
    if (deps.dryRun) return { ...detail, notify: 'dry run' };
    try {
      await deps.notify.send({
        about: 'base-ci-red',
        job: { id: job.id, name: job.name, repo: job.repo, state: job.state, reason: job.reason },
        pullRequest: pr.url,
        baseCi: { branch: pr.baseBranch, commit: outcome.commit, failed: outcome.failed },
        dashboard: deps.notify.dashboardUrl,
      });
      return { ...detail, notified: true };
    } catch (error) {
      const said = error instanceof Error ? error.message : String(error);
      deps.logger.error('the notification could not be posted', { jobId: job.id, about: 'base-ci-red', error: said });
      return { ...detail, notifyFailed: said };
    }
  };

  /** File the pull request's flaky tests as issues (decided 2026-11-21). Its CI has ended by the merge, so this never waits. */
  const checkFlakyTests = async (job: Job): Promise<Detail> => {
    const pr = await mergedPullRequest(job);
    if (typeof pr === 'string') return { skipped: pr };
    if (!deps.tracker?.createIssue) return { skipped: 'the tracker cannot file issues' };
    if (await startedByCheck(job)) return { skipped: 'the job was started by a check after an earlier merge' };
    const config = keptRepoConfig(job);
    if (typeof config === 'string') return { failure: config };
    const stack = deps.stacks[config.stack];
    if (!stack) return { failure: `no stack adapter named ${config.stack}` };
    let found: { tests: postMerge.FlakyTest[]; machine: string[]; unread: string[] };
    try {
      const { jobs, unread } = await postMerge.flakyJobs(deps.forge.ci!, pr, deps.store.time());
      const { tests, machine } = await postMerge.flakyTests(deps.forge.ci!, pr.repo, jobs, (log) => stack.failedTests(log));
      found = { tests, machine, unread };
    } catch (error) {
      return { failure: unreadable(error) };
    }
    const issues: Detail[] = [];
    for (const test of found.tests) {
      try {
        issues.push(await fileFinding(job, 'flaky-tests', test.name, postMerge.flakyIssue(test, pr)));
      } catch (error) {
        issues.push({ scope: test.name, failure: unreadable(error) });
      }
    }
    return { flaky: found.tests.map((test) => test.name), issues, machine: found.machine, unread: found.unread };
  };

  /** File the test steps over their limits as issues (decided 2026-11-21), once the base branch's CI for the merge has ended. */
  const checkSlowTests = async (job: Job, askedAt: Date): Promise<Detail> => {
    const pr = await mergedPullRequest(job);
    if (typeof pr === 'string') return { skipped: pr };
    const config = keptRepoConfig(job);
    if (typeof config === 'string') return { failure: config };
    if (!config.slowTests) return { skipped: `the repository's ${REPO_CONFIG_FILE} has no slow_tests` };
    if (!deps.tracker?.createIssue) return { skipped: 'the tracker cannot file issues' };
    if (await startedByCheck(job)) return { skipped: 'the job was started by a check after an earlier merge' };
    const limits = config.slowTests;
    let steps: postMerge.SlowStep[];
    let timed: postMerge.Timed[];
    try {
      const commit = await deps.forge.ci!.mergeCommit({ repo: pr.repo, number: pr.number, url: pr.url });
      if (commit === null) return { gaveUp: lookAgain(askedAt, 'the code host names no merge commit yet') };
      const measured = await postMerge.measure(deps.forge.ci!, pr, commit, limits.step);
      if (!measured.ready) {
        // No run at all for a while means the base branch runs no CI on a push.
        if (measured.why.startsWith('no CI run') && deps.store.time().getTime() - askedAt.getTime() >= postMerge.NO_RUN_MINUTES * 60_000) return { none: measured.why };
        return { gaveUp: lookAgain(askedAt, measured.why) };
      }
      timed = measured.timed;
      if (timed.length === 0) return { none: `no CI job of the merge ran a step named "${limits.step}" that passed` };
      steps = await postMerge.slowSteps(deps.forge.ci!, pr, commit, timed, limits);
    } catch (error) {
      return { failure: unreadable(error) };
    }
    const issues: Detail[] = [];
    for (const step of steps) {
      const scope = `${step.workflow} / ${step.job}`;
      try {
        issues.push(await fileFinding(job, 'slow-tests', scope, postMerge.slowIssue(step, pr, limits)));
      } catch (error) {
        issues.push({ scope, failure: unreadable(error) });
      }
    }
    return { timed, slow: steps.map((step) => ({ workflow: step.workflow, job: step.job, seconds: step.seconds, limit: step.limit })), issues };
  };

  // A base branch that is itself red (decided 2026-11-22, DESIGN.md section 15): the job waits for
  // it to be fixed instead of fixing it.

  /** Tell the team about a base branch that holds jobs back, or lets them go on. A failure is logged and changes nothing. */
  const tellBase = async (job: Job, about: 'base-red' | 'base-fixed', base: NonNullable<NotifyEvent['redBase']>): Promise<Detail> => {
    if (!deps.notify) return { notify: 'off' };
    if (deps.dryRun) return { notify: 'dry run' };
    try {
      const pullRequest = await deps.store.pullRequestOf(job.id);
      await deps.notify.send({
        about,
        job: { id: job.id, name: job.name, repo: job.repo, state: job.state, reason: job.reason },
        pullRequest: pullRequest?.url ?? null,
        redBase: base,
        dashboard: deps.notify.dashboardUrl,
      });
      return { notified: about };
    } catch (error) {
      const said = error instanceof Error ? error.message : String(error);
      deps.logger.error('the notification could not be posted', { jobId: job.id, about, error: said });
      return { notifyFailed: said };
    }
  };

  /**
   * A red required check: before any fix, the base branch's CI on the base commit the branch contains
   * is read, once it has ended, and compared with the tests the red checks failed (decided
   * 2026-11-22). When the base failed every one of them, the job waits on the base, and a person is
   * told the first time a job waits on that red CI job of the base. Anything else goes to the CI fix
   * as before, with the tests that fail on the base too named. Reading only reads, so it is done in
   * dry run too.
   */
  const checkBase: Handler<'check-base'> = async (job, spec) => {
    if (job.state !== 'CheckingBase') return { skipped: `the job is ${job.state}` };
    const notRed = async (why: string, alsoOnBase: string[] = []): Promise<Detail> => {
      await report(job, { type: 'BaseNotRed', checks: spec.checks, why, alsoOnBase });
      return { red: false, why, alsoOnBase };
    };
    const ci = deps.forge.ci;
    if (!ci) return notRed('the code host does not report CI runs');
    const pullRequest = await pullRequestOf(job);
    const branch = pullRequest.baseBranch;
    const { stack } = stackContext(job);
    const status = await deps.forge.status({ repo: pullRequest.repo, number: pullRequest.number, url: pullRequest.url });
    const failed = failedRequired(pullRequest.requiredChecks, status.checks);
    if (failed.length === 0) return notRed('no required check is red any more');
    const checks: redBase.RedCheck[] = [];
    for (const check of failed) {
      const log = await deps.forge.failedCheckLog(pullRequest.repo, check);
      checks.push({ check: check.name, tests: log === null ? null : stack.failedTests(log).map((test) => test.name) });
    }
    // The base commit the branch contains: brought in at its last rebase or merge (decision 4).
    const { path } = worktreeOf(job);
    await deps.worktrees.fetch(job.repo);
    if (!(await gitSucceeds(path, ['cat-file', '-e', `${status.headSha}^{commit}`]))) return notRed(`the pull request's head ${status.headSha.slice(0, 12)} is not in the clone`);
    const commit = (await git(path, ['merge-base', status.headSha, baseRef(job)])).trim();
    const look = await redBase.lookAtBase(ci, pullRequest.repo, branch, commit, (log) => stack.failedTests(log));
    if (look.kind === 'pending') throw new NotYet(look.why, new Date(deps.store.time().getTime() + redBase.LOOK_AGAIN_MS));
    if (look.kind === 'none') return notRed(look.why);
    const verdict = redBase.judge(branch, checks, look.failed);
    if (!verdict.red) return notRed(verdict.why, verdict.alsoOnBase);
    const first: RedBaseCheck[] = [];
    for (const check of verdict.blocking) {
      if ((await deps.store.redBaseWaiting({ repo: pullRequest.repo, branch, check, commit, tests: verdict.tests, job: job.name })).first) first.push(check);
    }
    await report(job, { type: 'BaseRed', checks: spec.checks, branch, commit, tests: verdict.tests, blocking: verdict.blocking });
    const told = first.length === 0 ? { told: 'already, for an earlier job' } : await tellBase(job, 'base-red', { branch, checks: first, tests: verdict.tests, jobs: [job.name] });
    return { red: true, branch, commit, tests: verdict.tests, blocking: verdict.blocking, ...told };
  };

  /**
   * While the job waits on the base: looked at each minute until each base CI job that held it back
   * has passed in a newer run of the base branch (decided 2026-11-22). The base's other CI jobs do not
   * matter. A person is told once for the base, by the first job whose look finds it passed, naming
   * every job that waited on it. The code host failing to answer is waited out like the base, so a
   * long wait does not use up the effect's attempts.
   */
  const watchBase: Handler<'watch-base'> = async (job, spec) => {
    if (job.state !== 'WaitingOnBase') return { skipped: `the job is ${job.state}` };
    const ci = deps.forge.ci;
    if (!ci) throw new Stuck('the code host does not report CI runs, so whether the base was fixed cannot be seen');
    const later = () => new Date(deps.store.time().getTime() + redBase.LOOK_AGAIN_MS);
    let fixed: redBase.Fixed;
    try {
      fixed = await redBase.baseFixed(ci, job.repo, spec.branch, spec.commit, spec.blocking);
    } catch (error) {
      if (!(error instanceof ForgeError) || error instanceof RateLimited) throw error;
      throw new NotYet(`the code host could not be read: ${error.message}`, later());
    }
    if (!fixed.fixed) throw new NotYet(fixed.why, later());
    const passed: RedBaseCheck[] = [];
    const tests = new Set<string>();
    const waiting = new Set<string>([job.name]);
    for (const check of fixed.passed) {
      const closed = await deps.store.redBasePassed({ repo: job.repo, branch: spec.branch, check, passedUrl: check.passedUrl });
      if (closed === null) continue;
      passed.push({ workflow: check.workflow, job: check.job, url: check.passedUrl });
      for (const test of closed.tests) tests.add(test);
      for (const name of closed.waiting) waiting.add(name);
    }
    await report(job, { type: 'BaseFixed' });
    const told = passed.length === 0 ? { told: 'already, by an earlier job' } : await tellBase(job, 'base-fixed', { branch: spec.branch, checks: passed, tests: [...tests], jobs: [...waiting] });
    return { fixed: fixed.passed, ...told };
  };

  /**
   * The base was fixed: it is merged into the branch and pushed, so the checks run again (decided
   * 2026-11-22). Never a rebase, since the pull request is open. A conflict is left under way and goes
   * to the conflict session, as at the start of a CI fix.
   */
  const takeInBase: Handler<'take-in-base'> = async (job) => {
    if (job.state !== 'AwaitingCi') return { skipped: `the job is ${job.state}` };
    const merged = await mergedForFix(job, 'after it was fixed');
    if (merged.conflicted !== undefined) return merged;
    if (merged.baseMerged === 'already') return { ...merged, pushed: false };
    return { ...merged, ...(await push(job, { kind: 'push' })) };
  };

  /**
   * Explain the park in plain words with steps a person can follow (decided 2026-11-21, DESIGN.md
   * section 14 item 4), before the person is told of it. A read-only role of the teampack's choosing
   * reads the job's worktree, its transcripts, and its history, and may search the web. It runs
   * whatever is left of the budget; its cost is booked to the job. It never fails the effect: what
   * went wrong is kept, and the person is told of the park with the raw reason and why.
   */
  const triage: Handler<'triage'> = async (job) => {
    if (job.state !== 'NeedsHuman') return { skipped: `the job is ${job.state}, no longer parked` };
    const roleName = teampackOf(job).phases.triage;
    const ledger = await deps.store.ledger(job.id);
    let cwd: string;
    let executor: Executor = deps.executor;
    const transcripts = join('.agent', 'transcripts');
    try {
      if (job.worktreePath !== null && existsSync(job.worktreePath)) {
        cwd = job.worktreePath;
        executor = executorFor(job);
      } else {
        // A job that parked before its worktree was made: the triage works in a folder of its own.
        cwd = join(jobDir(job), 'triage');
        mkdirSync(cwd, { recursive: true });
      }
      const harnessId = teampackOf(job).roles[roleName]!.harness;
      if (!deps.harnesses[harnessId]) return { failure: `the teampack gives the triage to role ${roleName}, whose harness ${harnessId} this runtime does not have` };
      const logs = join(jobDir(job), 'logs');
      rmSync(join(cwd, transcripts), { recursive: true, force: true });
      if (existsSync(logs)) cpSync(logs, join(cwd, transcripts), { recursive: true });
    } catch (error) {
      return { failure: `the triage could not be set up: ${error instanceof Error ? error.message : String(error)}` };
    }

    const values = await triageValues(job, ledger, transcripts);
    const outcome = await runTriage(
      {
        worktree: cwd,
        teampack: teampackOf(job),
        harnessFor: (name) => deps.harnesses[teampackOf(job).roles[name]!.harness]!,
        executor,
        envFor: envOf(job),
        secretPaths: deps.secretPaths,
        logsDir: join(jobDir(job), 'logs'),
        onSession: ({ label, roleName: role, sessionId, transcriptPath }) =>
          deps.store.sessionStarted({ jobId: job.id, label, role, harness: teampackOf(job).roles[role]!.harness, sessionId, transcriptPath }),
        onEnded: (run) => deps.store.sessionBooked(run.transcriptPath, run.result),
        onSessionId: (transcriptPath, sessionId) => {
          deps.store.sessionIdReported(transcriptPath, sessionId).catch((error: unknown) => deps.logger.error('could not record the id of a session', { jobId: job.id, error: String(error) }));
        },
        onProgress: (line) => deps.logger.info('session progress', { jobId: job.id, line }),
        roleName,
        values,
      },
      signalOf(job),
    );
    rmSync(join(cwd, transcripts), { recursive: true, force: true });
    if ('failure' in outcome) deps.logger.error('the park could not be explained; the person is told without it', { jobId: job.id, why: outcome.failure });
    return { ...summary(outcome.sessions), ...('triage' in outcome ? { triage: outcome.triage } : { failure: outcome.failure }) };
  };

  /** What the triage prompt is given: the job as the ledger, the sessions, and the code host show it. */
  const triageValues = async (job: Job, ledger: readonly LedgerEntry[], transcripts: string): Promise<TriageValues> => {
    const pullRequest = await deps.store.pullRequestOf(job.id);
    const jobPage = deps.dashboardUrl === undefined ? null : `${deps.dashboardUrl}/jobs/${job.id}`;
    const issue = job.issueNumber === null ? null : `https://github.com/${job.repo}/issues/${job.issueNumber}`;
    const work = publishedWork(ledger);
    let label: string | null = null;
    try {
      label = repoConfig(job).autoMergeLabel;
    } catch {
      // A job that parked before its repo config was kept: the list names the label in general.
    }
    let spec: string;
    try {
      spec = specBody(job);
    } catch (error) {
      spec = `(no spec could be read: ${error instanceof Error ? error.message : String(error)})`;
    }

    let checks = 'The job has no pull request yet.';
    if (pullRequest !== null && pullRequest.number > 0) {
      try {
        const status = await deps.forge.status({ repo: pullRequest.repo, number: pullRequest.number, url: pullRequest.url });
        const red = failedRequired(pullRequest.requiredChecks, status.checks);
        checks = `${pullRequest.url} is ${status.state.toLowerCase()}. Red required checks: ${red.length === 0 ? 'none' : red.map((check) => `${check.name} (${check.status})`).join(', ')}.`;
      } catch (error) {
        checks = `${pullRequest.url}; its checks could not be read: ${error instanceof Error ? error.message : String(error)}`;
      }
    } else if (pullRequest !== null) {
      checks = 'The job ran dry: its pull request was never opened on the code host.';
    }

    const links = [
      jobPage === null ? null : `- The job's page on the dashboard: ${jobPage}`,
      pullRequest === null || pullRequest.number === 0 ? null : `- The pull request: ${pullRequest.url}`,
      issue === null ? null : `- The issue the job came from: ${issue}`,
      work === null ? null : `- The job's unfinished work, published at this park: ${work.url}`,
    ].filter((line) => line !== null);

    return {
      job: job.name,
      branch: job.branch ?? 'none yet',
      spec,
      reason: job.reason ?? 'no reason was recorded',
      history: historyText(ledger),
      sessions: await sessionsText(job),
      transcripts_dir: transcripts,
      links: links.length === 0 ? 'None.' : links.join('\n'),
      pull_request: checks,
      person_actions: personActions({
        caps: teampackOf(job).policy.caps,
        budget: teampackOf(job).budget,
        jobPage,
        pullRequest: pullRequest === null || pullRequest.number === 0 ? null : pullRequest.url,
        issue,
        branch: job.branch,
        autoMergeLabel: label,
      }),
    };
  };

  /** Every session the job ran, with what it cost, and the final words of the last two. */
  const sessionsText = async (job: Job): Promise<string> => {
    const runs = (await deps.store.sessions(job.id)).filter((run) => !run.label.startsWith('triage'));
    if (runs.length === 0) return 'The job ran no session.';
    const lines = runs.map((run) => {
      const cost = run.costUsd === null ? 'no cost reported' : `$${run.costUsd.toFixed(2)}`;
      const tokens = run.tokens === null ? '' : `, ${run.tokens} tokens`;
      return `- ${run.startedAt} ${run.label} (${run.role} on ${run.harness}): ${cost}${tokens}, ${run.turns} turns${run.endedAt === null ? ', never ended' : ''}; transcript ${run.transcriptPath.split('/').at(-1)}`;
    });
    const last = runs.slice(-2).map((run) => {
      const said = deps.harnesses[run.harness]?.reconstruct(run.transcriptPath)?.resultText.trim() ?? '';
      return `### ${run.label}\n\n${said === '' ? '(no final words)' : said.slice(0, 4000)}`;
    });
    return `${lines.join('\n')}\n\nThe final words of the last sessions:\n\n${last.join('\n\n')}`;
  };

  /**
   * Leave the people's reviews a session is for in the worktree, read from the code host now (decided
   * 2026-11-01: every review of the kind not acted on yet, in one session). A session queued without
   * them, as when it is started again after it was cut off, works from the reviews left there before.
   */
  const leavePersonReview = async (job: Job, detail: Record<string, string> | undefined): Promise<void> => {
    if (detail?.reviewIds === undefined) return;
    const ids = detail.reviewIds.split(',').map(Number);
    const pullRequest = await pullRequestOf(job);
    const onHost = await deps.forge.reviews({ repo: pullRequest.repo, number: pullRequest.number, url: pullRequest.url });
    const { path } = worktreeOf(job);
    const left: PersonReviewFile = {
      head: (await git(path, ['rev-parse', 'HEAD'])).trim(),
      reviews: ids.map((id) => {
        const review = onHost.find((one) => one.id === id);
        if (review === undefined) throw new Stuck(`review ${id} is no longer on ${pullRequest.url}`);
        const comments = review.comments.map(({ id: commentId, thread, path: file, line, body }) => ({ id: commentId, thread, path: file, line, body }));
        return { review_id: review.id, reviewer: review.author, text: review.body, comments };
      }),
    };
    writeFileSync(join(path, PERSON_REVIEW_FILE), `${JSON.stringify(left, null, 2)}\n`);
  };

  const personReviewOf = (job: Job): PersonReviewFile => {
    const file = join(worktreeOf(job).path, PERSON_REVIEW_FILE);
    try {
      return JSON.parse(readFileSync(file, 'utf8')) as PersonReviewFile;
    } catch {
      throw new Stuck(`no person's review kept at ${file} to work from`);
    }
  };

  /**
   * The engineer's final word, read by `parse`. A word that cannot be read is asked for once more in
   * the same session, then the job parks, as with the answers to findings (decided 2026-10-12).
   */
  const finalWord = async <T>(job: Job, setup: SessionSetup, roleName: string, first: SessionRun, parse: (text: string) => T): Promise<{ runs: SessionRun[]; word?: T }> => {
    const runs = [first];
    try {
      return { runs, word: parse(first.result.resultText) };
    } catch (error) {
      if (!(error instanceof PersonReviewError)) throw error;
      const again =
        `Your last answer could not be read: ${error.message}. ` +
        'Answer again with exactly one JSON object in the shape you were given, and nothing else.';
      const retry = await runSession(setup, { label: `${first.label}-retry`, roleName, prompt: again, resumeSessionId: first.result.sessionId }, signalOf(job));
      runs.push(retry);
      if (retry.result.isError) {
        await reportFailure(job, retry);
        return { runs };
      }
      try {
        return { runs, word: parse(retry.result.resultText) };
      } catch (second) {
        if (!(second instanceof PersonReviewError)) throw second;
        await report(job, { type: 'Fault', reason: `the final answer of the engineer could not be read, twice: ${second.message}` });
        return { runs };
      }
    }
  };

  /**
   * A change request was worked on. Changes go to the build gate and are pushed, and the note waits
   * for that push. A request the engineer says needs a person parks the job with its reason.
   */
  const reviewAddressed = async (job: Job, setup: SessionSetup, roleName: string, run: SessionRun): Promise<Detail> => {
    const review = personReviewOf(job);
    const { runs, word } = await finalWord(job, setup, roleName, run, parseReviewOutcome);
    if (word === undefined) return summary(runs);
    if (word.outcome === 'needs_person') {
      await report(job, { type: 'PersonNeeded', about: 'change-request', reason: `the change request of ${namesOf(review)} needs a person: ${word.reason}` });
      return { ...summary(runs), needsPerson: word.reason };
    }
    writeFileSync(join(worktreeOf(job).path, REVIEW_NOTE_FILE), `${JSON.stringify({ reviewers: peopleOf(review), note: word.note })}\n`);
    await report(job, { type: 'ReviewAddressed' });
    return { ...summary(runs), note: word.note };
  };

  /**
   * A question was answered. Nothing may have changed in the code. Each line comment's answer goes
   * in its thread; the summary, and an answer whose thread refused it, go in one comment. In dry
   * run nothing is posted.
   */
  const questionAnswered = async (job: Job, setup: SessionSetup, roleName: string, run: SessionRun): Promise<Detail> => {
    const review = personReviewOf(job);
    const asked = commentsOf(review);
    const { runs, word } = await finalWord(job, setup, roleName, run, (text) => parseQuestionAnswers(text, asked.map((one) => one.id)));
    if (word === undefined) return summary(runs);
    const { path } = worktreeOf(job);
    const head = (await git(path, ['rev-parse', 'HEAD'])).trim();
    const uncommitted = (await git(path, ['status', '--porcelain'])).trim();
    if (head !== review.head || uncommitted !== '') {
      await report(job, { type: 'Fault', reason: `the engineer changed the code while answering the question of ${namesOf(review)}, which it must not do` });
      return { ...summary(runs), changedCode: true };
    }
    const pullRequest = await pullRequestOf(job);
    const ref = { repo: pullRequest.repo, number: pullRequest.number, url: pullRequest.url };
    if (deps.dryRun) {
      deps.logger.info('dry run: the answers are not posted', { jobId: job.id, pullRequest: pullRequest.url });
      await report(job, { type: 'QuestionAnswered' });
      return { ...summary(runs), dryRun: true, wouldReply: word.replies.length };
    }
    const unposted: { path: string; line: number; answer: string }[] = [];
    for (const reply of word.replies) {
      const comment = asked.find((one) => one.id === reply.commentId)!;
      try {
        await pastLimit(job, () => deps.forge.replyToReviewComment(ref, comment.thread, reply.answer));
      } catch (error) {
        if (!(error instanceof ForgeError)) throw error;
        deps.logger.error('an answer could not be posted in its thread', { jobId: job.id, commentId: comment.id, error: error.message });
        unposted.push({ path: comment.path, line: comment.line, answer: reply.answer });
      }
    }
    if (word.summary.trim() !== '' || unposted.length > 0) {
      try {
        await pastLimit(job, () => deps.forge.comment(ref, questionAnswerText({ reviewers: peopleOf(review), summary: word.summary, unposted })));
      } catch (error) {
        // Asking again would run the session again and post the threads' answers twice.
        if (!(error instanceof ForgeError)) throw error;
        await report(job, { type: 'Fault', reason: `the answer to the question of ${namesOf(review)} could not be posted: ${error.message}` });
        return { ...summary(runs), commentFailed: error.message };
      }
    }
    await report(job, { type: 'QuestionAnswered' });
    return { ...summary(runs), replied: word.replies.length - unposted.length, ...(unposted.length > 0 ? { inComment: unposted.length } : {}) };
  };

  /**
   * The pull request is green: the reviewer account approves it, on the strength of the local review
   * (decided 2026-11-01). Commits made since the last review round saw the branch, such as a CI fix,
   * a resolved conflict, or commits a person pushed to the branch, are reviewed first, those commits
   * only. The approval names the commit that was reviewed. In dry run nothing is posted.
   */
  const approve: Handler<'approve'> = async (job) => {
    const { path, branch } = worktreeOf(job);
    const pullRequest = await pullRequestOf(job);
    const ref = { repo: pullRequest.repo, number: pullRequest.number, url: pullRequest.url };
    let head = (await git(path, ['rev-parse', 'HEAD'])).trim();
    const status = await deps.forge.status(ref);
    // Someone else pushed to the branch: their commits are taken in, and reviewed before approval.
    let integrated: string | undefined;
    if (status.headSha !== head) {
      await deps.worktrees.fetch(job.repo);
      try {
        await git(path, ['merge', '--ff-only', '--quiet', `refs/remotes/origin/${branch}`]);
      } catch (error) {
        if (!(error instanceof GitError)) throw error;
        throw new Stuck(`${pullRequest.url} is at ${status.headSha.slice(0, 7)}, which does not build on the worktree's ${head.slice(0, 7)}: the branch was rewritten, as by a force push`);
      }
      integrated = head;
      head = (await git(path, ['rev-parse', 'HEAD'])).trim();
    }
    if (job.reviewedHead !== head) {
      await report(job, { type: 'ReviewNeeded' });
      return { reviewNeeded: true, head, reviewedHead: job.reviewedHead, ...(integrated === undefined ? {} : { integratedFrom: integrated }) };
    }
    // Reviewed, and the code host has moved on since it was asked: the next round catches up.
    if (status.headSha !== head) throw new Stuck(`${pullRequest.url} moved to ${status.headSha.slice(0, 7)} while the worktree was brought to ${head.slice(0, 7)}`);

    const body = approvalText({ job: job.name, rounds: (await deps.store.reviewRound(job.id)) - 1, reviewers: teampackOf(job).reviewers, findings: await deps.store.findings(job.id), head });
    if (deps.dryRun) {
      deps.logger.info('dry run: the pull request is not approved', { jobId: job.id, pullRequest: pullRequest.url });
      await report(job, { type: 'ApprovedAndGreen' });
      return { dryRun: true, wouldApprove: pullRequest.url, head };
    }
    await deps.reviewerForge.approvePullRequest(ref, head, body);
    await report(job, { type: 'ApprovedAndGreen' });
    return { approved: pullRequest.url, head };
  };

  /**
   * The last look before the merge is handed over (decided 2026-11-01). A pull request whose label
   * was taken off goes back to a person; one that changes a file under `human_merge_paths` gets a
   * comment saying a person merges it, and goes to a person too. In dry run no comment is written.
   */
  const checkMergePreconditions: Handler<'check-merge-preconditions'> = async (job) => {
    if (job.state !== 'ReadyToMerge') return { skipped: `the job is ${job.state}` };
    const pullRequest = await pullRequestOf(job);
    const ref = { repo: pullRequest.repo, number: pullRequest.number, url: pullRequest.url };
    const config = repoConfig(job);
    // Removing the label is the veto. The poller would say so too, a round later.
    if (!(await deps.forge.status(ref)).labels.includes(config.autoMergeLabel)) {
      await report(job, { type: 'AutoMergeLabelRemoved' });
      return { labelRemoved: config.autoMergeLabel };
    }
    // A person's review the poller has not seen yet is acted on before the hand-over, not turned
    // away after it (decided 2026-11-01). Never in dry run, where reviews are not read.
    if (!deps.dryRun) {
      const waiting = nextReview(await deps.forge.reviews(ref), deps.pipelineLogins, { changeRequest: pullRequest.handledChangeRequest, question: pullRequest.handledQuestion });
      if (waiting !== null) {
        await deps.store.reviewReported(job.id, waiting);
        return { reviewFirst: waiting.type, reviewIds: waiting.reviewIds };
      }
    }
    const gated = underPaths(await deps.forge.changedFiles(ref), config.humanMergePaths);
    if (gated.length === 0) {
      await report(job, { type: 'MergePreconditionsMet' });
      return { met: true };
    }
    const body = humanMergeText({ job: job.name, files: gated, label: config.autoMergeLabel });
    if (deps.dryRun) deps.logger.info('dry run: no comment is written on the pull request', { jobId: job.id, pullRequest: pullRequest.url });
    else await deps.forge.comment(ref, body);
    await report(job, { type: 'HumanMergeRequired', reason: `it changes files that a person must merge: ${gated.join(', ')}` });
    return { humanMerge: gated, ...(deps.dryRun ? { dryRun: true } : {}) };
  };

  /**
   * Hand the merge to the code host (decided 2026-11-01): into the base branch's merge queue when its
   * rules ask for one, otherwise by its auto-merge with the method the repository prefers. Both are
   * read now, not when the pull request opened, so a queue turned on or off meanwhile is followed.
   * The job then waits in `Merging` for the poller to see the merge. In dry run nothing is handed over.
   */
  const handOverMerge: Handler<'enable-auto-merge'> = async (job) => {
    // A person's change request came first and took the merge back.
    if (job.state !== 'Merging') return { skipped: `the job is ${job.state}` };
    const pullRequest = await pullRequestOf(job);
    const ref = { repo: pullRequest.repo, number: pullRequest.number, url: pullRequest.url };
    const way = await deps.forge.mergeWay(job.repo, repoConfig(job).baseBranch);
    if (deps.dryRun) {
      deps.logger.info('dry run: the merge is not handed over', { jobId: job.id, pullRequest: pullRequest.url, way });
      return { dryRun: true, way };
    }
    try {
      if (way.kind === 'queue') await deps.forge.enqueue(ref);
      else await deps.forge.enableAutoMerge(ref, way.method);
      return { handedOver: pullRequest.url, way };
    } catch (error) {
      // A rate limit is waited out by the effect as a whole: nothing here has been spent.
      if (!(error instanceof ForgeError) || error instanceof RateLimited) throw error;
      // The refusal may come from a pull request that has just merged, been closed, or come to
      // conflict with its base, as the earlier pipeline found: each of those is the job's next step.
      const status = await deps.forge.status(ref);
      const event: JobEvent | undefined =
        status.state === 'MERGED' ? { type: 'PullRequestMerged' }
        : status.state === 'CLOSED' ? { type: 'PullRequestClosed' }
        : status.mergeable === 'CONFLICTING' ? { type: 'ConflictDetected' }
        : undefined;
      if (event === undefined) {
        // Not yet worked out by the code host, so a conflict cannot be ruled out.
        if (status.mergeable === 'UNKNOWN') throw new ForgeError(`${error.message} (the code host had not yet worked out whether the pull request conflicts with its base)`);
        throw error;
      }
      await report(job, event);
      return { refused: error.message, way, then: event.type };
    }
  };

  /**
   * Clean up after a job that has ended (DESIGN.md section 8, decided 2026-10-17): close the pull
   * request of a cancelled job, remove the worktree, delete the local branch of a merged job, and
   * move the job's folder to `jobs/archive/`. The folder moves last, so a folder still in `jobs/`
   * says the cleanup is not finished, and the next start of the runtime tries it again. A failure
   * is logged and never changes how the job ended, so this handler does not throw.
   */
  const cleanup: Handler<'cleanup-worktree'> = async (job) => {
    const done: Detail = {};
    try {
      const pullRequest = await deps.store.pullRequestOf(job.id);
      // A pull request the job took over is its author's, and stays open (assumption 123 (j)).
      if (job.state === 'Cancelled' && pullRequest?.state === 'open' && !job.takenOver) {
        Object.assign(done, await closeCancelled(job, pullRequest));
        // Left open, it is tried again at the next start, with the job's folder still in place.
        if ('closeFailed' in done) return done;
      }

      // A cancelled job's branch is kept, so its work can still be taken up; its name is its own.
      Object.assign(done, await deps.worktrees.remove(job, { deleteBranch: job.state === 'Merged' }));

      const from = jobDir(job);
      if (existsSync(from)) {
        const to = join(deps.runtimeRoot, 'jobs', 'archive', job.name);
        if (existsSync(to)) throw new Error(`cannot archive ${from}: ${to} exists already`);
        // The paths first: should the runtime stop between the two, the folder is still in `jobs/`
        // and both are done again, and pointing paths at the archive twice changes nothing.
        await deps.store.jobFolderMoved(job.id, from, to);
        mkdirSync(join(deps.runtimeRoot, 'jobs', 'archive'), { recursive: true });
        renameSync(from, to);
        done.archived = to;
      }
      return done;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      deps.logger.error('the cleanup of an ended job failed; it is tried again at the next start', { jobId: job.id, error: message });
      return { ...done, failed: message };
    }
  };

  /** Close the open pull request of a cancelled job, best effort. Nothing is closed in dry run. */
  const closeCancelled = async (job: Job, pullRequest: JobPullRequest): Promise<Detail> => {
    const ref = { repo: pullRequest.repo, number: pullRequest.number, url: pullRequest.url };
    if (deps.dryRun) {
      deps.logger.info('dry run: the pull request of the cancelled job is not closed', { jobId: job.id, pullRequest: pullRequest.url });
      return { wouldClose: pullRequest.url };
    }
    try {
      // Nobody watched it since the job ended, so a person may have merged or closed it meanwhile.
      const status = await deps.forge.status(ref);
      if (status.state !== 'OPEN') {
        await deps.store.pullRequestSeen(job.id, status.state === 'MERGED' ? 'merged' : 'closed');
        return { pullRequestWas: status.state };
      }
      await deps.forge.closePullRequest(ref, `Closed by AgentsAtWork: job ${job.name} was ${job.reason ?? 'cancelled'}. The branch is kept, so this pull request can be reopened.`);
      await deps.store.pullRequestSeen(job.id, 'closed');
      return { closed: pullRequest.url };
    } catch (error) {
      if (!(error instanceof ForgeError) || error instanceof RateLimited) throw error;
      deps.logger.error('the pull request of a cancelled job could not be closed', { jobId: job.id, pullRequest: pullRequest.url, error: error.message });
      return { closeFailed: error.message };
    }
  };

  /** What every session of this job shares. Checks first that each role it may run has its harness here. */
  const sessionSetup = (job: Job, roleNames: readonly string[]): SessionSetup => {
    for (const roleName of roleNames) {
      const harnessId = teampackOf(job).roles[roleName]!.harness;
      if (!deps.harnesses[harnessId]) {
        throw new Stuck(`${teampackOf(job).file} gives role ${roleName} the harness ${harnessId}, and this runtime has no such harness adapter. It has: ${Object.keys(deps.harnesses).join(', ')}`);
      }
    }
    return {
      worktree: worktreeOf(job).path,
      teampack: teampackOf(job),
      harnessFor: (roleName) => deps.harnesses[teampackOf(job).roles[roleName]!.harness]!,
      executor: executorFor(job),
      envFor: envOf(job),
      secretPaths: deps.secretPaths,
      logsDir: join(jobDir(job), 'logs'),
      attachmentsDir: join(jobDir(job), 'attachments'),
      // Every run is on record before its tool starts, and booked the moment it ends.
      onSession: ({ label, roleName, sessionId, transcriptPath }) =>
        deps.store.sessionStarted({ jobId: job.id, label, role: roleName, harness: teampackOf(job).roles[roleName]!.harness, sessionId, transcriptPath }),
      onEnded: (run) => deps.store.sessionBooked(run.transcriptPath, run.result),
      // Kept so the next start can end the process should this runtime die under it.
      onProcess: (transcriptPath, process) => {
        deps.store.sessionProcess(transcriptPath, process).catch((error: unknown) => deps.logger.error('could not record the process of a session', { jobId: job.id, error: String(error) }));
      },
      // A tool that assigns its own session id names it in its first event; it is kept at once.
      onSessionId: (transcriptPath, sessionId) => {
        deps.store.sessionIdReported(transcriptPath, sessionId).catch((error: unknown) => deps.logger.error('could not record the id of a session', { jobId: job.id, error: String(error) }));
      },
      onProgress: (line) => deps.logger.info('session progress', { jobId: job.id, line }),
      ...(existsSync(sinceParkFile(job)) ? { preamble: readFileSync(sinceParkFile(job), 'utf8') } : {}),
    };
  };

  /**
   * What the job has used of its budget since it was created or last resumed, and the first level
   * that is used up (safety invariant 8). Spend is read from the transcripts on disk first, so a
   * run the runtime did not see end, because it crashed, is still counted.
   */
  const budget = async (job: Job): Promise<{ cap: BudgetCap | null; spent: BudgetSpent }> => {
    for (const run of await deps.store.sessions(job.id)) {
      const result = deps.harnesses[run.harness]?.reconstruct(run.transcriptPath);
      if (result) await deps.store.sessionBooked(run.transcriptPath, result);
    }
    const since = await deps.store.budgetStart(job.id);
    const spend = spendSince(await deps.store.sessions(job.id), since);
    // Measured by the store's clock, the one `since` was written by. The time spent waiting on a red
    // base is taken off, since a waiting job spends nothing (decided 2026-11-22).
    const now = deps.store.time();
    const hours = (now.getTime() - Date.parse(since) - redBase.waitedOnBase(await deps.store.ledger(job.id), since, now)) / 3_600_000;
    return { cap: reachedCap(spend, hours, teampackOf(job).budget), spent: { ...spend, hours: Math.round(hours * 100) / 100 } };
  };

  /** Park a job that is past a level of its budget, with what it used and what it had. */
  const outOfBudget = async (job: Job, cap: BudgetCap, spent: BudgetSpent): Promise<Detail> => {
    const event: EventOf<'BudgetExceeded'> = { type: 'BudgetExceeded', cap, spent, budget: teampackOf(job).budget };
    await report(job, event);
    return { skipped: budgetReason(event), spent, budget: event.budget };
  };

  const summary = (runs: readonly SessionRun[]) => ({
    sessions: runs.map(({ label, transcriptPath, result }) => ({
      label,
      transcriptPath,
      sessionId: result.sessionId,
      turns: result.turns,
      ...(result.costUsd === undefined ? {} : { costUsd: result.costUsd }),
      ...(result.errorKind === undefined ? {} : { errorKind: result.errorKind }),
    })),
  });

  /** A session that did not finish its work parks the job: for a rate limit until it lifts, otherwise with the reason. */
  const reportFailure = async (job: Job, run: SessionRun): Promise<void> => {
    if (run.result.errorKind === 'rate-limit' && run.result.rateLimitResetAt !== undefined) {
      await report(job, { type: 'RateLimited', resetAt: run.result.rateLimitResetAt });
      return;
    }
    // A session that ran into its turn cap was cut off in the middle of its work, as by a crash:
    // it goes to session recovery, which is capped. A reviewer has no work to carry on with.
    if (run.result.errorKind === 'max-turns' && !run.label.startsWith('review')) {
      await report(job, { type: 'SessionInterrupted' });
      return;
    }
    const said = run.result.resultText.trim().split('\n')[0] ?? '';
    await report(job, { type: 'Fault', reason: `the ${run.label} session failed (${run.result.errorKind ?? 'other'})${said ? `: ${said}` : ''}` });
  };

  /** One session with one prompt, for a phase whose whole work is that session. */
  const single = async (job: Job, phase: Phase, prompt: (setup: SessionSetup) => string, done: JobEvent): Promise<Detail> => {
    const roleName = teampackOf(job).phases[phase];
    const setup = sessionSetup(job, [roleName]);
    const run = await runSession(setup, { label: phase, roleName, prompt: prompt(setup) }, signalOf(job));
    if (!run.result.isError) return completed(job, phase, setup, roleName, run, done);
    await reportFailure(job, run);
    return summary([run]);
  };

  /** The job's pull request on the code host. A job without one cannot do work that needs it. */
  const pullRequestOf = async (job: Job): Promise<JobPullRequest> => {
    const pullRequest = await deps.store.pullRequestOf(job.id);
    if (!pullRequest) throw new Stuck('the job has no pull request on the code host (a dry-run pull request exists nowhere)');
    return pullRequest;
  };

  /**
   * Fetch what the red required checks printed and leave it in the worktree for the fix session,
   * each check's log cut down by the stack adapter. A check with no readable log is named with its
   * link. The file is kept, so a session that is cut off can be recovered from it. Its second line
   * names the failed tests that fail on the base branch too (decided 2026-11-22), for the prompt.
   */
  const collectCiFailure = async (job: Job, alsoOnBase: readonly string[]): Promise<void> => {
    const { path } = worktreeOf(job);
    const { stack } = stackContext(job);
    const pullRequest = await pullRequestOf(job);
    const status = await deps.forge.status({ repo: pullRequest.repo, number: pullRequest.number, url: pullRequest.url });
    const failed = failedRequired(pullRequest.requiredChecks, status.checks);
    if (failed.length === 0) throw new Stuck(`no required check of ${pullRequest.url} is red any more, so there is nothing to fix`);

    const sections: string[] = [];
    for (const check of failed) {
      const log = await deps.forge.failedCheckLog(pullRequest.repo, check);
      const body = log === null ? `This check has no log the pipeline can read.${check.link ? ` See ${check.link}` : ''}` : stack.trimLog(log);
      // Cancelled is not failed: a person or the code host stopped it (decided 2026-11-21, as
      // the earlier pipeline does). The engineer is told so, and what each reading of it means.
      const cancelled =
        check.status === 'CANCELLED'
          ? 'This check was cancelled, not failed: a person or the code host stopped it before it ended. ' +
            'If the log shows it ran past its time limit, a test may hang, and that is the fix. ' +
            'If nothing in the log points at the code, there is nothing to fix here: change nothing for this check.\n\n'
          : '';
      sections.push(`=== ${check.name} (${check.status}) ===\n\n${cancelled}${body}`);
    }
    writeFileSync(join(path, CI_FAILURE_FILE), `failed: ${failed.map((check) => check.name).join(', ')}\n${ALSO_ON_BASE}${JSON.stringify(alsoOnBase)}\n\n${sections.join('\n\n')}\n`);
  };

  /** The open findings that go back to the engineer: those at the teampack's `fix_severity` or more severe. */
  const sentBack = (job: Job, findings: readonly JobFinding[]): JobFinding[] =>
    findings.filter((finding) => finding.status === 'open' && !finding.advisory && isFixable(finding, teampackOf(job).fixSeverity));

  /**
   * A fix session has ended: read the engineer's answers to the findings it was sent, keep them,
   * and report what they mean (decided 2026-10-12). Answers that cannot be read are asked for once
   * more in the same session, then the job parks. A finding the engineer declines a second time,
   * after the reviewer kept it open, parks the job too: the two disagree, and a person decides.
   */
  const fixAnswered = async (job: Job, setup: SessionSetup, roleName: string, first: SessionRun): Promise<{ runs: SessionRun[]; detail: Detail }> => {
    const sent = sentBack(job, await deps.store.findings(job.id));
    const sentIds = sent.map((finding) => finding.id);
    const runs = [first];
    let answers: Answer[];
    try {
      answers = parseAnswers(first.result.resultText, sentIds);
    } catch (error) {
      if (!(error instanceof AnswersError)) throw error;
      const again =
        `Your last answer could not be read as the answers: ${error.message}. ` +
        'Answer again with exactly one JSON object in the shape you were given, and nothing else.';
      const retry = await runSession(setup, { label: 'fix_findings-retry', roleName, prompt: again, resumeSessionId: first.result.sessionId }, signalOf(job));
      runs.push(retry);
      if (retry.result.isError) {
        await reportFailure(job, retry);
        return { runs, detail: {} };
      }
      try {
        answers = parseAnswers(retry.result.resultText, sentIds);
      } catch (second) {
        if (!(second instanceof AnswersError)) throw second;
        await report(job, { type: 'Fault', reason: `the answers of the engineer could not be read, twice: ${second.message}` });
        return { runs, detail: {} };
      }
    }

    const declinedAgain = answers.flatMap((answer) => {
      const finding = sent.find((one) => one.id === answer.id)!;
      return answer.answer === 'declined' && finding.declines >= 1 ? [{ finding, reason: answer.reason }] : [];
    });
    const event: JobEvent =
      declinedAgain.length === 0
        ? { type: 'FixCompleted' }
        : {
            type: 'PersonNeeded',
            about: 'disagreement',
            reason: declinedAgain
              .map(
                ({ finding, reason }) =>
                  `the engineer declined finding ${finding.id} a second time, after the reviewer kept it open: ${finding.title}. ` +
                  `The engineer: ${reason}${finding.reply === null ? '' : ` The reviewer: ${finding.reply}`}`,
              )
              .join('; '),
          };
    await deps.store.fixAnswered(job.id, answers, event);
    return { runs, detail: { answers, ...(declinedAgain.length === 0 ? {} : { declinedAgain: declinedAgain.map(({ finding }) => finding.id) }) } };
  };

  /** The base branch as the clone last fetched it, by its full name. */
  const baseRef = (job: Job): string => `refs/remotes/origin/${repoConfig(job).baseBranch}`;
  const asOperator = (job: Job): AsOperator => ({ worktree: worktreeOf(job).path, executor: deps.executor, env: deps.sessionEnv });

  /**
   * The base branch is merged into the job's branch, or only the commit is missing, which the
   * pipeline then makes itself, as the operator. Either way the conflict is resolved.
   */
  const mergeConcluded = async (job: Job, progress: Extract<MergeProgress, { at: 'staged' | 'merged' }>): Promise<Detail> => {
    if (progress.at === 'staged') await commitMerge(asOperator(job));
    await report(job, { type: 'ConflictResolved' });
    return { merged: repoConfig(job).baseBranch };
  };

  /**
   * The pull request no longer merges into its base branch (DESIGN.md section 5). The base branch
   * is fetched and merged into the job's branch, never the other way and, once the pull request is
   * open, never a rebase (before it, the update is a rebase: `resolveRebaseConflict`). A merge
   * git can do alone is committed by the pipeline and costs no session. One it cannot do is left
   * under way in the worktree, and the engineer resolves it. Restartable from what is on disk: a
   * merge that is already under way is carried on with, not started again.
   */
  const resolveConflict = async (job: Job): Promise<Detail> => {
    if (!job.published) return resolveRebaseConflict(job);
    const { path, branch } = worktreeOf(job);
    const base = repoConfig(job).baseBranch;
    let progress = await mergeProgress(path, baseRef(job));
    if (progress.at === 'not-started' || progress.at === 'merged') {
      await deps.worktrees.fetch(job.repo);
      if ((await mergeProgress(path, baseRef(job))).at === 'merged') {
        throw new Stuck(`the code host says the pull request conflicts with ${base}, and ${base} as fetched just now is already merged into ${branch}`);
      }
      progress = await mergeBase(asOperator(job), baseRef(job), `Merge ${base} into ${branch}`);
    }
    if (progress.at === 'conflicted') {
      const { prompt, done } = await taskOf(job, 'resolve_conflict');
      return { conflicted: progress.files, ...(await single(job, 'resolve_conflict', () => prompt, done)) };
    }
    return { conflicted: [], ...(await mergeConcluded(job, progress)) };
  };

  /**
   * The rebase right before the first push stopped on a conflict (decided 2026-11-22). The base is
   * fetched and the rebase started again, and the engineer settles every stop in one session, going
   * on with the rebase until it is finished. Restartable from what is on disk: a rebase that is
   * already under way is carried on with, and one that is finished is taken as settled.
   */
  const resolveRebaseConflict = async (job: Job): Promise<Detail> => {
    const { path } = worktreeOf(job);
    const base = repoConfig(job).baseBranch;
    let progress = await rebaseProgress(path);
    if (progress.at === 'none') {
      await deps.worktrees.fetch(job.repo);
      if (!(await gitSucceeds(path, ['merge-base', '--is-ancestor', baseRef(job), 'HEAD']))) {
        // The commit itself, not the name: another job's fetch can move the name while this rebase runs.
        const onto = (await git(path, ['rev-parse', `${baseRef(job)}^{commit}`])).trim();
        writeFileSync(join(path, REBASE_ONTO_FILE), `${onto}\n`);
        let started: Awaited<ReturnType<typeof rebaseOnto>>;
        try {
          started = await rebaseOnto(asOperator(job), onto);
        } catch (error) {
          if (!(error instanceof MergeError)) throw error;
          if (await rebaseUnderway(path)) await abortRebase(path);
          throw new Stuck(`the branch could not be rebased on ${base}: ${error.message}`);
        }
        progress = started.at === 'rebased' ? { at: 'none' } : started;
      }
    }
    if (progress.at === 'conflicted') {
      const { prompt, done } = await taskOf(job, 'resolve_conflict');
      return { conflicted: progress.files, ...(await single(job, 'resolve_conflict', () => prompt, done)) };
    }
    return { conflicted: [], ...(await rebaseSettled(job, 'the pipeline')) };
  };

  /**
   * Whether the rebase on the base is finished, after the session that settled it or when nothing was
   * left to settle. A stop with nothing left to resolve is carried on with by the pipeline, as the
   * operator. A rebase that still holds a conflict, or was abandoned, parks the job.
   */
  const rebaseSettled = async (job: Job, who: string): Promise<Detail> => {
    const { path } = worktreeOf(job);
    const base = repoConfig(job).baseBranch;
    let progress = await rebaseProgress(path);
    if (progress.at === 'staged') {
      try {
        const next = await continueRebase(asOperator(job));
        progress = next.at === 'rebased' ? { at: 'none' } : next;
      } catch (error) {
        if (!(error instanceof MergeError)) throw error;
        await report(job, { type: 'Fault', reason: `the rebase on ${base} could not go on after ${who} settled it: ${error.message}` });
        return {};
      }
    }
    if (progress.at === 'conflicted') {
      await report(job, { type: 'Fault', reason: `${who} ended without finishing the rebase on ${base}: ${progress.files.length} file(s) still hold a conflict, starting with: ${progress.files.slice(0, 3).join('; ')}` });
      return {};
    }
    const ontoFile = join(path, REBASE_ONTO_FILE);
    const onto = existsSync(ontoFile) ? readFileSync(ontoFile, 'utf8').trim() : null;
    if (!(await gitSucceeds(path, ['merge-base', '--is-ancestor', baseRef(job), 'HEAD']))) {
      if (onto === null) {
        await report(job, { type: 'Fault', reason: `${who} ended with ${base} not under the branch, and the commit the rebase was made onto was not recorded, so whether it finished cannot be told` });
        return {};
      }
      if (!(await gitSucceeds(path, ['merge-base', '--is-ancestor', onto, 'HEAD']))) {
        await report(job, { type: 'Fault', reason: `${who} ended with the rebase on ${base} abandoned: ${base} is not under the branch` });
        return {};
      }
      // Finished, on a base that moved while it ran (seen 2026-12-06, decided the same day): settled
      // all the same. The build and the review follow, and the push step rebases again on the base as
      // it is then, where a new conflict counts toward the cap like any other.
      rmSync(ontoFile, { force: true });
      await report(job, { type: 'ConflictResolved' });
      return { rebased: base, onto, baseMovedMeanwhile: true };
    }
    rmSync(ontoFile, { force: true });
    await report(job, { type: 'ConflictResolved' });
    return { rebased: base };
  };

  /**
   * The start of every CI fix (decided 2026-11-22): the base is fetched and merged into the branch,
   * so the session works on the code as it would be merged and can see a failure the base caused,
   * on every code host. A clean merge is committed as the operator and carries the review over; a
   * conflict is left under way and goes to the conflict session first. Nothing is merged when the
   * base has not moved. The same merge brings a fixed base in after the job waited on it.
   */
  const mergedForFix = async (job: Job, when = 'before the CI fix'): Promise<Detail> => {
    const { path, branch } = worktreeOf(job);
    const base = repoConfig(job).baseBranch;
    let progress = await mergeProgress(path, baseRef(job));
    if (progress.at === 'not-started' || progress.at === 'merged') {
      await deps.worktrees.fetch(job.repo);
      progress = await mergeProgress(path, baseRef(job));
    }
    if (progress.at === 'merged') return { baseMerged: 'already' };
    const from = (await git(path, ['rev-parse', 'HEAD'])).trim();
    if (progress.at === 'not-started') {
      try {
        progress = await mergeBase(asOperator(job), baseRef(job), `Merge ${base} into ${branch}`);
      } catch (error) {
        if (!(error instanceof MergeError)) throw error;
        if (await mergeUnderway(path)) await abortMerge(path);
        throw new Stuck(`${base} could not be merged into the branch ${when}: ${error.message}`);
      }
    }
    if (progress.at === 'conflicted') {
      await report(job, { type: 'ConflictDetected' });
      return { conflicted: progress.files, baseMerged: 'conflicted' };
    }
    if (progress.at === 'staged') await commitMerge(asOperator(job));
    const head = (await git(path, ['rev-parse', 'HEAD'])).trim();
    await deps.store.baseTakenIn(job.id, from, head);
    return { baseMerged: head };
  };

  /** How the engineer runs the tests in its session, in the teampack's words, as the repository chose (decided 2026-11-22). */
  const testRunsOf = (job: Job): string => (repoConfig(job).commands.wholeSuiteInSession ? teampackOf(job).testRuns.wholeSuite : teampackOf(job).testRuns.scoped);

  /** The prompt of a phase whose whole work is one session, and the event that says it is done. */
  const taskOf = async (job: Job, phase: SessionPhase): Promise<{ prompt: string; done: JobEvent }> => {
    const { path, branch } = worktreeOf(job);
    const test_runs = testRunsOf(job);
    switch (phase) {
      case 'resolve_conflict': {
        const base = repoConfig(job).baseBranch;
        if (!job.published) {
          // Before the first push the update is a rebase (decided 2026-11-22), told in its own prompt.
          const rebase = await rebaseProgress(path);
          if (rebase.at !== 'conflicted') throw new Stuck(`no rebase on ${base} with a conflict is under way in ${path}, so there is nothing to settle`);
          const values = { job: job.name, branch, base_branch: base, conflicted_files: rebase.files.map((file) => `- \`${file}\``).join('\n'), spec: specBody(job), test_runs };
          return { prompt: renderPrompt('resolve_rebase_conflict', teampackOf(job).prompts.resolve_rebase_conflict, values), done: { type: 'ConflictResolved' } };
        }
        const progress = await mergeProgress(path, baseRef(job));
        if (progress.at !== 'conflicted') throw new Stuck(`no merge of ${base} with a conflict is under way in ${path}, so there is nothing to resolve`);
        const values = { job: job.name, branch, base_branch: base, conflicted_files: progress.files.map((file) => `- \`${file}\``).join('\n'), spec: specBody(job), test_runs };
        return { prompt: renderPrompt('resolve_conflict', teampackOf(job).prompts.resolve_conflict, values), done: { type: 'ConflictResolved' } };
      }
      case 'fix_ci': {
        const logFile = join(path, CI_FAILURE_FILE);
        let lines: string[];
        try {
          lines = readFileSync(logFile, 'utf8').split('\n');
        } catch {
          throw new Stuck(`no CI failure kept at ${logFile} to fix from`);
        }
        const failedChecks = lines[0]!.replace('failed: ', '');
        const alsoOnBase = lines[1]?.startsWith(ALSO_ON_BASE) ? (JSON.parse(lines[1].slice(ALSO_ON_BASE.length)) as string[]) : [];
        const values = {
          job: job.name,
          branch,
          base_branch: repoConfig(job).baseBranch,
          failed_checks: failedChecks,
          also_on_base: alsoOnBase.length === 0 ? '(none)' : alsoOnBase.map((test) => `- \`${test}\``).join('\n'),
          log_file: CI_FAILURE_FILE,
          spec: specBody(job),
          test_runs,
        };
        return { prompt: renderPrompt('fix_ci', teampackOf(job).prompts.fix_ci, values), done: { type: 'CiFixCompleted' } };
      }
      case 'implement': {
        const values = { job: job.name, branch, spec: specBody(job), test_runs };
        return { prompt: renderPrompt('implement', teampackOf(job).prompts.implement, values), done: { type: 'ImplementationCompleted' } };
      }
      case 'build_repair': {
        const logFile = join(path, BUILD_FAILURE_FILE);
        let failed: string;
        try {
          failed = readFileSync(logFile, 'utf8').split('\n')[0]!.replace('failed: ', '');
        } catch {
          throw new Stuck(`no build failure kept at ${logFile} to repair from`);
        }
        const values = { job: job.name, branch, failed, log_file: BUILD_FAILURE_FILE, test_runs };
        return { prompt: renderPrompt('build_repair', teampackOf(job).prompts.build_repair, values), done: { type: 'BuildRepairCompleted' } };
      }
      case 'fix_findings': {
        const findings = await deps.store.findings(job.id);
        const sent = sentBack(job, findings);
        if (sent.length === 0) throw new Stuck('the job has no open finding on record to send to the engineer');
        // Written from the store each time, so the engineer never works from a file of an earlier round.
        writeFindingsFiles(path, teampackOf(job).reviewers, findings);
        const values = {
          job: job.name,
          branch,
          findings_dir: FINDINGS_DIR,
          fix_severities: fixedSeverities(teampackOf(job).fixSeverity).join(', '),
          answer_ids: sent.map((finding) => `\`${finding.id}\``).join(', '),
          spec: specBody(job),
          test_runs,
        };
        return { prompt: renderPrompt('fix_findings', teampackOf(job).prompts.fix_findings, values), done: { type: 'FixCompleted' } };
      }
      case 'address_review': {
        const review = personReviewOf(job);
        const values = { job: job.name, branch, reviewers: namesOf(review), review_file: PERSON_REVIEW_FILE, spec: specBody(job), test_runs };
        return { prompt: renderPrompt('address_review', teampackOf(job).prompts.address_review, values), done: { type: 'ReviewAddressed' } };
      }
      case 'answer_question': {
        const review = personReviewOf(job);
        const ids = commentsOf(review).map((one) => `\`${one.id}\``).join(', ') || 'none, the reviews have no line comments';
        const values = { job: job.name, branch, reviewers: namesOf(review), review_file: PERSON_REVIEW_FILE, comment_ids: ids, spec: specBody(job) };
        return { prompt: renderPrompt('answer_question', teampackOf(job).prompts.answer_question, values), done: { type: 'QuestionAnswered' } };
      }
      case 'coverage_topup': {
        const gapsFile = join(path, COVERAGE_GAPS_FILE);
        let gaps: { measured_percent: number; target_percent: number };
        try {
          gaps = JSON.parse(readFileSync(gapsFile, 'utf8')) as typeof gaps;
        } catch {
          throw new Stuck(`no coverage gaps kept at ${gapsFile} to add tests for`);
        }
        const values = {
          job: job.name,
          branch,
          base_branch: repoConfig(job).baseBranch,
          coverage: String(gaps.measured_percent),
          target: String(gaps.target_percent),
          gaps_file: COVERAGE_GAPS_FILE,
          spec: specBody(job),
        };
        return { prompt: renderPrompt('coverage_topup', teampackOf(job).prompts.coverage_topup, values), done: { type: 'CoverageTopUpCompleted' } };
      }
      case 'fix_proof': {
        const logFile = join(path, PROOF_FAILURE_FILE);
        let lines: string[];
        try {
          lines = readFileSync(logFile, 'utf8').split('\n');
        } catch {
          throw new Stuck(`no proof that found the tests passing is kept at ${logFile} to fix from`);
        }
        const listed = (line: string | undefined, prefix: string): string[] => (line?.startsWith(prefix) ? (JSON.parse(line.slice(prefix.length)) as string[]) : []);
        const bullets = (files: string[]) => files.map((file) => `- \`${file}\``).join('\n');
        const values = {
          job: job.name,
          branch,
          test_files: bullets(listed(lines[0], PROOF_TESTS)),
          code_files: bullets(listed(lines[1], PROOF_CODE)),
          log_file: PROOF_FAILURE_FILE,
          spec: specBody(job),
          test_runs,
        };
        return { prompt: renderPrompt('fix_proof', teampackOf(job).prompts.fix_proof, values), done: { type: 'ProofFixCompleted' } };
      }
    }
  };

  /**
   * A session of a phase ended well: report it. A fix session's answers are read and kept first,
   * and a session that was to resolve a conflict is taken at its word only when the merge is done.
   */
  const completed = async (job: Job, phase: Phase, setup: SessionSetup, roleName: string, run: SessionRun, done: JobEvent): Promise<Detail> => {
    if (phase === 'resolve_conflict' && !job.published) return { ...summary([run]), ...(await rebaseSettled(job, `the ${run.label} session`)) };
    if (phase === 'resolve_conflict') {
      const base = repoConfig(job).baseBranch;
      const progress = await mergeProgress(worktreeOf(job).path, baseRef(job));
      if (progress.at === 'staged' || progress.at === 'merged') return { ...summary([run]), ...(await mergeConcluded(job, progress)) };
      const left =
        progress.at === 'conflicted'
          ? `${progress.files.length} file(s) still hold a conflict, starting with: ${progress.files.slice(0, 3).join('; ')}`
          : `the merge was abandoned, and ${base} is not merged into the branch`;
      await report(job, { type: 'Fault', reason: `the ${run.label} session ended without concluding the merge of ${base}: ${left}` });
      return summary([run]);
    }
    if (phase === 'address_review') return reviewAddressed(job, setup, roleName, run);
    if (phase === 'answer_question') return questionAnswered(job, setup, roleName, run);
    if (phase !== 'fix_findings') {
      await report(job, done);
      return summary([run]);
    }
    const { runs, detail } = await fixAnswered(job, setup, roleName, run);
    return { ...summary(runs), ...detail };
  };

  /**
   * Copy the teampack's reference sample for the repository's stack into the worktree, fresh each time,
   * for the generation passes to read (decided 2026-11-09). A teampack with no sample for the stack
   * parks the job: there is nothing to build to, and no other source is tried.
   */
  const leaveSample = (job: Job): void => {
    const { stack } = stackContext(job);
    const sample = join(teampackOf(job).dir, 'samples', stack.id);
    if (!existsSync(sample)) {
      throw new Stuck(`the teampack has no reference sample for the ${stack.id} stack: there is no folder ${sample}. A greenfield job builds to that sample.`);
    }
    const into = join(worktreeOf(job).path, SAMPLE_DIR);
    rmSync(into, { recursive: true, force: true });
    cpSync(sample, into, { recursive: true });
  };

  const session: Handler<'session'> = async (job, spec) => {
    switch (spec.phase) {
      case 'generate': {
        leaveSample(job);
        const setup = sessionSetup(job, [teampackOf(job).phases.generate, teampackOf(job).phases.tests]);
        const outcome = await runGenerate(
          { ...setup, job: job.name, spec: specBody(job), branch: worktreeOf(job).branch, onPass: async (pass) => void (await report(job, { type: 'GenerationPassCompleted', pass })) },
          signalOf(job),
        );
        if (outcome.completed) await report(job, { type: 'GenerationCompleted' });
        else if (outcome.fault !== undefined) await report(job, { type: 'Fault', reason: outcome.fault });
        else await reportFailure(job, outcome.passes.at(-1)!);
        return summary(outcome.passes);
      }
      case 'implement': {
        const setup = sessionSetup(job, [teampackOf(job).phases.implement]);
        const outcome = await runImplement({ ...setup, job: job.name, spec: specBody(job), branch: worktreeOf(job).branch, testRuns: testRunsOf(job) }, signalOf(job));
        if (outcome.completed) await report(job, { type: 'ImplementationCompleted' });
        else if (outcome.fault !== undefined) await report(job, { type: 'Fault', reason: outcome.fault });
        else await reportFailure(job, outcome.passes.at(-1)!);
        return summary(outcome.passes);
      }
      case 'build_repair':
      case 'fix_findings':
      case 'coverage_topup':
      case 'fix_proof': {
        const { prompt, done } = await taskOf(job, spec.phase);
        return single(job, spec.phase, () => prompt, done);
      }
      case 'fix_ci': {
        const merged = await mergedForFix(job);
        if (merged.conflicted !== undefined) return merged;
        await collectCiFailure(job, (spec.detail?.alsoOnBase ?? '').split('\n').filter((test) => test !== ''));
        const { prompt, done } = await taskOf(job, 'fix_ci');
        return { ...merged, ...(await single(job, 'fix_ci', () => prompt, done)) };
      }
      case 'resolve_conflict':
        return resolveConflict(job);
      case 'address_review':
      case 'answer_question': {
        await leavePersonReview(job, spec.detail);
        const { prompt, done } = await taskOf(job, spec.phase);
        return single(job, spec.phase, () => prompt, done);
      }
      default:
        return { notBuilt: `session ${spec.phase}` };
    }
  };

  /** What a fresh session is told about work it has no memory of: the plan, and what has changed so far. */
  const regrounding = async (job: Job): Promise<string> => {
    const { path } = worktreeOf(job);
    const base = `refs/remotes/origin/${repoConfig(job).baseBranch}`;
    const planFile = join(path, PLAN_FILE);
    const plan = existsSync(planFile) ? readFileSync(planFile, 'utf8').trim() : 'There is no plan file yet.';
    const commits = (await git(path, ['log', '--oneline', `${base}..HEAD`])).trim() || 'No commits yet.';
    const changed = (await git(path, ['diff', '--stat', base])).trim() || 'No files changed yet.';
    return [
      'This is a new session: you remember nothing of the earlier one. This is where the work stands.',
      `The plan, from \`${PLAN_FILE}\`:\n\n${plan}`,
      `Commits on the branch so far:\n\n${commits}`,
      `Files changed so far, committed or not:\n\n${changed}`,
    ].join('\n\n');
  };

  /**
   * A session was cut off: by a crash or a restart, or by its turn cap (DESIGN.md section 5,
   * "Session recovery"). The machine has counted it. Within the cap the old session is resumed when
   * it left something worth keeping, and its phase starts again when it did not. Past the cap,
   * once, a fresh session is told where the work stands and takes over.
   */
  const recoverSession: Handler<'recover-session'> = async (job, spec) => {
    const phase = RECOVERED[job.state];
    if (phase === undefined) throw new Stuck(`a session was interrupted in ${job.state}, and recovering a session there is not built yet`);
    // Reviewers change nothing, so a review round that was cut off has nothing to keep: it runs again.
    if (phase === 'review') return { recovery: 'restart', ...(await review(job, { kind: 'review' })) };
    // Generation keeps on disk which passes are done: the pass that was cut off runs again, fresh.
    if (phase === 'generate') return { recovery: 'restart', ...(await session(job, { kind: 'session', phase })) };
    // The migration step asks the check again, which knows whether the cut-off session got there.
    if (phase === 'migrate') return { recovery: 'restart', ...(await migrate(job, { kind: 'migrate' })) };

    const { path, branch } = worktreeOf(job);
    if (phase === 'resolve_conflict' && !job.published) {
      // The same for the rebase before the first push: only a stop that still holds a conflict has
      // work for a session. One with nothing left to resolve is carried on with by the pipeline.
      const rebase = await rebaseProgress(path);
      if (rebase.at === 'none') return { recovery: 'restart', ...(await resolveConflict(job)) };
      if (rebase.at === 'staged') return { recovery: 'none', ...(await rebaseSettled(job, 'the session that was cut off')) };
    } else if (phase === 'resolve_conflict') {
      // Only a merge that still holds a conflict has work for a session. The session that was cut
      // off may have concluded the merge, or abandoned it.
      const merge = await mergeProgress(path, baseRef(job));
      if (merge.at === 'not-started') return { recovery: 'restart', ...(await resolveConflict(job)) };
      if (merge.at !== 'conflicted') return { recovery: 'none', ...(await mergeConcluded(job, merge)) };
    }
    const cut = (await deps.store.sessions(job.id)).at(-1);
    const planned = existsSync(join(path, PLAN_FILE));
    // An implement step with no plan yet has nothing to carry on from. It plans again.
    if (!cut || (phase === 'implement' && !planned)) return { recovery: 'restart', ...(await session(job, { kind: 'session', phase })) };

    const roleName = teampackOf(job).phases[phase];
    const setup = sessionSetup(job, [roleName]);
    const { prompt: task, done } = await taskOf(job, phase);
    const recover = (text: string) => renderPrompt('recover', teampackOf(job).prompts.recover, { job: job.name, branch, regrounding: text, task });

    let run: SessionRun;
    let recovery: 'resume' | 'reground';
    if (spec.mode === 'reground') {
      recovery = 'reground';
      run = await runSession(setup, { label: `${phase}-reground`, roleName, prompt: recover(await regrounding(job)) }, signalOf(job));
    } else {
      const commits = Number((await git(path, ['rev-list', '--count', `refs/remotes/origin/${repoConfig(job).baseBranch}..HEAD`])).trim());
      const progress = commits > 0 || planned || transcriptBytes(cut.transcriptPath) >= RESUME_MIN_TRANSCRIPT_BYTES;
      const resumable = setup.harnessFor(roleName).capabilities().resume && cut.sessionId !== '';
      if (!progress || !resumable) return { recovery: 'restart', ...(await session(job, { kind: 'session', phase })) };
      recovery = 'resume';
      run = await runSession(setup, { label: `${phase}-recover`, roleName, prompt: recover(''), resumeSessionId: cut.sessionId }, signalOf(job));
    }
    if (!run.result.isError) return { recovery, ...(await completed(job, phase, setup, roleName, run, done)) };
    await reportFailure(job, run);
    return { recovery, ...summary([run]) };
  };

  /**
   * One review round. Each reviewer is shown the findings it has open and the engineer's answers,
   * and says of each whether it is resolved. New findings get their ids here, and the round is kept
   * in the store with the event that ends it.
   */
  const review: Handler<'review'> = async (job) => {
    await refuseProtected(job);
    const setup = sessionSetup(job, teampackOf(job).reviewers);
    const { path, branch } = worktreeOf(job);
    const base = repoConfig(job).baseBranch;
    const earlier = (await deps.store.findings(job.id)).filter((finding) => finding.status === 'open');
    const round = await deps.store.reviewRound(job.id);
    const head = (await git(path, ['rev-parse', 'HEAD'])).trim();
    // Once the pull request is open, only what was committed since the last round is reviewed:
    // the rest was reviewed before the pull request opened (decided 2026-11-01).
    const since = job.published ? job.reviewedHead : null;
    const changes =
      since === null
        ? `The changes are everything the branch adds to \`${base}\`. See them with \`git diff origin/${base}...HEAD\`.`
        : `The changes are only the commits made since the last review, which saw \`${since.slice(0, 12)}\`; everything up to it was reviewed already. ` +
          `See them with \`git log --oneline ${since}..HEAD\` and \`git diff ${since}..HEAD\`.`;
    // The plan's numbered Requirements, which every reviewer ticks off (decided 2026-11-21). They
    // were checked when the plan was written; a plan that cannot be read now parks the job, and the
    // reviewer never makes up the list in its place.
    // A pull request taken over has no plan: the reviewers read its requirements from the spec, its
    // description and closed issues, and the code itself (assumption 123 (f)).
    let requirements: PlanRequirement[] = [];
    try {
      if (!job.takenOver) requirements = readRequirements(path);
    } catch (error) {
      if (error instanceof RequirementsError) throw new Stuck(`the plan's Requirements, which the review checks, cannot be read: ${error.message}`);
      throw error;
    }
    const outcome = await runReview({ ...setup, job: job.name, spec: specBody(job), branch, baseBranch: base, changes, earlier, requirements, ...(job.takenOver ? { noPlan: TAKEN_OVER_NO_PLAN } : {}) }, signalOf(job));
    if (outcome.failure?.unreadable !== undefined) {
      await report(job, { type: 'Fault', reason: `the verdict of ${outcome.failure.roleName} could not be read, twice: ${outcome.failure.unreadable}` });
      return summary(outcome.sessions);
    }
    if (outcome.failure) {
      await reportFailure(job, outcome.failure.run);
      return summary(outcome.sessions);
    }

    const verdicts = Object.entries(outcome.verdicts!);
    const said = verdicts.flatMap(([, verdict]) => verdict.earlier);
    const resolved = said.filter((entry) => entry.status === 'resolved').map((entry) => entry.id);
    const stillOpen = said.flatMap((entry) => (entry.status === 'still_open' ? [{ id: entry.id, reply: entry.detail }] : []));
    // On a pull request taken over, a finding about a requirement it does not meet is noted for its
    // author and blocks nothing (assumption 123 (g)).
    const raised = verdicts.flatMap(([role, verdict]) =>
      verdict.findings.map((finding, index) => ({ ...finding, id: findingId(role, round, index + 1), role, round, advisory: job.takenOver && finding.requirement !== undefined })),
    );
    const open = [...earlier.filter((finding) => !resolved.includes(finding.id)), ...raised];
    const fixable = open.filter((finding) => !finding.advisory && isFixable(finding, teampackOf(job).fixSeverity)).length;

    await deps.store.reviewRoundCompleted(job.id, { head, resolved, stillOpen, raised, fixable });
    writeFindingsFiles(path, teampackOf(job).reviewers, await deps.store.findings(job.id));
    const byRole = <T>(pick: (role: string) => T[]): Record<string, T[]> => Object.fromEntries(verdicts.map(([role]) => [role, pick(role)]));
    return {
      ...summary(outcome.sessions),
      round,
      reviewed: head,
      ...(since === null ? {} : { since }),
      fixable,
      findings: byRole((role) => raised.filter((finding) => finding.role === role)),
      earlier: Object.fromEntries(verdicts.map(([role, verdict]) => [role, verdict.earlier])),
      // Each round is kept with the requirements it checked (decided 2026-11-21): the plan's list
      // as it stood, and each reviewer's word on every item.
      plan: requirements,
      requirements: Object.fromEntries(verdicts.map(([role, verdict]) => [role, verdict.requirements])),
    };
  };

  /**
   * The engineer's account for the pull request, checked after every session that changes code
   * (decided 2026-11-22). Every such session is followed by the build gate, so the gate checks it
   * first. When the file cannot be read, the session that ran last is resumed once and told what is
   * wrong; when it still cannot be read, the job parks with that reason. Returns the sessions the
   * check ran, none when the file was fine, or the detail of a park.
   */
  const engineerAccountChecked = async (job: Job): Promise<{ parked: Detail } | { runs: SessionRun[] }> => {
    const { path } = worktreeOf(job);
    try {
      readEngineerAccount(path);
      return { runs: [] };
    } catch (error) {
      if (!(error instanceof EngineerAccountError)) throw error;
      const last = (await deps.store.sessions(job.id)).at(-1);
      const engineer = last !== undefined && teampackOf(job).roles[last.role] !== undefined && !teampackOf(job).reviewers.includes(last.role) ? last : undefined;
      const setup = engineer === undefined ? undefined : sessionSetup(job, [engineer.role]);
      if (engineer === undefined || setup === undefined || engineer.sessionId === '' || !setup.harnessFor(engineer.role).capabilities().resume) {
        await report(job, { type: 'Fault', reason: `the engineer's account for the pull request cannot be read, and no session that changed code can be asked to fix it: ${error.message}` });
        return { parked: { account: 'unreadable' } };
      }
      const runs: SessionRun[] = [];
      const checked = await checkEngineerAccount(path, async (prompt) => {
        const run = await runSession(setup, { label: `${engineer.label}-account`, roleName: engineer.role, prompt, resumeSessionId: engineer.sessionId }, signalOf(job));
        runs.push(run);
        return run;
      });
      if (checked.ok) return { runs };
      const failed = runs.at(-1)!;
      const said = failed.result.resultText.trim().split('\n')[0] ?? '';
      const reason = checked.fault ?? `the ${failed.label} session failed (${failed.result.errorKind ?? 'other'})${said ? `: ${said}` : ''}`;
      await report(job, { type: 'Fault', reason });
      return { parked: { account: 'unreadable', ...summary(runs) } };
    }
  };

  const build: Handler<'build'> = async (job) => {
    // A pull request taken over was written by a person, who left no engineer's account (assumption 123).
    const account = job.takenOver ? { runs: [] } : await engineerAccountChecked(job);
    if ('parked' in account) return account.parked;
    const asked = account.runs.length === 0 ? {} : { account: 'asked again', ...summary(account.runs) };
    const { stack, ctx } = stackContext(job);
    // The gate is the build line, then the test line (decided 2026-10-03): whether the tests pass
    // is checked by code, not taken on the agent's word. Either failing is a failed gate.
    let stage: 'build' | 'tests' = 'build';
    let result = await stack.build(ctx);
    if (result.passed) {
      stage = 'tests';
      result = await stack.test(ctx);
    }
    if (result.passed) {
      await report(job, { type: 'BuildPassed' });
      return { ...asked, passed: true };
    }
    // Kept in the worktree for the repair session, which may start after a restart.
    const log = stack.trimLog(result.log);
    writeFileSync(join(ctx.worktree, BUILD_FAILURE_FILE), `failed: ${stage}\n\n${log}`);
    await report(job, { type: 'BuildFailed' });
    return { ...asked, passed: false, failed: stage, ended: result.ended, log };
  };

  /**
   * The coverage gate's measurement (decided 2026-11-06). The repository's coverage command runs the
   * tests with coverage, and the pipeline reads the report it writes: the share of the lines the job
   * changed against its base that a test ran. Short of the teampack's target, the lines no test ran are
   * left for the test-engineer. A repository that cannot measure has nothing to measure with, and
   * the gate passes. The command runs on the commit whose tests just passed in the build gate, so
   * when it fails, or writes no report the pipeline can read, a person looks: the job parks.
   */
  const measureCoverage: Handler<'coverage'> = async (job) => {
    const { stack, ctx } = stackContext(job);
    const config = ctx.repoConfig;
    const target = teampackOf(job).coverageTarget;
    if (!config.coverage) {
      await report(job, { type: 'CoverageMet' });
      return { measured: false, why: `${REPO_CONFIG_FILE} says coverage is not measured in this repository` };
    }
    const { command, report: reportPath, format } = config.coverage;
    const reportFile = join(ctx.worktree, reportPath);
    // A report an earlier run left behind is never read as this run's.
    rmSync(reportFile, { force: true });
    const run = await runCommand(ctx, command);
    if (!run.passed) {
      writeFileSync(join(ctx.worktree, COVERAGE_FAILURE_FILE), stack.trimLog(run.log));
      throw new Stuck(`the coverage command failed (${run.ended === 'exited' ? 'it exited with an error' : run.ended}) on a commit whose tests passed in the build gate, so the command or the test setup needs a person. What it printed is in ${join(ctx.worktree, COVERAGE_FAILURE_FILE)}`);
    }
    let text: string;
    try {
      text = readFileSync(reportFile, 'utf8');
    } catch {
      throw new Stuck(`the coverage command passed but left no report at ${reportPath}, where ${REPO_CONFIG_FILE} says it writes one`);
    }
    // The report is not part of the job's work, and must not be left as an uncommitted change.
    rmSync(reportFile);
    let measured: Measured;
    try {
      const changed = parseChangedLines(await git(ctx.worktree, ['diff', '--unified=0', '--no-color', '--no-ext-diff', `${baseRef(job)}...HEAD`]));
      measured = measure(changed, parseReport(text, format, ctx.worktree));
    } catch (error) {
      if (!(error instanceof CoverageReportError)) throw error;
      throw new Stuck(`the coverage report at ${reportPath} cannot be read as ${format}, as ${REPO_CONFIG_FILE} says it is: ${error.message}`);
    }
    const outcome: CoverageOutcome = { percent: measured.percent, covered: measured.covered, total: measured.total, target, topUps: job.counters.coverage_topups, uncovered: measured.uncovered };
    // Kept for the pull request's description.
    writeFileSync(coverageFile(job), `${JSON.stringify(outcome, null, 2)}\n`);
    // A job whose changed lines the report does not list at all, such as one that changes only text, has nothing to fall short on.
    if (measured.percent === null || measured.percent >= target) {
      await report(job, { type: 'CoverageMet' });
      return { met: true, ...outcome };
    }
    const gaps = { measured_percent: measured.percent, target_percent: target, files: measured.uncovered };
    writeFileSync(join(ctx.worktree, COVERAGE_GAPS_FILE), `${JSON.stringify(gaps, null, 2)}\n`);
    await report(job, { type: 'CoverageBelowTarget' });
    return { met: false, ...outcome };
  };

  /** Each round's proof, as kept for the pull request's description: none before the first proof settled. */
  const proofRounds = (job: Job): ProofRound[] => (existsSync(proofFile(job)) ? (JSON.parse(readFileSync(proofFile(job), 'utf8')) as ProofRound[]) : []);

  /**
   * A proof that blocks nothing ended: kept for the description, then told. Before the first push it
   * replaces what the rounds before it found, since they are all one round until the push; after,
   * each pushed round is added.
   */
  const proofSettled = async (job: Job, round: Omit<ProofRound, 'published'>, detail: Detail = {}): Promise<Detail> => {
    const kept: ProofRound = { ...round, published: job.published };
    writeFileSync(proofFile(job), `${JSON.stringify(job.published ? [...proofRounds(job), kept] : [kept], null, 2)}\n`);
    await report(job, { type: 'ProofSettled', result: round.result });
    return { result: round.result, ...(round.tests.length === 0 ? {} : { tests: round.tests }), ...(round.why === null ? {} : { why: round.why }), ...detail };
  };

  /**
   * The proof that the round's tests prove its change (decided 2026-11-23), just before each push.
   * The round is everything since the base before the first push, and what changed since the last
   * push after it. In a throwaway copy of the branch, its changes to code are undone and its changes
   * to tests kept, as the repository's `test_paths` tell them apart; the repository's build must
   * pass there, and the test files the round changed, run by its `test_files` command, must fail
   * with a failed test named. Tests that pass mean the change is not proven, and the engineer is
   * asked to fix them. A build that fails, or a failure that names no test, cannot tell, and a round
   * that changed no test or no code has nothing to check: neither blocks. The copy is removed after.
   */
  const prove: Handler<'prove'> = async (job) => {
    const { path } = worktreeOf(job);
    const { stack, ctx } = stackContext(job);
    const config = ctx.repoConfig;
    const head = (await git(path, ['rev-parse', 'HEAD'])).trim();
    const nothing = (why: string, detail: Detail = {}) => proofSettled(job, { head, result: 'nothing-to-check', tests: [], why }, detail);
    const cannotTell = (why: string, detail: Detail = {}) => proofSettled(job, { head, result: 'cannot-tell', tests: [], why }, detail);

    // A pull request taken over is proven whole once, after its first clean review (assumption 123 (i)).
    const whole = !job.published || (job.takenOver && job.wholeReviewed && !job.wholeProved);
    let start: string;
    if (whole) {
      start = (await git(path, ['merge-base', baseRef(job), 'HEAD'])).trim();
    } else {
      if (job.provedHead === null) return cannotTell('the pull request was opened before the runtime kept where each pushed round ends, so this round cannot be told from the earlier ones');
      start = job.provedHead;
      if (!(await gitSucceeds(path, ['merge-base', '--is-ancestor', start, 'HEAD']))) return cannotTell(`the branch no longer builds on ${start.slice(0, 7)}, where the last pushed round ended, so this round cannot be told apart`);
      // The base came in by a merge that was settled by hand: its changes and the round's are mixed.
      const base = (await git(path, ['merge-base', baseRef(job), 'HEAD'])).trim();
      if (!(await gitSucceeds(path, ['merge-base', '--is-ancestor', base, start]))) {
        return cannotTell(`${config.baseBranch} came into this round by a merge whose conflict was settled, so the round's own changes cannot be told from ${config.baseBranch}'s`);
      }
    }

    const changes = parseNameStatus(await git(path, ['diff', '--name-status', '--no-renames', '-z', start, 'HEAD']));
    const { tests, code } = splitChanges(changes, config.testPaths);
    const kept = tests.filter((change) => change.status !== 'D').map((change) => change.path);
    const round = { start, ...(whole ? { since: config.baseBranch } : {}) };
    if (kept.length === 0) return nothing(`the round changed no test, by the patterns in ${REPO_CONFIG_FILE}'s test_paths`, round);
    if (code.length === 0) return nothing('the round changed only tests, so there is no code to undo', round);

    const copy = proofCopy(job);
    await removeProofCopy(path, copy);
    await git(path, ['worktree', 'add', '--quiet', '--detach', copy, head]);
    try {
      await undo(copy, start, code);
      const copyCtx: RepoContext = { ...ctx, worktree: copy, executor: executorFor(job, copy) };
      const built = await stack.build(copyCtx);
      if (!built.passed) {
        return cannotTell('the build failed with the code undone, so the tests could not run their checks; new code the tests call is gone without the change', {
          ...round,
          undone: code.map((change) => change.path),
          build: built.ended,
          log: stack.trimLog(built.log),
        });
      }
      const run = await runCommand(copyCtx, testFilesCommand(config.commands.testFiles, kept));
      const facts = { ...round, ran: kept, undone: code.map((change) => change.path) };
      if (run.passed) {
        const log = stack.trimLog(run.log);
        mkdirSync(join(path, '.agent'), { recursive: true });
        writeFileSync(join(path, PROOF_FAILURE_FILE), `${PROOF_TESTS}${JSON.stringify(kept)}\n${PROOF_CODE}${JSON.stringify(code.map((change) => change.path))}\n\n${log}\n`);
        await report(job, { type: 'NotProven' });
        return { result: 'not-proven', ...facts, log };
      }
      const failed = stack.failedTests(run.log).map((test) => test.name);
      if (failed.length === 0) {
        return cannotTell(`the tests failed with the code undone without naming a failed test (${run.ended === 'exited' ? 'as when a file cannot load' : run.ended}), so no check is known to have failed`, { ...facts, log: stack.trimLog(run.log) });
      }
      return proofSettled(job, { head, result: 'proven', tests: failed, why: null }, facts);
    } finally {
      await removeProofCopy(path, copy);
    }
  };

  /** Undo the round's changes to code in the copy: an added file is removed, any other is put back as it was at the round's start. */
  const undo = async (copy: string, start: string, code: readonly Change[]): Promise<void> => {
    for (const change of code.filter((one) => one.status === 'A')) rmSync(join(copy, change.path), { force: true });
    const restored = code.filter((change) => change.status !== 'A').map((change) => `:(literal)${change.path}`);
    if (restored.length > 0) await git(copy, ['checkout', start, '--', ...restored]);
  };

  /** The throwaway copy of a proof, gone, whatever an earlier proof that was cut off left. */
  const removeProofCopy = async (worktree: string, copy: string): Promise<void> => {
    if (existsSync(copy)) await gitSucceeds(worktree, ['worktree', 'remove', '--force', '--force', copy]);
    rmSync(copy, { recursive: true, force: true });
    await git(worktree, ['worktree', 'prune']);
  };

  /**
   * The migration step (DESIGN.md section 6). The stack runs the repository's check and, when a
   * migration is missing, its add command. What happens next needs judgment, so a session of the
   * `migrate` phase takes over (decided 2026-11-18): when the add command failed, to add the
   * migration, and when it wrote files and left them uncommitted, to read them, look for data loss,
   * and commit them. An add command that commits what it writes needs no session.
   */
  const migrate: Handler<'migrate'> = async (job) => {
    const { stack, ctx } = stackContext(job);
    const outcome = await stack.migrate(ctx);
    if (!outcome.applicable) {
      await report(job, { type: 'MigrationNotApplicable' });
      return { applicable: false };
    }
    const added = outcome.result?.passed === true;
    const left = (await git(ctx.worktree, ['status', '--porcelain', '--untracked-files=all'])).split('\n').filter((line) => line.trim() !== '');
    if (added && left.length === 0) {
      await report(job, { type: 'MigrationCompleted' });
      return { applicable: true, added: true };
    }

    const { cap, spent } = await budget(job);
    if (cap !== null) return await outOfBudget(job, cap, spent);
    writeFileSync(join(ctx.worktree, MIGRATION_LOG_FILE), stack.trimLog(outcome.result?.log ?? ''));
    const situation = added
      ? `The repository's migration command ran and wrote files that nobody has read yet, and left them uncommitted: ${left.slice(0, 10).map((line) => line.slice(3)).join(', ')}${left.length > 10 ? ` and ${left.length - 10} more` : ''}. Check them and commit them.`
      : `The repository's migration command failed${outcome.result?.ended === 'exited' ? '' : ` (${outcome.result?.ended ?? 'it did not run'})`}, so no migration was added. Find out why and add the migration.`;
    const values = { job: job.name, branch: worktreeOf(job).branch, situation, log_file: MIGRATION_LOG_FILE, spec: specBody(job) };
    const detail = await single(job, 'migrate', () => renderPrompt('migrate', teampackOf(job).prompts.migrate, values), { type: 'MigrationCompleted' });
    return { applicable: true, added, session: true, ...detail };
  };

  const execute = async (effect: PendingEffect): Promise<Detail> => {
    const spec = effect.spec;
    if ((NOT_BUILT as readonly string[]).includes(spec.kind)) return { notBuilt: spec.kind };

    // A job with no teampack commit takes the last good one now, under a teampack repository, and
    // keeps it to its end.
    const job = await deps.teampacks.prepare(await deps.store.get(effect.jobId));
    // Work that was queued before the job was parked or ended is not done after all. A resumed job
    // gets the work of its state queued again.
    if ((WORK as readonly string[]).includes(spec.kind) && (job.state === 'NeedsHuman' || isTerminal(job.state))) {
      return { skipped: `the job is ${job.state}` };
    }

    // The budget is checked where money is about to be spent: before a session, never in the
    // middle of one. A job past a level parks with the level named.
    if ((PAID as readonly string[]).includes(spec.kind)) {
      const { cap, spent } = await budget(job);
      if (cap !== null) return await outOfBudget(job, cap, spent);
    }

    const stop = new AbortController();
    running.set(job.id, stop);
    try {
      const detail = await perform(job, spec, new Date(effect.createdAt));
      // What people wrote since the park has been put before the prompts of a paid step: it is done with.
      if ((PAID as readonly string[]).includes(spec.kind)) rmSync(sinceParkFile(job), { force: true });
      return detail;
    } catch (error) {
      // A login gone since the pre-job check parks the job, as a stuck one does: no one else's is used.
      if (!(error instanceof Stuck) && !(error instanceof ConfigError) && !(error instanceof MergeError) && !(error instanceof NoLogin)) throw error;
      await report(job, { type: 'Fault', reason: error.message });
      return { stuck: error.message };
    } finally {
      running.delete(job.id);
    }
  };

  /** The handler of the effect's kind. `askedAt` is when the effect was asked for: for the checks after a merge, the merge. */
  const perform = async (job: Job, spec: EffectSpec, askedAt: Date): Promise<Detail> => {
    switch (spec.kind) {
      case 'follow-base-ci':
        return await followBaseCi(job, askedAt);
      case 'check-base':
        return await checkBase(job, spec);
      case 'watch-base':
        return await watchBase(job, spec);
      case 'take-in-base':
        return await takeInBase(job, spec);
      case 'flaky-tests':
        return await checkFlakyTests(job);
      case 'slow-tests':
        return await checkSlowTests(job, askedAt);
      case 'preflight':
        return await preflight(job, spec);
      case 'prepare-worktree':
        return await prepareWorktree(job, spec);
      case 'session':
        return await session(job, spec);
      case 'build':
        return await build(job, spec);
      case 'review':
        return await review(job, spec);
      case 'migrate':
        return await migrate(job, spec);
      case 'coverage':
        return await measureCoverage(job, spec);
      case 'prove':
        return await prove(job, spec);
      case 'recover-session':
        return await recoverSession(job, spec);
      case 'push':
        return await push(job, spec);
      case 'describe-pull-request':
        return await describePullRequest(job, spec);
      case 'approve':
        return await approve(job, spec);
      case 'open-pull-request':
        return await openPullRequest(job, spec);
      case 'check-merge-preconditions':
        return await checkMergePreconditions(job, spec);
      case 'enable-auto-merge':
        return await handOverMerge(job, spec);
      case 'comment':
        return await comment(job, spec);
      case 'cleanup-worktree':
        return await cleanup(job, spec);
      case 'notify':
        return await notify(job, spec);
      case 'schedule-resume':
        return await scheduleResume(job, spec);
      case 'publish-work':
        return await publishWork(job, spec);
      case 'remember-park':
        return await rememberPark(job, spec);
      case 'take-in':
        return await takeIn(job, spec);
      case 'triage':
        return await triage(job, spec);
      default:
        return { notBuilt: spec.kind };
    }
  };

  return Object.assign(execute, {
    abort(jobId: string): boolean {
      const stop = running.get(jobId);
      stop?.abort();
      return stop !== undefined;
    },
  });
}

/** The effect executor that does real work, and the way to stop what it is doing for one job. */
export type EffectWorker = EffectExecutor & {
  /**
   * End whatever is running for the job right now, such as an agent session, at once. Called when a
   * person cancels a job: its state has already changed, and this stops the work that is under way.
   * Answers whether anything was running.
   */
  abort(jobId: string): boolean;
};

/** Effect kinds that do a job's work. They are skipped for a job that is parked or has ended. */
const WORK = ['preflight', 'prepare-worktree', 'session', 'recover-session', 'build', 'migrate', 'coverage', 'prove', 'review', 'open-pull-request', 'push', 'describe-pull-request', 'approve', 'check-merge-preconditions', 'enable-auto-merge', 'comment', 'take-in', 'check-base', 'watch-base', 'take-in-base'] as const satisfies readonly EffectSpec['kind'][];

/** The job's ledger as the triage reads it: the last entries, one line each, oldest first. */
function historyText(ledger: readonly LedgerEntry[]): string {
  const shown = ledger.slice(-80);
  const lines = shown.map((entry) => {
    const detail = JSON.stringify(entry.detail);
    const what =
      entry.kind === 'Transition'
        ? `${entry.from ?? '(new)'} -> ${entry.to} on ${entry.eventType ?? 'an event'}${typeof entry.detail.reason === 'string' ? `: ${entry.detail.reason}` : ''}`
        : `${detail.length > 400 ? `${detail.slice(0, 400)}...` : detail}`;
    return `- ${entry.at} ${entry.kind}: ${what.replace(/\s+/g, ' ')}`;
  });
  return `${ledger.length > shown.length ? `(the first ${ledger.length - shown.length} entries are left out)\n` : ''}${lines.join('\n')}`;
}

/** Effect kinds that run agent sessions, which is where a job's budget is spent. */
const PAID = ['session', 'review', 'recover-session'] as const satisfies readonly EffectSpec['kind'][];

/** The phases whose whole work is one session with one prompt. */
type SessionPhase = 'implement' | 'build_repair' | 'fix_findings' | 'fix_ci' | 'resolve_conflict' | 'address_review' | 'answer_question' | 'coverage_topup' | 'fix_proof';

async function gitSucceeds(cwd: string, args: readonly string[]): Promise<boolean> {
  try {
    await git(cwd, args);
    return true;
  } catch (error) {
    if (error instanceof GitError) return false;
    throw error;
  }
}

/** Whether a merge is under way in the worktree, stopped on a conflict or waiting for its commit. */
const mergeUnderway = (worktree: string): Promise<boolean> => gitSucceeds(worktree, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD']);

/** Which work a session was doing when it was cut off, told from the state the job is in. */
const RECOVERED: Partial<Record<State, SessionPhase | 'review' | 'generate' | 'migrate'>> = {
  Generating: 'generate',
  Migrating: 'migrate',
  FixingCi: 'fix_ci',
  AddressingReview: 'address_review',
  AnsweringQuestion: 'answer_question',
  ResolvingConflict: 'resolve_conflict',
  Implementing: 'implement',
  BuildGate: 'build_repair',
  Fixing: 'fix_findings',
  Reviewing: 'review',
  // The gate's measurement is no session; the only session in the gate is a top-up.
  CoverageGate: 'coverage_topup',
  // The same for the proof: the only session in it makes the tests prove the change.
  ProvingTests: 'fix_proof',
};

/**
 * A transcript at least this long counts as progress worth resuming, even with no commit and no
 * plan: the session had read and thought enough that starting over would pay for it twice.
 * The earlier pipeline's value.
 */
const RESUME_MIN_TRANSCRIPT_BYTES = 20_000;

function transcriptBytes(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

/**
 * Effect kinds the runtime names but cannot do yet. They are recorded as not built and send no
 * event, so a job that needs one waits for a person or for the dev endpoints. The list shrinks as
 * M1 and M2 are built.
 */
export const NOT_BUILT = [
  // A cancel stops the running session through `abort`, at once. By the time this effect comes up,
  // one effect at a time, that session has already ended.
  'kill-session',
] as const satisfies readonly EffectSpec['kind'][];
