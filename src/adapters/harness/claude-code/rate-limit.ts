/** Wordings Claude Code is known to use when an account has run into a rate or usage limit. */
const SIGNATURES = ['rate limit', 'rate_limit', 'usage limit', 'usage_limit'];

/** "You've hit your 5-hour limit", and the same for its other windows ("your weekly limit", "your limit"). */
const HIT_LIMIT = /\byou['\u2019]ve hit your (?:[\w-]+ ){0,3}limit\b/i;

/** "resets 6:40pm (UTC)" or "resets 3am (UTC)": a time of day alone, in UTC. */
const RESET_UTC_TIME = /\bresets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*([ap])m\s*\(UTC\)/i;

const RESET_ISO = /resets?(?:\s+at)?\s*:?\s*(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?)/i;

/** "Claude AI usage limit reached|1735689600": seconds when 10 digits, milliseconds when 13. */
const RESET_EPOCH = /\|\s*(\d{10}|\d{13})\b/;

/**
 * Whether a failed session's text says it hit a rate or usage limit, and when the limit lifts if
 * the text says. Ported from the earlier pipeline. The signatures live in this one place: a wording
 * the CLI turns out to use is one line here.
 */
export function detectRateLimit(text: string): { resetAt?: string } | null {
  const lower = text.toLowerCase();
  if (!SIGNATURES.some((signature) => lower.includes(signature)) && !HIT_LIMIT.test(text)) return null;

  const iso = RESET_ISO.exec(text)?.[1];
  if (iso !== undefined && !Number.isNaN(Date.parse(iso))) return { resetAt: new Date(iso).toISOString() };

  const epoch = RESET_EPOCH.exec(text)?.[1];
  if (epoch !== undefined) return { resetAt: new Date(Number(epoch) * (epoch.length === 13 ? 1 : 1000)).toISOString() };

  return {};
}

/**
 * When the limit lifts by a time of day in the text ("resets 6:40pm (UTC)"): the next such time after
 * `now`. Weaker than a timestamp, since a text read after that time gives the next day's, so it is
 * only for a failure that says no better.
 */
export function resetTimeOfDay(text: string, now: Date): string | undefined {
  const match = RESET_UTC_TIME.exec(text);
  if (!match) return undefined;
  const hours = (Number(match[1]) % 12) + (match[3]!.toLowerCase() === 'p' ? 12 : 0);
  const at = new Date(now);
  at.setUTCHours(hours, Number(match[2] ?? 0), 0, 0);
  if (at.getTime() <= now.getTime()) at.setUTCDate(at.getUTCDate() + 1);
  return at.toISOString();
}
