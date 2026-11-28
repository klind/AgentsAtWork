import { detectRateLimit } from '../claude-code/rate-limit.js';

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** "try again in 2 days 3 hours 5 minutes", or any part of it. */
const RELATIVE = /try again in((?:\s*,?\s*(?:and\s+)?\d+\s*(?:days?|hours?|hrs?|minutes?|mins?|seconds?|secs?))+)/i;
const RELATIVE_PART = /(\d+)\s*(d|h|m|s)/gi;

/** "try again at 3:05 PM", or "try again at Nov 19th, 2026 3:05 PM", in the runtime's local time. */
const AT = /try again at\s+(?:([a-z]{3})[a-z]*\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\s+)?(\d{1,2}):(\d{2})\s*([ap]m)?/i;

/**
 * Whether a failed Codex session's text says it hit a rate or usage limit, and when the limit
 * lifts if the text says. Codex says when as a time of day or a span from now ("try again at
 * 3:05 PM", "try again in 2 hours"), not as a timestamp, so `now` anchors it. The wordings live in
 * this one place: a wording the CLI turns out to use is one line here.
 */
export function detectCodexRateLimit(text: string, now: Date): { resetAt?: string } | null {
  const lower = text.toLowerCase();
  const limited = detectRateLimit(text) ?? (lower.includes('429') || lower.includes('too many requests') ? {} : null);
  if (limited === null) return null;
  if (limited.resetAt !== undefined) return limited;

  const relative = RELATIVE.exec(text)?.[1];
  if (relative !== undefined) {
    const unit = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000 } as const;
    let ms = 0;
    for (const [, amount, letter] of relative.matchAll(RELATIVE_PART)) ms += Number(amount) * unit[letter!.toLowerCase() as keyof typeof unit];
    return { resetAt: new Date(now.getTime() + ms).toISOString() };
  }

  const at = AT.exec(text);
  if (at) {
    const [, month, day, year, hour, minute, half] = at;
    let hours = Number(hour) % 12 + (half?.toLowerCase() === 'pm' ? 12 : 0);
    if (half === undefined) hours = Number(hour);
    const when = new Date(now);
    if (month !== undefined) {
      const index = MONTHS.indexOf(month.toLowerCase());
      if (index < 0) return {};
      when.setFullYear(Number(year), index, Number(day));
    }
    when.setHours(hours, Number(minute), 0, 0);
    // A time of day alone that has passed today is tomorrow's.
    if (month === undefined && when.getTime() <= now.getTime()) when.setDate(when.getDate() + 1);
    return { resetAt: when.toISOString() };
  }
  return {};
}
