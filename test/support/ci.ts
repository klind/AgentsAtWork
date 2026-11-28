import { ForgeError, type CiJob, type CiReads, type CiRun, type CiRunFilter } from '../../src/adapters/forge/forge.js';

/** What the stand-in for the code host's CI holds. A test may change it between reads. */
export interface CiState {
  runs: CiRun[];
  /** Each attempt's jobs, keyed `<run id>:<attempt>`. */
  jobs: Record<string, CiJob[]>;
  logs?: Record<number, string>;
  commits?: string[];
  contains?: (ancestor: string, commit: string) => boolean;
  /** Runs whose jobs cannot be read. */
  unreadable?: number[];
  /** The merge commit, `merge` when left out; null while the code host names none. */
  mergeCommit?: string | null;
}

/** A stand-in for the code host's CI: runs matched by the filter, each attempt's jobs, logs, and ancestry. */
export function fakeCi(state: CiState): CiReads {
  return {
    mergeCommit: async () => (state.mergeCommit === undefined ? 'merge' : state.mergeCommit),
    commitTimes: async () => state.commits ?? [],
    runs: async (_repo, filter: CiRunFilter) =>
      state.runs
        .filter((one) => (filter.branch === undefined || one.headBranch === filter.branch) && (filter.event === undefined || one.event === filter.event) && (filter.headSha === undefined || one.headSha === filter.headSha) && (filter.since === undefined || one.createdAt >= filter.since))
        .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
        .slice(0, filter.limit),
    jobs: async (_repo, runId, attempt) => {
      if (state.unreadable?.includes(runId)) throw new ForgeError('HTTP 502');
      return state.jobs[`${runId}:${attempt}`] ?? [];
    },
    jobLog: async (_repo, jobId) => state.logs?.[jobId] ?? '',
    contains: async (_repo, ancestor, commit) => state.contains?.(ancestor, commit) ?? ancestor === commit,
  };
}
