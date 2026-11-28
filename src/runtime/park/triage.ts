import { renderPrompt } from '../teampack/prompts.js';
import { runSession, type SessionRun, type SessionSetup } from '../sessions/session.js';

/**
 * The park triage (DESIGN.md section 14 item 4, decided 2026-11-21): a short read-only session at a
 * park turns the reason into an explanation a person who does not know the pipeline can follow. It
 * answers with one JSON object in a fixed shape, which the runtime checks and lays out the same way
 * in the notification, on the issue, and on the job's page.
 */

export const STEP_KINDS = ['check', 'option', 'step', 'resume'] as const;
export type StepKind = (typeof STEP_KINDS)[number];

export interface TriageLink {
  label: string;
  url: string;
}

export interface TriageStep {
  /** `check`: something to look at first; `option`: one of several ways out; `step`: an action in order; `resume`: what Resume does next and costs, always last. */
  kind: StepKind;
  title: string;
  /** What to do and why, without the commands. */
  text: string;
  /** On an option only: the one way out recommended. */
  recommended?: true;
  /** Shell commands exactly as a person types them. */
  commands?: string[];
  links?: TriageLink[];
}

export interface Triage {
  /** One line: the short way out. */
  headline: string;
  /** One to three sentences on what happened, for someone who has never seen the pipeline. */
  summary: string;
  steps: TriageStep[];
}

export class TriageError extends Error {}

const HEADLINE_MAX = 160;
const SUMMARY_MAX = 1200;
const TEXT_MAX = 4000;
const STEPS_MAX = 12;

/**
 * Read the triage's final answer: one JSON object in the fixed shape, optionally in a ```json
 * fence. Every rule of the shape is checked, so what reaches a person is always laid out the same
 * way: steps there are, the last one says what Resume does, and of several ways out exactly one is
 * recommended.
 */
export function parseTriage(answer: string): Triage {
  const json = /```(?:json)?\s*\n([\s\S]*?)\n```/.exec(answer)?.[1] ?? answer;
  let value: unknown;
  try {
    value = JSON.parse(json.trim());
  } catch {
    throw new TriageError('the answer is not one JSON object');
  }
  if (!isObject(value)) throw new TriageError('the answer is not one JSON object');

  const headline = textAt(value, 'headline', 'the answer', HEADLINE_MAX);
  if (headline.includes('\n')) throw new TriageError('"headline" must be one line');
  const summary = textAt(value, 'summary', 'the answer', SUMMARY_MAX);
  if (!Array.isArray(value.steps) || value.steps.length === 0) throw new TriageError('"steps" must be a list of at least one step');
  if (value.steps.length > STEPS_MAX) throw new TriageError(`"steps" has ${value.steps.length} steps; at most ${STEPS_MAX}`);

  const steps = value.steps.map((raw, index) => step(raw, index + 1));
  const resumes = steps.filter((one) => one.kind === 'resume').length;
  if (resumes !== 1 || steps.at(-1)!.kind !== 'resume') throw new TriageError('the last step, and only the last, must be of kind "resume": what Resume does next and what it costs');
  const options = steps.filter((one) => one.kind === 'option');
  if (options.length === 1) throw new TriageError('a single "option" is no choice: make it a "step", or give the other ways out');
  if (options.length > 1 && options.filter((one) => one.recommended).length !== 1) throw new TriageError('of the "option" steps, exactly one must have "recommended": true');
  return { headline, summary, steps };
}

function step(raw: unknown, number: number): TriageStep {
  const where = `step ${number}`;
  if (!isObject(raw)) throw new TriageError(`${where} is not an object`);
  const kind = raw.kind;
  if (typeof kind !== 'string' || !(STEP_KINDS as readonly string[]).includes(kind)) throw new TriageError(`${where} has "kind" ${JSON.stringify(kind)}; it must be one of ${STEP_KINDS.join(', ')}`);
  const result: TriageStep = { kind: kind as StepKind, title: textAt(raw, 'title', where, HEADLINE_MAX), text: textAt(raw, 'text', where, TEXT_MAX) };
  if (raw.recommended !== undefined && raw.recommended !== false) {
    if (raw.recommended !== true) throw new TriageError(`${where}: "recommended" must be true or left out`);
    if (kind !== 'option') throw new TriageError(`${where}: only an "option" can be recommended`);
    result.recommended = true;
  }
  if (raw.commands !== undefined) {
    if (!Array.isArray(raw.commands) || raw.commands.some((one) => typeof one !== 'string' || one.trim() === '' || one.includes('\n'))) {
      throw new TriageError(`${where}: "commands" must be a list of one-line commands`);
    }
    if (raw.commands.length > 0) result.commands = raw.commands.map((one: string) => one.trim());
  }
  if (raw.links !== undefined) {
    if (!Array.isArray(raw.links)) throw new TriageError(`${where}: "links" must be a list`);
    const links = raw.links.map((link, index) => {
      if (!isObject(link)) throw new TriageError(`${where}, link ${index + 1} is not an object`);
      const label = textAt(link, 'label', `${where}, link ${index + 1}`, HEADLINE_MAX);
      const url = textAt(link, 'url', `${where}, link ${index + 1}`, 2000);
      if (!/^https?:\/\/\S+$/.test(url)) throw new TriageError(`${where}, link ${index + 1}: "url" must be an http or https address`);
      return { label, url };
    });
    if (links.length > 0) result.links = links;
  }
  return result;
}

function textAt(value: Record<string, unknown>, key: string, where: string, max: number): string {
  const text = value[key];
  if (typeof text !== 'string' || text.trim() === '') throw new TriageError(`${where} has no "${key}" text`);
  if (text.length > max) throw new TriageError(`${where}: "${key}" is ${text.length} characters long; at most ${max}`);
  return text.trim();
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Where a triage is laid out: GitHub's markdown, or Slack's own. */
export type TriageFormat = 'markdown' | 'slack';

/** The triage laid out as text, the same shape everywhere. */
export function triageText(triage: Triage, format: TriageFormat): string {
  const bold = (text: string) => (format === 'slack' ? `*${text}*` : `**${text}**`);
  const link = ({ label, url }: TriageLink) => (format === 'slack' ? `<${url}|${label}>` : `[${label}](${url})`);
  const lines = [bold(triage.headline), '', triage.summary, ''];
  triage.steps.forEach((one, index) => {
    const lead = one.kind === 'option' ? (one.recommended ? 'Recommended: ' : 'Or: ') : one.kind === 'check' ? 'Check: ' : '';
    lines.push(`${index + 1}. ${lead}${bold(one.title)}. ${one.text}`);
    if (one.commands) lines.push('', '```', ...one.commands, '```');
    if (one.links) lines.push(`   ${one.links.map(link).join(' · ')}`);
  });
  return lines.join('\n');
}

/** What the triage prompt is given, besides what every prompt gets. */
export interface TriageValues {
  job: string;
  branch: string;
  spec: string;
  reason: string;
  history: string;
  sessions: string;
  transcripts_dir: string;
  links: string;
  pull_request: string;
  person_actions: string;
}

export interface TriageRequest extends SessionSetup {
  roleName: string;
  values: TriageValues;
}

export type TriageOutcome = { sessions: SessionRun[]; triage: Triage } | { sessions: SessionRun[]; failure: string };

/**
 * Run the triage: one session, read-only, with the web (decided 2026-11-21). An answer that cannot
 * be read is asked for once more in the same session. Any failure is said in words and never thrown
 * as the job's: the job is parked already, and the person is told of the park either way.
 */
export async function runTriage(request: TriageRequest, signal?: AbortSignal): Promise<TriageOutcome> {
  const sessions: SessionRun[] = [];
  const failed = (run: SessionRun) => {
    const said = run.result.resultText.trim().split('\n')[0] ?? '';
    return `the triage session failed (${run.result.errorKind ?? 'other'})${said === '' ? '' : `: ${said.slice(0, 300)}`}`;
  };
  try {
    const prompt = renderPrompt('triage', request.teampack.prompts.triage, request.values);
    let run = await runSession(request, { label: 'triage', roleName: request.roleName, prompt, web: true }, signal);
    sessions.push(run);
    if (run.result.isError) return { sessions, failure: failed(run) };
    try {
      return { sessions, triage: parseTriage(run.result.resultText) };
    } catch (error) {
      if (!(error instanceof TriageError)) throw error;
      const again = `Your last answer could not be read: ${error.message}. Answer again with exactly one JSON object in the shape you were given, and nothing else.`;
      run = await runSession(request, { label: 'triage-retry', roleName: request.roleName, prompt: again, resumeSessionId: run.result.sessionId, web: true }, signal);
      sessions.push(run);
      if (run.result.isError) return { sessions, failure: failed(run) };
      try {
        return { sessions, triage: parseTriage(run.result.resultText) };
      } catch (second) {
        if (!(second instanceof TriageError)) throw second;
        return { sessions, failure: `the triage's answer could not be read, twice: ${second.message}` };
      }
    }
  } catch (error) {
    return { sessions, failure: `the triage session could not run: ${error instanceof Error ? error.message : String(error)}` };
  }
}
