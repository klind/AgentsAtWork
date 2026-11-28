export const SEVERITIES = ['Critical', 'High', 'Medium', 'Low'] as const;
export type Severity = (typeof SEVERITIES)[number];

/** One thing a reviewer found. The teampack's `fix_severity` says which severities are sent back to be fixed. */
export interface Finding {
  /** Path in the repository. */
  file: string;
  /** Line in the file as it is now, or null for a finding about the file as a whole. */
  line: number | null;
  severity: Severity;
  title: string;
  /** What is wrong, and what a correct fix must achieve. */
  detail: string;
  /** The requirement this finding is about, by its id in the verdict's list: one the reviewer marked missing. */
  requirement?: string;
}

/** What a reviewer says of a finding it raised in an earlier round. */
export type EarlierVerdict = { id: string; status: 'resolved' } | { id: string; status: 'still_open'; detail: string; requirement?: string };

export const REQUIREMENT_STATUSES = ['done', 'missing', 'deferred'] as const;
export type RequirementStatus = (typeof REQUIREMENT_STATUSES)[number];

/**
 * What a reviewer says of one requirement (decided 2026-11-21): one of the plan's numbered items,
 * by its number, or one the reviewer found in the spec that the plan's list leaves out, by an id
 * `S1`, `S2`, and so on, with its text.
 */
export interface RequirementVerdict {
  id: string;
  status: RequirementStatus;
  /** Where it is done, what is missing, or, for a deferred one, the spec's own words that put it off. */
  note: string | null;
  /** The requirement in the reviewer's words, for one the plan's list leaves out. Null for a plan item. */
  text: string | null;
}

/**
 * What one reviewer came to in one round: its word on each earlier finding, what it found new, and
 * how far the work meets each requirement.
 */
export interface Verdict {
  earlier: EarlierVerdict[];
  findings: Finding[];
  requirements: RequirementVerdict[];
}

export class VerdictError extends Error {}

/**
 * Read the verdict a reviewer ends its session with (decided 2026-10-03): one JSON object,
 * `{"earlier": [...], "findings": [...]}`. Finding the object is tolerant, as in the earlier pipeline:
 * text around it and a code fence are allowed, and the last object in the answer is taken. Its
 * shape is not: a finding the code cannot place or grade is refused, never guessed at.
 *
 * `earlierIds` are the ids of the findings the reviewer was shown from the round before (decided
 * 2026-10-12). The verdict must speak to each of them once, and to no other id.
 *
 * `requirementIds` are the numbers of the plan's Requirements (decided 2026-11-21). The verdict
 * must speak to each of them once, and may add requirements of the spec the list leaves out as
 * `S1`, `S2`, and so on. A requirement marked missing must have a finding about it: a new one, or
 * an earlier one the reviewer keeps open, naming it in `requirement`.
 */
export function parseVerdict(answer: string, earlierIds: readonly string[], requirementIds: readonly string[]): Verdict {
  const verdict = lastJsonObject(answer);
  if (verdict === undefined) throw new VerdictError('the answer holds no JSON object');
  if (!Array.isArray(verdict.findings)) throw new VerdictError('the JSON object has no "findings" list');
  if (!Array.isArray(verdict.earlier)) throw new VerdictError('the JSON object has no "earlier" list');
  if (!Array.isArray(verdict.requirements)) throw new VerdictError('the JSON object has no "requirements" list');

  const requirements = verdict.requirements.map((entry: unknown, index: number): RequirementVerdict => {
    const at = `requirements[${index}]`;
    const said = objectAt(entry, at);
    const id = textAt(said, 'id', at).trim();
    const fromSpec = /^S[1-9]\d*$/.test(id);
    if (!fromSpec && !requirementIds.includes(id)) {
      throw new VerdictError(`${at}.id is ${id}, which is neither a number of the plan's Requirements nor an id S1, S2, ... for one the list leaves out`);
    }
    const status = said.status;
    if (!REQUIREMENT_STATUSES.includes(status as RequirementStatus)) throw new VerdictError(`${at}.status must be one of: ${REQUIREMENT_STATUSES.join(', ')}`);
    const note = status === 'deferred' ? textAt(said, 'note', at) : optionalTextAt(said, 'note', at);
    return { id, status: status as RequirementStatus, note, text: fromSpec ? textAt(said, 'text', at) : null };
  });
  for (const id of new Set(requirements.map((requirement) => requirement.id))) {
    const times = requirements.filter((requirement) => requirement.id === id).length;
    if (times > 1) throw new VerdictError(`"requirements" speaks of ${id} ${times} times`);
  }
  for (const id of requirementIds) {
    if (!requirements.some((requirement) => requirement.id === id)) throw new VerdictError(`"requirements" says nothing of the plan's requirement ${id}`);
  }
  const listed = requirements.map((requirement) => requirement.id);
  const requirementAt = (said: Record<string, unknown>, at: string): { requirement?: string } => {
    const requirement = optionalTextAt(said, 'requirement', at)?.trim();
    if (requirement === undefined || requirement === null) return {};
    if (!listed.includes(requirement)) throw new VerdictError(`${at}.requirement is ${requirement}, which is not in your "requirements" list`);
    return { requirement };
  };

  const earlier = verdict.earlier.map((entry: unknown, index: number): EarlierVerdict => {
    const at = `earlier[${index}]`;
    const said = objectAt(entry, at);
    const id = textAt(said, 'id', at);
    if (!earlierIds.includes(id)) throw new VerdictError(`${at}.id is ${id}, which is not an earlier finding you were given`);
    if (said.status === 'resolved') return { id, status: 'resolved' };
    if (said.status === 'still_open') return { id, status: 'still_open', detail: textAt(said, 'detail', at), ...requirementAt(said, at) };
    throw new VerdictError(`${at}.status must be one of: resolved, still_open`);
  });
  for (const id of earlierIds) {
    const times = earlier.filter((entry) => entry.id === id).length;
    if (times === 0) throw new VerdictError(`"earlier" says nothing of ${id}`);
    if (times > 1) throw new VerdictError(`"earlier" speaks of ${id} ${times} times`);
  }

  const findings = verdict.findings.map((entry: unknown, index: number): Finding => {
    const at = `findings[${index}]`;
    const finding = objectAt(entry, at);
    const line = finding.line;
    if (line !== null && !(typeof line === 'number' && Number.isInteger(line) && line >= 1)) {
      throw new VerdictError(`${at}.line must be a line number, or null for the whole file`);
    }
    const severity = finding.severity;
    if (!SEVERITIES.includes(severity as Severity)) throw new VerdictError(`${at}.severity must be one of: ${SEVERITIES.join(', ')}`);
    return {
      file: textAt(finding, 'file', at),
      line,
      severity: severity as Severity,
      title: textAt(finding, 'title', at),
      detail: textAt(finding, 'detail', at),
      ...requirementAt(finding, at),
    };
  });

  // A missing requirement goes back to the engineer through a finding, like any other problem
  // (decided 2026-11-21), so it must have one.
  const about = [...findings.map((finding) => finding.requirement), ...earlier.map((entry) => (entry.status === 'still_open' ? entry.requirement : undefined))];
  for (const requirement of requirements) {
    if (requirement.status === 'missing' && !about.includes(requirement.id)) {
      throw new VerdictError(
        `requirement ${requirement.id} is missing, but no finding names it: add a finding with "requirement": "${requirement.id}", or name it on an earlier finding you keep still_open`,
      );
    }
  }
  return { earlier, findings, requirements };
}

function objectAt(entry: unknown, at: string): Record<string, unknown> {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) throw new VerdictError(`${at} is not an object`);
  return entry as Record<string, unknown>;
}

/** Text that may be left out or null. Empty text counts as left out. */
function optionalTextAt(entry: Record<string, unknown>, key: string, at: string): string | null {
  const value = entry[key];
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new VerdictError(`${at}.${key} must be text`);
  return value.trim() === '' ? null : value;
}

function textAt(entry: Record<string, unknown>, key: string, at: string): string {
  const value = entry[key];
  if (typeof value !== 'string' || value.trim() === '') throw new VerdictError(`${at}.${key} must be text`);
  return value;
}

/** The severities that go back to the engineer: `least` and everything more severe. */
export const fixedSeverities = (least: Severity): Severity[] => SEVERITIES.slice(0, SEVERITIES.indexOf(least) + 1);

/** Whether a finding goes back to be fixed, when `least` is the least severe kind that does. */
export const isFixable = (finding: Pick<Finding, 'severity'>, least: Severity): boolean => fixedSeverities(least).includes(finding.severity);

/** The last top-level `{...}` in the text that parses as JSON. */
export function lastJsonObject(text: string): Record<string, unknown> | undefined {
  for (let end = text.lastIndexOf('}'); end >= 0; end = text.lastIndexOf('}', end - 1)) {
    let depth = 0;
    for (let start = end; start >= 0; start--) {
      if (text[start] === '}') depth++;
      else if (text[start] === '{' && --depth === 0) {
        try {
          const value: unknown = JSON.parse(text.slice(start, end + 1));
          if (typeof value === 'object' && value !== null && !Array.isArray(value)) return value as Record<string, unknown>;
        } catch {
          // Braces inside a string threw the count off, or this is not JSON: try the next candidate.
        }
        break;
      }
    }
  }
  return undefined;
}
