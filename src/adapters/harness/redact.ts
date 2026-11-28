/**
 * Hide what looks like a credential. OpenCode puts a failed request's headers in its error text,
 * and a session on this machine printed a provider key that way (2026-11-18). Since 2026-11-21
 * every harness adapter keeps its transcript through here (DESIGN.md section 14, item 5), so a
 * key an agent prints is neither on disk nor on the dashboard. Only text shaped like a credential
 * is caught: a secret of no known shape gets through.
 */
export function redact(text: string): string {
  return text
    .replace(/(Bearer|Basic|token)(\s+)[^\s'"\\]+/gi, '$1$2[redacted]')
    .replace(/\b(sk|pk|rk|ghp|gho|ghs|github_pat|xox[abprs])[-_][A-Za-z0-9_\-]{8,}/g, '[redacted]')
    .replace(/([?&](?:key|api_key|token)=)[^&\s'"\\]+/gi, '$1[redacted]');
}

/**
 * One transcript line with what looks like a credential hidden. A JSON line has each of its text
 * values hidden, and is written back as JSON, so the line still parses and what the runtime reads
 * from it (cost, tokens, turns) is unchanged. A line with nothing to hide is kept byte for byte.
 * Any other line is hidden as text.
 */
export function redactLine(line: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return redact(line);
  }
  if (typeof parsed !== 'object' || parsed === null) return redact(line);
  const hidden = JSON.stringify(hideIn(parsed));
  return hidden === JSON.stringify(parsed) ? line : hidden;
}

function hideIn(value: unknown): unknown {
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map(hideIn);
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, hideIn(inner)]));
  }
  return value;
}
