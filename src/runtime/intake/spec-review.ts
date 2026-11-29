import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { HarnessAdapter, SessionResult } from '../../adapters/harness/harness.js';
import type { Executor } from '../executor/executor.js';
import type { Logger } from '../log.js';
import { personsSessionEnv } from '../people/people.js';
import { ATTACHMENTS_DIR } from '../sessions/context.js';
import { ANSWER_SHAPE, SpecVerdictError, parseSpecVerdict, refusalProblems, type SpecVerdict } from '../sessions/spec-review.js';
import { figuresOf } from '../sessions/spend.js';
import type { SpecReview, SpecReviewLabel, SpecReviewStore } from '../store/spec-review-store.js';
import { renderPrompt } from '../teampack/prompts.js';
import { SPEC_REVIEWER_ROLE, type Teampack } from '../teampack/teampack.js';

/**
 * The spec review at intake (DESIGN.md section 14, item 12). Before an issue becomes a job, a session
 * of the teampack's `spec-reviewer` role reads it, with its attachments and the repository's base
 * branch, and says whether the agents can build the work and prove it works with what they will
 * have: no internet, no outside service, no key, and no person's step during the work. The scan
 * never waits on a review: it starts one in the background and acts on the answer at a later round.
 */

/** What the issue gives the review: the spec the job would get, and the files attached to it. */
export interface ReviewInput {
  review: SpecReview;
  spec: string;
  files: readonly { name: string; bytes: Uint8Array }[];
}

/** What a review came to: `failed` when it gave no answer that could be read. */
export type ReviewOutcome = { status: 'ok' } | { status: 'refused' | 'failed'; problems: string[] };

/** Runs one review to its answer. Ends early, with any answer, when the signal aborts. */
export type Reviewer = (input: ReviewInput, signal: AbortSignal) => Promise<ReviewOutcome>;

/** What the review of an issue's text says to the scan. */
/** `noAnswer` on a refusal: the review gave no answer, and assigning the coder again reviews the text again. */
export type GateAnswer = { verdict: 'wait' } | { verdict: 'ok'; reviewId: string } | { verdict: 'refuse'; reviewId: string; problems: string[]; noAnswer: boolean };

export interface SpecReviewGate {
  /**
   * Whether the issue has a review under way that this round leaves be, so the scan need not read
   * the issue's attachments. A review of an earlier text of the issue is stopped and thrown away.
   */
  busy(repo: string, issueNumber: number, fingerprint: string): Promise<boolean>;
  /**
   * The review of this text of the issue: started when there is none, and its answer when it has
   * one. A refusal already written on the issue means the coder was assigned to it again: a review
   * that gave no answer runs again, and a refusal is said again at no cost.
   */
  check(input: { repo: string; issueNumber: number; fingerprint: string; person: string; spec: string; files: readonly { name: string; bytes: Uint8Array }[] }): Promise<GateAnswer>;
  /** The refusal was written on the issue and the coder taken off it. */
  refusalSent(reviewId: string): Promise<void>;
  /** The issue became this job: the review is counted in the job's cost from now on. */
  accept(reviewId: string, jobId: string): Promise<void>;
  /** The issue's job was made and the runtime stopped before its review moved over. */
  acceptLeftOver(repo: string, issueNumber: number, jobId: string): Promise<void>;
}

export interface SpecReviews extends SpecReviewGate {
  /** Renew the leases of the reviews running here. */
  renew(): Promise<void>;
  /** End every running review: the runtime stops. They run again at the next start. */
  abortAll(): void;
  idle(): Promise<void>;
}

/**
 * What a review is of: the issue's title and text, and its parent's for a sub-issue. The text links
 * to each attachment, so a new upload makes a new text. The list of sibling sub-issues is left out,
 * so a sibling's job starting does not throw away a review under way.
 */
export function fingerprintOf(issue: { title: string; body: string }, parent?: { title: string; body: string }): string {
  return createHash('sha256')
    .update(JSON.stringify([issue.title, issue.body, parent?.title ?? null, parent?.body ?? null]))
    .digest('hex');
}

export function createSpecReviews(deps: { store: SpecReviewStore; reviewer: Reviewer; logger: Logger }): SpecReviews {
  const { store, reviewer, logger } = deps;
  const running = new Map<string, { controller: AbortController; done: Promise<void> }>();

  const start = (review: SpecReview, spec: string, files: ReviewInput['files']): void => {
    const controller = new AbortController();
    const done = reviewer({ review, spec, files }, controller.signal)
      .catch((error: unknown): ReviewOutcome => {
        // The comment is public, and an error can name a path under the people folder, so the
        // detail goes to the log and the issue gets fixed words.
        logger.error('a spec review failed', { repo: review.repo, issue: review.issueNumber, error: error instanceof Error ? error.message : String(error) });
        return { status: 'failed', problems: [noAnswer('the runtime could not run it; its log says why')] };
      })
      .then(async (outcome) => {
        // A stop cut it off, or the issue changed: no answer is kept.
        if (controller.signal.aborted) return;
        if (await store.verdict(review.id, outcome)) logger.info('issue reviewed', { repo: review.repo, issue: review.issueNumber, verdict: outcome.status });
      })
      .catch((error: unknown) => logger.error("a spec review's answer could not be kept", { repo: review.repo, issue: review.issueNumber, error: String(error) }))
      .finally(() => running.delete(review.id));
    running.set(review.id, { controller, done });
    logger.info('issue review started', { repo: review.repo, issue: review.issueNumber });
  };

  /** Stop and throw away the reviews of the issue's earlier texts that nobody else runs; answers whether one still runs elsewhere. */
  const settleOthers = async (repo: string, issueNumber: number, fingerprint: string): Promise<SpecReview | undefined> => {
    let same: SpecReview | undefined;
    for (const review of await store.runningOf(repo, issueNumber)) {
      if (review.fingerprint === fingerprint) {
        same = review;
        continue;
      }
      if (!store.holds(review) && !store.stranded(review)) continue;
      running.get(review.id)?.controller.abort();
      await store.discard(review);
      logger.info('issue review thrown away: the issue changed', { repo, issue: issueNumber });
    }
    return same;
  };

  /** Whether a running review of this text goes on without this round. */
  const goesOn = (review: SpecReview): boolean => (store.holds(review) ? running.has(review.id) : !store.stranded(review));

  return {
    async busy(repo, issueNumber, fingerprint) {
      const others = (await store.runningOf(repo, issueNumber)).filter((review) => review.fingerprint !== fingerprint);
      // Another runtime's review of an earlier text: wait for it to end or be stranded.
      if (others.some((review) => !store.holds(review) && !store.stranded(review))) return true;
      const same = await settleOthers(repo, issueNumber, fingerprint);
      return same !== undefined && goesOn(same);
    },
    async check(input) {
      const { repo, issueNumber, fingerprint } = input;
      const others = (await store.runningOf(repo, issueNumber)).filter((review) => review.fingerprint !== fingerprint);
      if (others.some((review) => !store.holds(review) && !store.stranded(review))) return { verdict: 'wait' };
      await settleOthers(repo, issueNumber, fingerprint);
      const review = await store.of(repo, issueNumber, fingerprint);
      if (review === null) {
        const started = await store.start({ repo, issueNumber, fingerprint, person: input.person });
        if (started !== null) start(started, input.spec, input.files);
        return { verdict: 'wait' };
      }
      switch (review.status) {
        case 'running':
          if (goesOn(review)) return { verdict: 'wait' };
          // Cut off by this runtime's restart, or left by a runtime that is gone: run again here.
          if (store.holds(review) || (await store.takeOver(review))) start(await store.get(review.id), input.spec, input.files);
          return { verdict: 'wait' };
        case 'ok':
          return { verdict: 'ok', reviewId: review.id };
        case 'failed':
          if (review.refusalSentAt !== null) {
            if (await store.again(review.id)) start(await store.get(review.id), input.spec, input.files);
            return { verdict: 'wait' };
          }
          return { verdict: 'refuse', reviewId: review.id, problems: review.problems ?? [], noAnswer: true };
        case 'refused':
          // Kept for this text (decided 2026-11-29): said again at no cost, whatever changed outside the issue.
          return { verdict: 'refuse', reviewId: review.id, problems: review.problems ?? [], noAnswer: false };
      }
    },
    refusalSent: (reviewId) => store.refusalSent(reviewId),
    accept: (reviewId, jobId) => store.accept(reviewId, jobId, SPEC_REVIEWER_ROLE),
    acceptLeftOver: (repo, issueNumber, jobId) => store.acceptLeftOver(repo, issueNumber, jobId, SPEC_REVIEWER_ROLE),
    renew: () => store.renew(),
    abortAll() {
      for (const { controller } of running.values()) controller.abort();
    },
    async idle() {
      await Promise.all([...running.values()].map((one) => one.done));
    },
  };
}

/** The refusal line for a review that gave no answer. */
function noAnswer(why: string): string {
  const said = why.trim().replace(/\s+/g, ' ');
  return `AgentsAtWork's spec review of this issue gave no answer (${/[.!?]$/.test(said) ? said.slice(0, -1) : said}). Nothing in the issue needs to change for this.`;
}

export interface SessionReviewerDeps {
  store: SpecReviewStore;
  runtimeRoot: string;
  /** The teampack new work runs under. */
  teampack: () => Teampack;
  harnesses: Readonly<Record<string, HarnessAdapter>>;
  executor: Executor;
  sessionEnv: Record<string, string>;
  peopleDir: string;
  secretPaths: string[];
  /** A checkout of the repository's base branch; answers the branch's name. */
  checkout: (repo: string, path: string) => Promise<string>;
  removeCheckout: (repo: string, path: string) => Promise<void>;
}

/** A spec review's own folder, under the runtime root: its checkout while it runs, and its transcripts. */
export function specReviewDir(runtimeRoot: string, id: string): string {
  return join(runtimeRoot, 'spec-reviews', id);
}

/**
 * The review as a session of the `spec-reviewer` role, on the logins of the person the job would
 * run for, read-only, and without the web. An answer that cannot be read is asked for once more in
 * the same session; a second one that cannot be read is no answer.
 */
export function sessionReviewer(deps: SessionReviewerDeps): Reviewer {
  return async ({ review, spec, files }, signal) => {
    const teampack = deps.teampack();
    const role = teampack.roles[SPEC_REVIEWER_ROLE];
    if (!role) return { status: 'failed', problems: [noAnswer(`the teampack has no ${SPEC_REVIEWER_ROLE} role`)] };
    const harness = deps.harnesses[role.harness];
    if (!harness) return { status: 'failed', problems: [noAnswer(`the ${SPEC_REVIEWER_ROLE} role names the agent tool ${role.harness}, which this runtime does not have`)] };

    const dir = specReviewDir(deps.runtimeRoot, review.id);
    const checkout = join(dir, 'checkout');
    const logs = join(dir, 'logs');
    mkdirSync(logs, { recursive: true });
    try {
      const baseBranch = await deps.checkout(review.repo, checkout);
      const attachments = join(checkout, ATTACHMENTS_DIR);
      rmSync(attachments, { recursive: true, force: true });
      if (files.length > 0) {
        mkdirSync(attachments, { recursive: true });
        for (const file of files) writeFileSync(join(attachments, file.name), file.bytes);
      }

      const session = async (label: SpecReviewLabel, prompt: string, resumeSessionId?: string): Promise<SessionResult> => {
        const sessionId = resumeSessionId ?? (harness.capabilities().sessionId ? randomUUID() : undefined);
        const transcriptPath = join(logs, `${label}-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`);
        await deps.store.startRun({ reviewId: review.id, person: review.person, label, harness: harness.id, sessionId: sessionId ?? '', transcriptPath });
        let result: SessionResult;
        try {
          result = await harness.run(
            {
              role,
              cwd: checkout,
              prompt,
              systemPrompt: role.prompt,
              ...(resumeSessionId !== undefined ? { resumeSessionId } : sessionId !== undefined ? { sessionId } : {}),
              transcriptPath,
              executor: deps.executor,
              env: personsSessionEnv(deps.sessionEnv, deps.peopleDir, review.person, harness),
              secretPaths: deps.secretPaths,
              timeoutMs: role.timeoutMin * 60_000,
            },
            signal,
          );
        } catch (error) {
          await deps.store.endRun(transcriptPath, { sessionId: sessionId ?? '', isError: true, errorKind: 'other', turns: 0 });
          throw error;
        }
        const figures = figuresOf(result);
        await deps.store.endRun(transcriptPath, {
          sessionId: result.sessionId,
          isError: result.isError,
          ...(result.errorKind ? { errorKind: result.errorKind } : {}),
          ...(figures.costUsd !== undefined ? { costUsd: figures.costUsd } : {}),
          ...(figures.tokens !== undefined ? { tokens: figures.tokens } : {}),
          turns: figures.turns,
          ...(result.model ? { model: result.model } : {}),
        });
        return result;
      };

      const prompt = renderPrompt('spec_review', teampack.prompts.spec_review, { repo: review.repo, base_branch: baseBranch, spec, answer_shape: ANSWER_SHAPE });
      const first = await session('spec-review', prompt);
      if (signal.aborted) return { status: 'failed', problems: [] };
      if (first.isError) return { status: 'failed', problems: [noAnswer(failure(first))] };
      let verdict: SpecVerdict;
      try {
        verdict = parseSpecVerdict(first.resultText);
      } catch (error) {
        if (!(error instanceof SpecVerdictError)) throw error;
        if (!harness.capabilities().resume || first.sessionId === '') return { status: 'failed', problems: [noAnswer(`its answer could not be read: ${error.message}`)] };
        const again = await session(
          'spec-review-retry',
          `Your answer could not be read: ${error.message}. End your answer with exactly one JSON object, and nothing after it:\n\n${ANSWER_SHAPE}`,
          first.sessionId,
        );
        if (signal.aborted) return { status: 'failed', problems: [] };
        if (again.isError) return { status: 'failed', problems: [noAnswer(failure(again))] };
        try {
          verdict = parseSpecVerdict(again.resultText);
        } catch (secondError) {
          if (!(secondError instanceof SpecVerdictError)) throw secondError;
          return { status: 'failed', problems: [noAnswer(`its answer could not be read, twice: ${secondError.message}`)] };
        }
      }
      return verdict.verdict === 'ok' ? { status: 'ok' } : { status: 'refused', problems: refusalProblems(verdict.missing) };
    } finally {
      // The transcripts stay, for the job's Sessions tab; the checkout goes.
      await deps.removeCheckout(review.repo, checkout).catch(() => rmSync(checkout, { recursive: true, force: true }));
    }
  };
}

/**
 * Why a review's session failed, in words for the issue. Never the tool's own output, which the
 * comment would make public: what it said is in the session's transcript.
 */
function failure(result: SessionResult): string {
  switch (result.errorKind) {
    case 'max-turns':
      return `the spec reviewer used up its turns (max_turns of the ${SPEC_REVIEWER_ROLE} role)`;
    case 'timeout':
      return `the spec reviewer took longer than it may (timeout_min of the ${SPEC_REVIEWER_ROLE} role)`;
    case 'rate-limit':
      return `the agent tool's rate limit was reached${result.rateLimitResetAt ? `; it lifts at ${result.rateLimitResetAt}` : ''}`;
    default:
      return 'the agent tool stopped with an error';
  }
}
