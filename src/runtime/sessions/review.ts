import { renderPrompt } from '../teampack/prompts.js';
import { earlierFindingsText, type JobFinding } from './findings.js';
import type { PlanRequirement } from './requirements.js';
import { runSession, type SessionRun, type SessionSetup } from './session.js';
import { VerdictError, parseVerdict, type Verdict } from './verdict.js';

export interface ReviewRequest extends SessionSetup {
  /** The job's name. */
  job: string;
  spec: string;
  branch: string;
  baseBranch: string;
  /** What to review and how to see it, as the reviewer is told it. */
  changes: string;
  /** The findings that are still open from earlier rounds, of every reviewer, with the engineer's answers. */
  earlier: readonly JobFinding[];
  /** The plan's numbered Requirements, which every reviewer ticks off (decided 2026-11-21). */
  requirements: readonly PlanRequirement[];
  /**
   * What the reviewer is told in place of the list when the job has no plan, as a pull request taken
   * over has none (assumption 123 (f)).
   */
  noPlan?: string;
}

export interface ReviewOutcome {
  /** Every session that ran, the retries included. */
  sessions: SessionRun[];
  /** Per reviewer role, what it came to. Absent when the round failed. */
  verdicts?: Record<string, Verdict>;
  /** Set when the round could not be completed: a session failed, or a verdict could not be read twice. */
  failure?: { roleName: string; run: SessionRun; unreadable?: string };
}

/**
 * One review round: every reviewer role of the teampack reviews the job's changes, at the same time.
 * A reviewer is read-only, so it ends its session with a JSON verdict (decided 2026-10-03), which
 * the caller keeps. Each reviewer is told of the findings it has open from earlier rounds and what
 * the engineer answered (decided 2026-10-12), and its verdict speaks to each of them. A verdict
 * that cannot be read is asked for once more in the same session; a second failure fails the round.
 */
export async function runReview(request: ReviewRequest, signal?: AbortSignal): Promise<ReviewOutcome> {
  const sessions: SessionRun[] = [];

  const review = async (roleName: string): Promise<{ roleName: string; verdict?: Verdict; failure?: ReviewOutcome['failure'] }> => {
    const earlier = request.earlier.filter((finding) => finding.role === roleName);
    const earlierIds = earlier.map((finding) => finding.id);
    const requirementIds = request.requirements.map((requirement) => requirement.id);
    const prompt = renderPrompt('review', request.teampack.prompts.review, {
      job: request.job,
      branch: request.branch,
      base_branch: request.baseBranch,
      changes: request.changes,
      earlier_findings: earlierFindingsText(earlier, request.teampack.fixSeverity),
      requirements: request.requirements.length === 0 && request.noPlan !== undefined ? request.noPlan : requirementsText(request.requirements),
      spec: request.spec,
    });
    let run = await runSession(request, { label: `review-${roleName}`, roleName, prompt }, signal);
    sessions.push(run);
    if (run.result.isError) return { roleName, failure: { roleName, run } };

    try {
      return { roleName, verdict: parseVerdict(run.result.resultText, earlierIds, requirementIds) };
    } catch (error) {
      if (!(error instanceof VerdictError)) throw error;
      const again =
        `Your last answer could not be read as the verdict: ${error.message}. ` +
        'Answer again with exactly one JSON object in the shape you were given, and nothing else.';
      run = await runSession(request, { label: `review-${roleName}-retry`, roleName, prompt: again, resumeSessionId: run.result.sessionId }, signal);
      sessions.push(run);
      if (run.result.isError) return { roleName, failure: { roleName, run } };
      try {
        return { roleName, verdict: parseVerdict(run.result.resultText, earlierIds, requirementIds) };
      } catch (second) {
        if (!(second instanceof VerdictError)) throw second;
        return { roleName, failure: { roleName, run, unreadable: second.message } };
      }
    }
  };

  const reviews = await Promise.all(request.teampack.reviewers.map(review));
  const failed = reviews.find((r) => r.failure);
  if (failed) return { sessions, failure: failed.failure! };
  return { sessions, verdicts: Object.fromEntries(reviews.map(({ roleName, verdict }) => [roleName, verdict!])) };
}

/** The plan's Requirements as the reviewer is shown them: one numbered line each. */
export function requirementsText(requirements: readonly PlanRequirement[]): string {
  return requirements.map((requirement) => `${requirement.id}. ${requirement.text}`).join('\n');
}
