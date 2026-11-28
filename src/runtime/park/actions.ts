import type { BudgetCap } from '../machine/events.js';
import type { Counters } from '../machine/policy.js';

/** What the list of a person's actions names for one parked job. */
export interface ActionValues {
  /** The teampack's caps on each loop, which a resume counts from zero again. */
  caps: Counters;
  /** The teampack's budget of one job, which a resume gives afresh. */
  budget: Record<BudgetCap, number>;
  /** The job's page on the dashboard, when the runtime knows its address. */
  jobPage: string | null;
  /** The job's pull request, when it has one. */
  pullRequest: string | null;
  /** The issue the job came from, when it came from one. */
  issue: string | null;
  /** The job's branch, when it has one. */
  branch: string | null;
  /** The repository's auto-merge label, when its repo config was read. */
  autoMergeLabel: string | null;
}

/**
 * What a person can do with a parked job, and what the pipeline does after each action (decided
 * 2026-11-21, DESIGN.md section 14 item 4). The park triage recommends only actions from this list.
 * It states how the runtime behaves, so it lives beside the code that does it, and
 * `test/park/actions.test.ts` checks the two agree: a change to what a park reacts to changes this
 * text in the same commit.
 */
export function personActions(values: ActionValues): string {
  const page = values.jobPage === null ? 'the job\'s page on the AgentsAtWork dashboard' : `the job's page on the dashboard, ${values.jobPage}`;
  const caps = Object.entries(values.caps)
    .map(([name, cap]) => `${name} ${cap}`)
    .join(', ');
  const { job_hours, job_cost_usd, job_tokens, job_turns } = values.budget;
  const where = [values.pullRequest === null ? null : `the pull request, ${values.pullRequest}`, values.issue === null ? null : `the issue, ${values.issue}`].filter((one) => one !== null);
  const sections = [
    '## What a person can do with a parked job',
    'These are the only actions the pipeline reacts to while a job is parked. Recommend nothing else from the pipeline; a check outside it that the evidence calls for (a look at a status page, a call in a sandbox) is allowed.',
    `### Resume\n\nWhere: the Resume button on ${page}, or on the job list. What happens next, in this order:\n\n` +
      `1. Commits a person pushed to the job's branch since the park are taken in, by a fast forward or a merge commit, never a rebase. A deleted branch, uncommitted changes left in the job's worktree, or commits that conflict with the job's own park the job again with that reason.\n` +
      '2. What people wrote on the pull request and on the issue since the park is put before the instructions of the first sessions.\n' +
      '3. A job with no pull request yet goes back to the step it stopped at and does it again. A job with a pull request goes to waiting for its checks, and the pipeline reads the pull request again to see what is due: red checks, a review, a conflict, or the merge.\n' +
      `4. Every loop counts from zero again (the caps are ${caps}), and the job gets a fresh budget: ${job_hours} hours, $${job_cost_usd}, ${job_tokens} tokens, ${job_turns} turns. Each session it runs costs about what this job's earlier sessions of the same kind cost.\n\n` +
      'Resume is refused for two parks while nothing is new since the park: the engineer declined a reviewer\'s finding a second time, and the engineer said a person\'s change request needs a person. A comment by a person, a new commit on the branch, or an edit to the pull request\'s or the issue\'s text lets it through.\n\n' +
      'Resume changes nothing else. It does not raise a cap or the budget, change the spec, or change the repository\'s settings: a park that came from one of these comes back unless a person changes it first.',
    `### Cancel\n\nWhere: the Cancel button on ${page}. Closing the issue the job came from, or closing its pull request, cancels it too. What happens next: the job ends, its open pull request is closed with a note, and its branch is kept, so the work can still be taken up.`,
    `### Write a comment\n\nWhere: ${where.length === 0 ? 'nowhere for this job: it has no pull request and no issue' : where.join(', or ')}. A comment, a review, or a comment on a line of the pull request. What happens next: nothing until Resume; then the first sessions are given it, before their own instructions. The pipeline's own accounts and bots are left out. A hint such as "the test uses the old API" or "the reviewer is right" is the cheapest way to help a parked job.`,
    `### Push commits to the job's branch\n\nWhere: the branch ${values.branch === null ? '(the job has none yet)' : values.branch}, with a normal push, never a force push. Fetch it first: \`git fetch origin\`, then \`git checkout -B <branch> origin/<branch>\`. What happens next: nothing until Resume, which takes the commits in first (see Resume). Rewriting the branch is not supported.`,
    `### Merge the pull request\n\nWhere: ${values.pullRequest ?? 'the pull request, once there is one'}, on GitHub, by a person allowed to. What happens next: the job ends as merged, and its worktree is cleaned up.`,
    `### The auto-merge label\n\nWhere: the label ${values.autoMergeLabel === null ? 'the repository names as its auto-merge label' : `\`${values.autoMergeLabel}\``} on ${values.pullRequest ?? 'the pull request, once there is one'}. What happens next: adding it hands the merge to the pipeline, removing it leaves the merge to people; it is recorded while the job is parked, and acted on after Resume. It does nothing for a job with no pull request.`,
    '### Edit the issue\'s text, or the pull request\'s title and description\n\nWhat happens next: the job keeps the spec it was given when it started, so its work does not change. The edit counts as something new for the two parks Resume is refused on.',
    '### Change the repository\'s settings on GitHub\n\nFor example its branch protection, its required checks, a permission, or a label. What happens next: the job meets the new settings at its next step after Resume.',
  ];
  return sections.join('\n\n');
}
