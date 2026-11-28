/** Wordings Claude Code is known to use when an account has run into a rate or usage limit. */
const SIGNATURES = ['rate limit', 'rate_limit', 'usage limit', 'usage_limit'];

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
  if (!SIGNATURES.some((signature) => lower.includes(signature))) return null;

  const iso = RESET_ISO.exec(text)?.[1];
  if (iso !== undefined && !Number.isNaN(Date.parse(iso))) return { resetAt: new Date(iso).toISOString() };

  const epoch = RESET_EPOCH.exec(text)?.[1];
  if (epoch !== undefined) return { resetAt: new Date(Number(epoch) * (epoch.length === 13 ? 1 : 1000)).toISOString() };

  return {};
}
