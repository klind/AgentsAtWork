import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * How the runtime stands with the code host, per account (DESIGN.md section 6, decided 2026-11-21):
 * the rate limit an account is waiting out, the calls that fail for a passing reason and are made
 * again, and how many calls each part of the runtime makes.
 */

/** The code host's two rate limits: the hourly one, and the short secondary one. */
export type RateLimitKind = 'hourly' | 'secondary';

export interface RateLimitWait {
  account: string;
  limit: RateLimitKind;
  until: Date;
}

/**
 * One account's calls: shared by every adapter that uses the account's token, so that a rate limit
 * one of them meets stops the others too. The coder's token serves the forge, the poller, and issue
 * intake; the reviewer's serves approvals.
 */
export class AccountCalls {
  private wait: { limit: RateLimitKind; until: Date } | null = null;
  private counts = new Map<string, number>();

  constructor(
    readonly account: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** The rate limit this account is waiting out, or null when it may call. */
  waiting(): RateLimitWait | null {
    if (this.wait === null) return null;
    if (this.wait.until.getTime() <= this.now().getTime()) {
      this.wait = null;
      return null;
    }
    return { account: this.account, ...this.wait };
  }

  /** A call met a rate limit that lasts until `until`. A later end than the one kept wins. */
  limited(limit: RateLimitKind, until: Date): void {
    if (this.wait === null || until.getTime() > this.wait.until.getTime()) this.wait = { limit, until };
  }

  /** One call made, by the part of the runtime that is running now. */
  count(): void {
    const source = SOURCE.getStore() ?? 'other';
    this.counts.set(source, (this.counts.get(source) ?? 0) + 1);
  }

  /** The calls made since the last time this was asked, by part, and starts counting again. */
  takeCounts(): Record<string, number> {
    const counts = Object.fromEntries([...this.counts.entries()].sort(([a], [b]) => a.localeCompare(b)));
    this.counts = new Map();
    return counts;
  }
}

const SOURCE = new AsyncLocalStorage<string>();

/** Run `work` as `source`: the calls it makes to the code host are counted under that name. */
export function asSource<T>(source: string, work: () => Promise<T>): Promise<T> {
  return SOURCE.run(source, work);
}

/** How long a secondary rate limit is waited out: the code host names no end for it. */
export const SECONDARY_WAIT_MS = 60_000;

/** The words `gh` and git print for a rate limit, the secondary one first since it says "rate limit" too. */
export function rateLimitIn(text: string): RateLimitKind | null {
  if (/secondary rate limit|abuse detection/i.test(text)) return 'secondary';
  if (/rate limit (already )?exceeded/i.test(text)) return 'hourly';
  if (/HTTP 429\b/.test(text)) return 'secondary';
  return null;
}

/**
 * A failure on the code host's side that passes: a server error, a connection or stream cut off, a
 * GraphQL error with no reason, a push refused without a reason. The cases the earlier pipeline met.
 * A refusal for a reason (403, 404, 422, and the like) is not one.
 */
const PASSING = [
  /HTTP 50[0234]\b/,
  /\b(Bad Gateway|Service Unavailable|Gateway Time-?out|Internal Server Error)\b/i,
  /stream error|stream ID \d+/i,
  /connection reset|connection refused|broken pipe/i,
  /unexpected EOF|early EOF|unexpected disconnect|remote end hung up unexpectedly/i,
  /i\/o timeout|TLS handshake timeout|context deadline exceeded/i,
  /Could not resolve host/i,
  /RPC failed/i,
  /Something went wrong while executing your query/i,
  /GraphQL: Something went wrong/i,
  /\[remote rejected\][^\n]*\((failed|internal server error)\)/i,
];

export function passingFailure(text: string): boolean {
  return PASSING.some((pattern) => pattern.test(text));
}

/** The pauses before a call that failed for a passing reason is made again: three more tries in about ten seconds. */
export const RETRY_DELAYS_MS = [1_000, 3_000, 6_000];

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
