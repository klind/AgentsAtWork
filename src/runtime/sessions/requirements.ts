import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SessionRun } from './session.js';

/** The engineer's plan: written by the plan step, or by a greenfield job's foundation pass. */
export const PLAN_FILE = join('.agent', 'plan.md');

/** One numbered item of the plan's Requirements: what the spec asks for, in the engineer's words. */
export interface PlanRequirement {
  /** The item's number as the plan writes it: `1`, `2`, and so on. */
  id: string;
  text: string;
}

/** The plan's Requirements cannot be read. The message says what is wrong. */
export class RequirementsError extends Error {}

const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const ITEM = /^ {0,3}(\d{1,3})[.)]\s+(?:\[[ xX]\]\s+)?(.*\S)\s*$/;

/**
 * The numbered list under the plan's Requirements heading (decided 2026-11-21). The reviewer ticks
 * these items off by number every round, so the numbers stay the same from round to round. The
 * section is the heading whose text starts with "Requirements" and runs to the next heading; an
 * indented line under an item continues it. Anything else is refused, never guessed at: a list of
 * bullets, a heading of another name, or the same number twice.
 */
export function parseRequirements(plan: string): PlanRequirement[] {
  const lines = plan.replace(/\r\n?/g, '\n').split('\n');
  const start = lines.findIndex((line) => {
    const heading = HEADING.exec(line);
    return heading !== null && /^requirements\b/i.test(heading[2]!);
  });
  if (start < 0) throw new RequirementsError('it has no heading named Requirements');

  const items: PlanRequirement[] = [];
  for (const line of lines.slice(start + 1)) {
    if (HEADING.test(line)) break;
    const item = ITEM.exec(line);
    if (item) {
      const id = String(Number(item[1]));
      if (items.some((earlier) => earlier.id === id)) throw new RequirementsError(`its Requirements list has the number ${id} twice`);
      items.push({ id, text: item[2]! });
    } else if (items.length > 0 && /^\s+\S/.test(line)) {
      items.at(-1)!.text += ` ${line.trim()}`;
    }
  }
  if (items.length === 0) throw new RequirementsError('its Requirements section has no numbered list (1. 2. 3.)');
  return items;
}

/** The Requirements of the plan in the worktree. */
export function readRequirements(worktree: string): PlanRequirement[] {
  const file = join(worktree, PLAN_FILE);
  if (!existsSync(file)) throw new RequirementsError(`there is no file at ${PLAN_FILE}`);
  try {
    return parseRequirements(readFileSync(file, 'utf8'));
  } catch (error) {
    if (error instanceof RequirementsError) throw new RequirementsError(`${PLAN_FILE}: ${error.message}`);
    throw error;
  }
}

/**
 * Check the plan's Requirements as soon as the step that writes them ends (decided 2026-11-21).
 * When they cannot be read, the same session is told what is wrong and asked once to fix them,
 * as with an unreadable verdict or slice manifest. `ok` is false when that session failed, and
 * `fault` says why the job parks when the list is still not readable after it.
 */
export async function checkRequirements(worktree: string, askAgain: (prompt: string) => Promise<SessionRun>): Promise<{ ok: true } | { ok: false; fault?: string }> {
  try {
    readRequirements(worktree);
    return { ok: true };
  } catch (error) {
    if (!(error instanceof RequirementsError)) throw error;
    const again =
      `The plan's Requirements cannot be read: ${error.message}. Write them in \`${PLAN_FILE}\` under a heading ` +
      '`## Requirements`, as a numbered list with one requirement per item (`1. ...`, `2. ...`), and change nothing else.';
    const retry = await askAgain(again);
    if (retry.result.isError) return { ok: false };
    try {
      readRequirements(worktree);
      return { ok: true };
    } catch (second) {
      if (!(second instanceof RequirementsError)) throw second;
      return { ok: false, fault: `the plan's Requirements could not be read, twice: ${second.message}` };
    }
  }
}
