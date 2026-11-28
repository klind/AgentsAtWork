/** How the dashboard writes figures and times. */

export function money(value: number | null | undefined): string {
  return typeof value === 'number' ? `$${value.toFixed(2)}` : '';
}

export function time(iso: string | null | undefined): string {
  return iso ? new Date(iso).toLocaleString() : '';
}

export function clock(iso: string | null | undefined): string {
  return iso ? new Date(iso).toLocaleTimeString() : '';
}

export function tokens(count: number): string {
  if (count >= 1e6) return `${(count / 1e6).toFixed(1)}M tokens`;
  if (count >= 1e3) return `${Math.round(count / 1e3)}k tokens`;
  return `${count} tokens`;
}

export function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** How long ago a moment was, in the largest unit that fits: "25 s", "4 min", "3 h", "2 d". */
export function ago(iso: string, now: number = Date.now()): string {
  const seconds = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (seconds < 60) return `${seconds} s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} min`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)} h`;
  return `${Math.round(seconds / 86400)} d`;
}

/** A link only to an address on the web, never to anything a value could smuggle in. */
export function webUrl(href: unknown): string | null {
  return typeof href === 'string' && /^https:\/\//.test(href) ? href : null;
}
