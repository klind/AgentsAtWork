import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ForgeError, RateLimited, type ForgeAdapter, type PullRequestStatus } from '../../adapters/forge/forge.js';
import { ConfigError } from '../config/reader.js';
import type { Logger } from '../log.js';
import type { JobEvent } from '../machine/events.js';
import type { State } from '../machine/states.js';
import { parseRepoConfig } from '../repo/repo-config.js';
import type { Job, JobStore } from '../store/job-store.js';
import { allRequiredFinished, allRequiredPassed, failedRequired } from './checks.js';
import { nextReview, requestingChanges } from './reviews.js';

export interface PollerDeps {
  store: JobStore;
  forge: ForgeAdapter;
  runtimeRoot: string;
  /** From `dry_run` in the runtime config. The checks are not acted on in dry run. */
  dryRun: boolean;
  /** The coder's and the reviewer's accounts, from the runtime config, whose reviews are not a person's. */
  pipelineLogins: readonly string[];
  logger: Logger;
  /**
   * Stops whatever is running for a job right now. A job that took over a pull request is cancelled
   * by taking its label off in any state, a session's included (assumption 123 (j)).
   */
  abort?: (jobId: string) => boolean;
}

/**
 * Look at every open pull request of a job that has not ended, and report what the code host shows
 * as events (DESIGN.md section 5). The poller only reads and reports: what a fact means for the job
 * is the state machine's to decide, and a fact that does not apply right now changes nothing, so it
 * is simply reported again on the next round.
 *
 * What it reports so far: the pull request was merged, it was closed, the auto-merge label on it
 * disagrees with the job's flag, it no longer merges into its base branch, it has no required checks
 * at all, required checks are red, every required check is green, and a pull request handed over to
 * merge came back unmerged, a person requested changes or asked a question in a review, and no
 * change request stands any more after the fix.
 */
export async function pollPullRequests(deps: PollerDeps): Promise<void> {
  for (const { job, pullRequest } of await deps.store.watchedPullRequests()) {
    // A pull request taken over has its row from the start, but its job reads the pull request only
    // once its worktree, and the repository's settings kept with it, are ready (assumption 123).
    if (!job.published) continue;
    try {
      const status = await deps.forge.status({ repo: pullRequest.repo, number: pullRequest.number, url: pullRequest.url });
      await deps.store.pullRequestSeen(job.id, status.state === 'OPEN' ? 'open' : status.state === 'MERGED' ? 'merged' : 'closed');
      // A fix that passed its build is pushed a moment after the job is back to waiting on CI.
      // Until that push is out, and until the code host names the pushed commit as the head, the
      // checks and the conflict it reports are still those of the old commit. In dry run a fix
      // could never be pushed, so a red check would be fixed, and a conflict resolved, over and over.
      // A fixed base being merged in and pushed is the same (decided 2026-11-22).
      const pushing = (await deps.store.hasPendingEffect(job.id, 'push')) || (await deps.store.hasPendingEffect(job.id, 'take-in-base'));
      // For a moment after a push the code host still names the commit the push replaced as the
      // head, and says that commit conflicts (seen on 2026-10-17). Nothing it says then about a
      // conflict or the checks is about the branch as it is now.
      const stale = pullRequest.replacedHead !== null && status.headSha === pullRequest.replacedHead;
      const ref = { repo: pullRequest.repo, number: pullRequest.number, url: pullRequest.url };
      let seen = status;
      let evicted = false;
      // Handed over, and neither waiting to merge by itself nor in the merge queue: it came back.
      // Not before the hand-over itself has run, and never in dry run, where nothing is handed over.
      if (job.state === 'Merging' && status.state === 'OPEN' && !status.autoMergeEnabled && !deps.dryRun && !(await deps.store.hasPendingEffect(job.id, 'enable-auto-merge')) && !(await deps.forge.inMergeQueue(ref))) {
        // The code host reports leaving the queue a moment before the merge, so it is asked again.
        seen = await deps.forge.status(ref);
        evicted = seen.state === 'OPEN';
      }
      for (const event of eventsOf(job, seen, autoMergeLabel(deps.runtimeRoot, job), pushing || stale || deps.dryRun ? null : pullRequest.requiredChecks, evicted)) {
        // Which head the code host named, and what it said, for each conflict it reports.
        if (event.type === 'ConflictDetected') deps.logger.info('the code host says the pull request conflicts', { jobId: job.id, pullRequest: pullRequest.url, headSha: status.headSha, mergeable: status.mergeable });
        const result = await deps.store.apply(job.id, event);
        if (result.accepted && result.job.state === 'Cancelled') deps.abort?.(job.id);
      }
      // A person's review, once the facts above are in, and only where the job is waiting on the
      // pull request with nothing queued: a question sends the job back to where it was without
      // that state's work, so work still queued there would be skipped and never come again. Never
      // in dry run, where nothing could be pushed or answered.
      const now = await deps.store.get(job.id);
      if (seen.state === 'OPEN' && READING_REVIEWS.has(now.state) && !deps.dryRun && !(await deps.store.hasPendingEffects(job.id))) {
        const reviews = await deps.forge.reviews(ref);
        const review = nextReview(reviews, deps.pipelineLogins, {
          changeRequest: pullRequest.handledChangeRequest,
          question: pullRequest.handledQuestion,
        });
        if (review !== null) await deps.store.reviewReported(job.id, review);
        // Everyone whose change request was worked on has looked again and approved, or had their
        // change request dismissed.
        else if (now.state === 'AwaitingReviewer' && requestingChanges(reviews, deps.pipelineLogins).length === 0) {
          await deps.store.apply(job.id, { type: 'ReviewersApproved' });
        }
      }
    } catch (error) {
      // One pull request that cannot be read does not stop the round. It is asked again next time.
      // A rate limit does: every other call would be refused too.
      if (error instanceof RateLimited) throw error;
      if (!(error instanceof ForgeError) && !(error instanceof ConfigError) && !(error instanceof NoRepoConfigError)) throw error;
      deps.logger.error('pull request could not be read', { jobId: job.id, pullRequest: pullRequest.url, error: error.message });
    }
  }
}

/** The facts a pull request's status holds for its job, in the order they are reported. */
export function eventsOf(
  job: Pick<Job, 'autoMerge' | 'state'>,
  status: PullRequestStatus,
  label: string,
  /** Null when the checks and a conflict are not to be acted on this round. */
  requiredChecks: readonly string[] | null,
  /** The pull request was handed over to merge, and is open with no request to merge and in no merge queue. */
  evicted = false,
): JobEvent[] {
  // Merged or closed ends the job, whatever else is true of the pull request.
  if (status.state === 'MERGED') return [{ type: 'PullRequestMerged' }];
  if (status.state === 'CLOSED') return [{ type: 'PullRequestClosed' }];

  const events: JobEvent[] = [];
  // The label decides who owns the merge. It is reported whenever it disagrees with the job's flag.
  const labelled = status.labels.includes(label);
  if (labelled !== job.autoMerge) events.push({ type: labelled ? 'AutoMergeLabelAdded' : 'AutoMergeLabelRemoved' });

  if (requiredChecks === null) return events;
  // A conflict comes before the checks: CI does not run on a pull request that cannot be merged,
  // and resolving it brings new code that the checks then judge. `UNKNOWN` says nothing yet.
  if (status.mergeable === 'CONFLICTING' && RESOLVING_CONFLICTS.has(job.state)) return [...events, { type: 'ConflictDetected' }];

  // The checks are the pipeline's business only while it is the one waiting on them. A parked job
  // and one a person drives are left alone, and not told the same thing every round.
  if (!WAITING_ON_CHECKS.has(job.state)) return events;
  // Nothing required can never read as everything passed (safety invariant 7).
  if (requiredChecks.length === 0) return [...events, { type: 'NoRequiredChecks' }];
  // Every red required check at once: one fix session takes them all (decided 2026-10-04), once
  // every required check has ended, so none turns red after the fix began and every log can be read
  // (decided 2026-11-21).
  const failed = failedRequired(requiredChecks, status.checks);
  if (failed.length > 0) {
    if (allRequiredFinished(requiredChecks, status.checks)) events.push({ type: 'ChecksFailed', checks: failed.map((check) => check.name) });
  }
  // Green goes on to approval, which only a job waiting on CI is ready for.
  else if (job.state === 'AwaitingCi' && allRequiredPassed(requiredChecks, status.checks)) events.push({ type: 'ChecksPassed' });
  // Back from the code host with nothing wrong: often thrown out with another pull request of its
  // queue batch (decided 2026-11-01). A red check went to a fix above, and a removed label is the veto.
  else if (job.state === 'Merging' && evicted && labelled) events.push({ type: 'MergeEvicted', reason: 'the pull request is open, in no merge queue, and no longer set to merge by itself' });
  return events;
}

/** The states in which the pipeline itself waits on the pull request's checks. */
const WAITING_ON_CHECKS: ReadonlySet<State> = new Set<State>(['AwaitingCi', 'ReadyToMerge', 'Merging', 'AwaitingReviewer']);

/**
 * The states in which a conflict is the pipeline's to resolve: those that wait on the pull request,
 * a person's included, since nobody can merge a conflicting pull request (decided 2026-09-19).
 */
const RESOLVING_CONFLICTS: ReadonlySet<State> = new Set<State>([...WAITING_ON_CHECKS, 'HumanDriven']);

/** The states in which a person's review is acted on, the earlier pipeline's (decided 2026-11-01). */
const READING_REVIEWS: ReadonlySet<State> = RESOLVING_CONFLICTS;

class NoRepoConfigError extends Error {}

/** The label's name, from the repo config the job runs under. */
function autoMergeLabel(runtimeRoot: string, job: Job): string {
  const file = join(runtimeRoot, 'jobs', job.name, 'repo-config.yml');
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    throw new NoRepoConfigError(`no repo config kept for this job at ${file}`);
  }
  return parseRepoConfig(text, file).autoMergeLabel;
}
