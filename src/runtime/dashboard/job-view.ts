import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import type { HarnessAdapter, TranscriptView } from '../../adapters/harness/harness.js';
import { git, GitError } from '../git.js';
import type { Job, JobStore, LedgerEntry } from '../store/job-store.js';
import { clonePath } from '../worktree/worktrees.js';

/** What the job page reads beside the store (DESIGN.md section 14, item 5). */
export interface JobViewDeps {
  store: JobStore;
  runtimeRoot: string;
  harnesses: Readonly<Record<string, HarnessAdapter>>;
}

/** One review round as the ledger keeps it: the commit it saw, what each reviewer found and said. */
export interface ReviewRoundRecord {
  round: number;
  at: string;
  /** The commit the round reviewed. */
  head: string;
  findings: Record<string, unknown[]>;
  earlier: Record<string, unknown[]>;
  /** The plan's Requirements as they stood; null for a round reviewed before they were kept. */
  plan: unknown[] | null;
  requirements: Record<string, unknown[]> | null;
}

/** A diff as the page shows it: a round's, or the current code's. */
export interface DiffView {
  /** Whether the code is still there to show. */
  kept: boolean;
  /** Why it is not, when it is not. */
  why?: string;
  diff: string;
  /** The diff was cut at the size the page shows. */
  truncated: boolean;
  /** For "Now": files the agent made and has not committed yet, which a diff does not show. */
  untracked: string[];
}

const MAX_DIFF_BYTES = 2 * 1024 * 1024;

/** Every review round of the job, oldest first, from its ledger. */
export function reviewRounds(ledger: readonly LedgerEntry[]): ReviewRoundRecord[] {
  return ledger
    .filter((entry) => entry.kind === 'EffectExecuted' && entry.detail.kind === 'review' && typeof entry.detail.round === 'number' && typeof entry.detail.reviewed === 'string')
    .map((entry) => ({
      round: entry.detail.round as number,
      at: entry.at,
      head: entry.detail.reviewed as string,
      findings: (entry.detail.findings ?? {}) as Record<string, unknown[]>,
      earlier: (entry.detail.earlier ?? {}) as Record<string, unknown[]>,
      plan: Array.isArray(entry.detail.plan) ? entry.detail.plan : null,
      requirements: (entry.detail.requirements ?? null) as Record<string, unknown[]> | null,
    }));
}

/**
 * The code a round saw, or the code as it is now (decided 2026-11-21), against where the job's
 * branch left its base. A round's commit is read from the job's worktree while it is there, then
 * from the clone; a merged job's round commits are pruned by git after about two weeks, and then
 * the page says so. "Now" is the worktree as it is, uncommitted changes included, and only while
 * the worktree is there.
 */
export async function diffOf(deps: JobViewDeps, job: Job, which: number | 'now'): Promise<DiffView> {
  const gone = (why: string): DiffView => ({ kept: false, why, diff: '', truncated: false, untracked: [] });
  const base = baseBranchOf(deps.runtimeRoot, job);
  if (base === null) return gone('the job has no repo config kept with a base branch, so what it changed is not known; its worktree was never prepared');
  const worktree = job.worktreePath !== null && existsSync(job.worktreePath) ? job.worktreePath : null;
  const baseRef = `refs/remotes/origin/${base}`;

  try {
    if (which === 'now') {
      if (worktree === null) return gone('the job has ended and its worktree is removed; its code is on its branch or its pull request');
      const fork = (await git(worktree, ['merge-base', baseRef, 'HEAD'])).trim();
      const diff = await git(worktree, ['diff', '--no-color', '--no-ext-diff', fork]);
      const untracked = (await git(worktree, ['ls-files', '--others', '--exclude-standard'])).split('\n').filter((file) => file !== '');
      return { kept: true, ...cut(diff), untracked };
    }

    const round = reviewRounds(await deps.store.ledger(job.id)).find((record) => record.round === which);
    if (!round) return gone(`the job has no review round ${which}`);
    const where = worktree ?? clonePath(deps.runtimeRoot, job.repo);
    if (!existsSync(where)) return gone('neither the worktree nor the clone of the repository is there');
    if (!(await present(where, round.head))) return gone(`the code round ${which} saw (${round.head.slice(0, 12)}) is no longer kept: git removes a merged job's commits after a while`);
    const fork = (await git(where, ['merge-base', baseRef, round.head])).trim();
    return { kept: true, ...cut(await git(where, ['diff', '--no-color', '--no-ext-diff', fork, round.head])), untracked: [] };
  } catch (error) {
    if (error instanceof GitError) return gone(error.message);
    throw error;
  }
}

/** A session's transcript as the page shows it, read by the adapter of the harness that ran it. */
export function transcriptOf(deps: JobViewDeps, job: Job, transcriptPath: string, harness: string): TranscriptView | { missing: string } {
  const adapter = deps.harnesses[harness];
  if (!adapter) return { missing: `no harness adapter named ${harness} is registered` };
  let text: string;
  try {
    text = readFileSync(transcriptPath, 'utf8');
  } catch {
    return { missing: `the transcript is not at ${transcriptPath}` };
  }
  return adapter.view(text, job.worktreePath);
}

/**
 * The base branch the job runs against, from the repo config kept in its folder, archived or not.
 * Only `base_branch` is read: a job that ended long ago kept a config from before later settings
 * became required, which the full check would refuse, and the page needs nothing else from it.
 */
function baseBranchOf(runtimeRoot: string, job: Job): string | null {
  for (const dir of [join(runtimeRoot, 'jobs', job.name), join(runtimeRoot, 'jobs', 'archive', job.name)]) {
    const file = join(dir, 'repo-config.yml');
    if (!existsSync(file)) continue;
    const kept: unknown = parseYaml(readFileSync(file, 'utf8'));
    const base = typeof kept === 'object' && kept !== null ? (kept as Record<string, unknown>).base_branch : undefined;
    return typeof base === 'string' && base !== '' ? base : null;
  }
  return null;
}

async function present(cwd: string, commit: string): Promise<boolean> {
  try {
    await git(cwd, ['cat-file', '-e', `${commit}^{commit}`]);
    return true;
  } catch (error) {
    if (error instanceof GitError) return false;
    throw error;
  }
}

function cut(diff: string): { diff: string; truncated: boolean } {
  if (Buffer.byteLength(diff) <= MAX_DIFF_BYTES) return { diff, truncated: false };
  const head = Buffer.from(diff).subarray(0, MAX_DIFF_BYTES).toString('utf8');
  return { diff: head.slice(0, head.lastIndexOf('\n') + 1), truncated: true };
}
