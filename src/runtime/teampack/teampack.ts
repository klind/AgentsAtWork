import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseAgent, type Agent } from './agent.js';
import { SEVERITIES, type Severity } from '../sessions/verdict.js';
import { LEARNING_PROMPTS, PHASE_PROMPTS, missingPlaceholders, unknownPlaceholders, type PhasePrompt } from './prompts.js';
import { ConfigError, Reader, readFrontMatter, type Section } from '../config/reader.js';
import { PHASES, type Phase } from '../machine/effects.js';
import type { BudgetCap } from '../machine/events.js';
import { COUNTERS, type Counters, type Policy } from '../machine/policy.js';

/** The teampack of DESIGN.md section 7, validated. */
export interface Teampack {
  /** The teampack folder, and the `teampack.yaml` in it. */
  dir: string;
  file: string;
  name: string;
  version: number;
  roles: Record<string, Role>;
  /** Roles that run in the review loop. */
  reviewers: string[];
  /**
   * The least severe kind of finding that goes back to the engineer to be fixed (decided
   * 2026-10-04). `Low` sends every finding back; `High` only the Critical and High ones.
   */
  fixSeverity: Severity;
  /** Which role runs which phase. Every phase is mapped. */
  phases: Record<Phase, string>;
  /** Overrides of the phase map by changed path, first match wins. */
  routes: Route[];
  /** The loop caps and the coverage gate switch, as the state machine takes them. */
  policy: Policy;
  /** The job-wide ceilings (safety invariant 8). */
  budget: Record<BudgetCap, number>;
  /** The task prompts, each from `prompts/phases/<name>.md`, placeholders not yet filled. */
  prompts: Record<PhasePrompt, string>;
  /**
   * How the engineer runs the tests in its session (decided 2026-11-22), in the teampack's words, from
   * `prompts/test_runs/`: `scoped` for a repository whose `.agentsatwork.yml` says
   * `whole_suite_in_session: false`, `wholeSuite` for one that says true. The runtime gives the
   * engineer's prompts the one the repository chose, as `{{test_runs}}`.
   */
  testRuns: { scoped: string; wholeSuite: string };
  coverageTarget: number;
  /** Every skill a role lists, from `skills/<name>/SKILL.md`, by name. */
  skills: Record<string, Skill>;
  /**
   * The teampack learning job's prompt, `prompts/phases/learn.md`, placeholders not yet filled
   * (DESIGN.md section 14, item 11, decision (f)). There when the file is; required, with a
   * read-only `learner` role, when the runtime config names a `teampack_repo`.
   */
  learn?: string;
}

/** How a teampack is read: what the runtime config asks of it. */
export interface TeampackOptions {
  /**
   * The runtime config names a `teampack_repo`, so the teampack learning job may run: a `learner`
   * role and `prompts/phases/learn.md` are required (DESIGN.md section 14, item 11).
   */
  learning?: boolean;
}

/** The role the teampack learning job's session runs on. */
export const LEARNER_ROLE = 'learner';

/** The role the spec review at intake runs on (DESIGN.md section 14, item 12). Required, and read-only. */
export const SPEC_REVIEWER_ROLE = 'spec-reviewer';

/** The role the dashboard's interviews run on (DESIGN.md section 14, item 122). */
export const INTERVIEWER_ROLE = 'interviewer';

export interface Skill {
  /** The one line that tells an agent when the skill applies. */
  description: string;
}

export interface Role {
  harness: string;
  model: string;
  /**
   * How hard the model thinks, handed to the agent tool exactly as written (decided 2026-12-09):
   * absent when the role sets none, so the tool uses its own default. The runtime keeps no list of
   * valid values; a value the tool refuses fails the session with the tool's own message.
   */
  effort?: string;
  maxTurns: number;
  timeoutMin: number;
  skills: string[];
  /** The agent definition, `agents/<role>.md`, and what it says. */
  agentFile: string;
  description: string;
  /** From the agent file, the only place it is written (decided 2026-10-03). */
  readOnly: boolean;
  prompt: string;
}

/** Reads a file of the teampack, or answers undefined when there is none. */
export type ReadTeampackFile = (path: string) => string | undefined;

function readIfThere(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

export interface Route {
  paths: string[];
  role: string;
  phases: Phase[];
}

const BUDGET_CAPS: readonly BudgetCap[] = ['job_hours', 'job_cost_usd', 'job_tokens', 'job_turns'];

const TOP_LEVEL = ['name', 'version', 'roles', 'reviewers', 'fix_severity', 'phases', 'routes', 'caps', 'coverage_target', 'coverage_gate'] as const;

/**
 * Validate the text of a `teampack.yaml`, as strictly as the runtime config: every key must be written
 * (decided 2026-10-03), so no cap, no phase, and no switch has a value hidden in code, and every
 * problem is reported at once, those of the agent files included. `read` reads a file of the teampack.
 */
export function parseTeampack(text: string, dir: string, read: ReadTeampackFile = readIfThere, options: TeampackOptions = {}): Teampack {
  const file = join(dir, 'teampack.yaml');
  const reader = new Reader(text);
  const root = reader.root;
  if (!root) throw new ConfigError(file, reader.problems);

  // The values after `??` are never used: a missing or wrong key is a reported problem, and any
  // problem throws below. They only let validation carry on and report everything at once.
  root.must(...TOP_LEVEL);
  const skillMap: Teampack['skills'] = {};
  const roleMap = roles(root, dir, read, skillMap);
  const known = (section: Section, key: string, role: string | undefined): string => {
    if (role !== undefined && !Object.hasOwn(roleMap, role)) section.problem(key, `no role named ${role} under roles`);
    return role ?? '';
  };

  const reviewers = root.stringList('reviewers') ?? [];
  for (const reviewer of reviewers) known(root, 'reviewers', reviewer);
  if (root.has('reviewers') && reviewers.length === 0) root.problem('reviewers', 'list at least one role');

  const phaseMap = phases(root, known);
  // The triage only reads (decided 2026-11-21): a role that may change files is refused for it.
  const triageRole = roleMap[phaseMap.triage];
  if (triageRole !== undefined && !triageRole.readOnly) {
    root.section('phases')?.problem('triage', `role ${phaseMap.triage} may change files; the triage must be given to a role whose agent file says read_only: true`);
  }
  // The dashboard's interviews run on this role (DESIGN.md section 14, item 122, decisions (r) and
  // (aa)): a teampack without it has interviews off, and one with it may not make it read-only,
  // since it writes the TRD.
  const interviewer = roleMap[INTERVIEWER_ROLE];
  if (interviewer !== undefined && interviewer.readOnly) {
    root.section('roles')?.problem(INTERVIEWER_ROLE, `is read-only; the ${INTERVIEWER_ROLE} writes the TRD, so its agent file must say read_only: false`);
  }
  // Every issue is reviewed by this role before it becomes a job (DESIGN.md section 14, item 12):
  // it must be there, and it only reads.
  const specReviewer = roleMap[SPEC_REVIEWER_ROLE];
  if (root.has('roles') && specReviewer === undefined) {
    root.problem('roles', `no ${SPEC_REVIEWER_ROLE} role; every issue is reviewed by it before it becomes a job, so the teampack needs a read-only ${SPEC_REVIEWER_ROLE} role and agents/${SPEC_REVIEWER_ROLE}.md`);
  }
  if (specReviewer !== undefined && !specReviewer.readOnly) {
    root.section('roles')?.problem(SPEC_REVIEWER_ROLE, `may change files; the ${SPEC_REVIEWER_ROLE} only reads, so its agent file must say read_only: true`);
  }
  const routeList = routes(root, known);
  const { counters, budget } = caps(root);
  const learn = learning(root, reader, dir, read, roleMap, options.learning === true);

  const teampack: Teampack = {
    dir,
    file,
    name: root.string('name') ?? '',
    version: root.integer('version', { min: 1 }) ?? 1,
    roles: roleMap,
    reviewers,
    phases: phaseMap,
    routes: routeList,
    policy: { caps: counters, coverageGate: coverageGate(root) },
    budget,
    prompts: prompts(reader, dir, read),
    testRuns: testRuns(reader, dir, read),
    fixSeverity: root.oneOf('fix_severity', SEVERITIES) ?? 'Low',
    coverageTarget: root.integer('coverage_target', { min: 0 }) ?? 0,
    skills: skillMap,
    ...(learn !== undefined ? { learn } : {}),
  };
  if (teampack.coverageTarget > 100) root.problem('coverage_target', 'must be at most 100');

  root.done(TOP_LEVEL);
  if (reader.problems.length > 0) throw new ConfigError(file, reader.problems);
  return teampack;
}

const REQUIRED_ROLE_KEYS = ['harness', 'model', 'max_turns', 'timeout_min', 'skills'] as const;
/** `effort` is the one role key that may be left out (decided 2026-12-09). */
const ROLE_KEYS = [...REQUIRED_ROLE_KEYS, 'effort'] as const;

function roles(root: Section, dir: string, read: ReadTeampackFile, skillMap: Teampack['skills']): Teampack['roles'] {
  const result: Teampack['roles'] = {};
  const section = root.section('roles');
  if (!section) return result;
  if (section.keys().length === 0) root.problem('roles', 'define at least one role');

  for (const name of section.keys()) {
    const role = section.section(name);
    if (!role) continue;
    role.must(...REQUIRED_ROLE_KEYS);
    const skills = role.stringList('skills') ?? [];
    for (const skill of skills) {
      if (Object.hasOwn(skillMap, skill)) continue;
      const found = readSkill(dir, skill, read);
      if (typeof found === 'string') role.problem('skills', found);
      else skillMap[skill] = found;
    }
    const agentFile = join(dir, 'agents', `${name}.md`);
    // One place holds it (decided 2026-10-03), and it is not this file.
    if (role.has('read_only')) {
      role.problem('read_only', `is not a teampack.yaml setting: it is written in the agent file, ${agentFile}`);
      role.boolean('read_only');
    }
    const effort = roleEffort(role);

    result[name] = {
      harness: role.string('harness') ?? '',
      model: role.string('model') ?? '',
      ...(effort !== undefined ? { effort } : {}),
      maxTurns: role.integer('max_turns', { min: 1 }) ?? 1,
      timeoutMin: role.integer('timeout_min', { min: 1 }) ?? 1,
      skills,
      agentFile,
      ...agent(section, name, agentFile, read),
    };
    role.done(ROLE_KEYS);
  }
  return result;
}

/** A role's effort, when it sets one: any text that is not empty, kept as written. */
function roleEffort(role: Section): string | undefined {
  if (!role.has('effort')) return undefined;
  const effort = role.string('effort');
  if (effort !== undefined && effort.trim() === '') role.problem('effort', 'must not be empty');
  return effort;
}

const SKILL_KEYS = ['name', 'description'] as const;

/**
 * Read `skills/<name>/SKILL.md`: front matter with the skill's name, which must be its folder's,
 * and a one-line description, then the instructions. Answers what is wrong, as one line, if
 * anything is.
 */
function readSkill(dir: string, name: string, read: ReadTeampackFile): Skill | string {
  const file = join(dir, 'skills', name, 'SKILL.md');
  const text = read(file);
  if (text === undefined) return `no skill file at ${file}`;
  try {
    const { reader, root, body } = readFrontMatter(text, file);
    root.must(...SKILL_KEYS);
    const named = root.string('name');
    if (named !== undefined && named !== name) root.problem('name', `expected ${name}, the folder the skill is in`);
    const description = root.string('description') ?? '';
    if (root.has('description') && description.trim() === '') root.problem('description', 'must not be empty');
    root.done(SKILL_KEYS);
    if (body === '') reader.report('(body)', 'the skill has no instructions after the front matter');
    if (reader.problems.length > 0) throw new ConfigError(file, reader.problems);
    return { description: description.trim() };
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    return `${file}: ${error.problems.map((problem) => `${problem.path}: ${problem.message}`).join('; ')}`;
  }
}

/** Read the role's agent file. Its problems are reported with the teampack's, each naming the file. */
function agent(section: Section, name: string, agentFile: string, read: ReadTeampackFile): Agent {
  // Never used: any problem throws once the whole teampack has been checked.
  const none: Agent = { description: '', readOnly: true, prompt: '' };
  const text = read(agentFile);
  if (text === undefined) {
    section.problem(name, `no agent file at ${agentFile}`);
    return none;
  }
  try {
    return parseAgent(text, agentFile, name);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    for (const problem of error.problems) section.problem(name, `${agentFile}: ${problem.path}: ${problem.message}`);
    return none;
  }
}

/** Every task prompt the runtime runs must be in the teampack, and may use only placeholders the runtime fills. */
function prompts(reader: Reader, dir: string, read: ReadTeampackFile): Teampack['prompts'] {
  const result = {} as Teampack['prompts'];
  for (const name of Object.keys(PHASE_PROMPTS) as PhasePrompt[]) {
    const file = join(dir, 'prompts', 'phases', `${name}.md`);
    const text = read(file);
    if (text === undefined) reader.report('(prompts)', `no prompt file at ${file}`);
    else if (text.trim() === '') reader.report('(prompts)', `${file} is empty`);
    else {
      for (const placeholder of unknownPlaceholders(name, text)) {
        reader.report('(prompts)', `${file} uses {{${placeholder}}}, which the ${name} prompt is not given. It is given: ${PHASE_PROMPTS[name].join(', ')}`);
      }
      for (const placeholder of missingPlaceholders(name, text)) {
        reader.report('(prompts)', `${file} does not use {{${placeholder}}}, which the ${name} prompt must hand to the agent`);
      }
    }
    result[name] = text ?? '';
  }
  return result;
}

/**
 * The teampack learning job's role and prompt (DESIGN.md section 14, item 11, decisions (f) and
 * the `learner` role): required when `required`, that is when the runtime config names a
 * `teampack_repo`; otherwise either may be left out, and what is there is checked all the same.
 * The learner only reads, like the triage: the runtime writes the proposed rules itself.
 */
function learning(root: Section, reader: Reader, dir: string, read: ReadTeampackFile, roleMap: Teampack['roles'], required: boolean): string | undefined {
  const role = roleMap[LEARNER_ROLE];
  if (role === undefined && required) {
    root.problem('roles', `no ${LEARNER_ROLE} role; the runtime config names a teampack_repo, so the teampack learning job needs a read-only ${LEARNER_ROLE} role and agents/${LEARNER_ROLE}.md`);
  }
  if (role !== undefined && !role.readOnly) {
    root.section('roles')?.problem(LEARNER_ROLE, `may change files; the ${LEARNER_ROLE} only reads, so its agent file must say read_only: true`);
  }
  const file = join(dir, 'prompts', 'phases', 'learn.md');
  const text = read(file);
  if (text === undefined) {
    if (required) reader.report('(prompts)', `no prompt file at ${file}; the runtime config names a teampack_repo, so the teampack learning job needs it`);
    return undefined;
  }
  if (text.trim() === '') {
    reader.report('(prompts)', `${file} is empty`);
    return text;
  }
  for (const placeholder of unknownPlaceholders('learn', text)) {
    reader.report('(prompts)', `${file} uses {{${placeholder}}}, which the learn prompt is not given. It is given: ${LEARNING_PROMPTS.learn.join(', ')}`);
  }
  for (const placeholder of missingPlaceholders('learn', text)) {
    reader.report('(prompts)', `${file} does not use {{${placeholder}}}, which the learn prompt must hand to the agent`);
  }
  return text;
}

/**
 * The two texts of how the engineer runs the tests, both required, since every repository chooses
 * one of them. They are put into prompts as they are, so a placeholder in them would reach the agent
 * unfilled, and is refused.
 */
function testRuns(reader: Reader, dir: string, read: ReadTeampackFile): Teampack['testRuns'] {
  const one = (name: string): string => {
    const file = join(dir, 'prompts', 'test_runs', `${name}.md`);
    const text = read(file);
    if (text === undefined) reader.report('(prompts)', `no text of how the engineer runs the tests at ${file}`);
    else if (text.trim() === '') reader.report('(prompts)', `${file} is empty`);
    else if (/\{\{/.test(text)) reader.report('(prompts)', `${file} uses a placeholder, and nothing is filled into this text`);
    return text?.trim() ?? '';
  };
  return { scoped: one('scoped'), wholeSuite: one('whole_suite') };
}

type Known = (section: Section, key: string, role: string | undefined) => string;

/** Every phase must be mapped, to a role the teampack defines. There is no fallback role. */
function phases(root: Section, known: Known): Teampack['phases'] {
  const section = root.section('phases');
  const result = {} as Teampack['phases'];
  if (!section) return result;
  section.must(...PHASES);
  for (const phase of PHASES) result[phase] = known(section, phase, section.string(phase));
  section.done(PHASES);
  return result;
}

function routes(root: Section, known: Known): Route[] {
  return (root.sections('routes') ?? []).map((route) => {
    route.must('paths', 'role', 'phases');
    const paths = route.stringList('paths') ?? [];
    if (route.has('paths') && paths.length === 0) route.problem('paths', 'list at least one path pattern');

    const listed = route.stringList('phases') ?? [];
    if (route.has('phases') && listed.length === 0) route.problem('phases', 'list at least one phase');
    for (const phase of listed) {
      if (!(PHASES as readonly string[]).includes(phase)) route.problem('phases', `no phase named ${phase}`);
      else if (phase === 'triage') route.problem('phases', 'the triage is not routed by path: it explains a park, not a change');
    }

    const role = known(route, 'role', route.string('role'));
    route.done(['paths', 'role', 'phases']);
    return { paths, role, phases: listed as Phase[] };
  });
}

/** All fifteen caps: the eleven loop counters the machine owns and the four job-wide ceilings. */
function caps(root: Section): { counters: Counters; budget: Teampack['budget'] } {
  const counters = {} as Counters;
  const budget = {} as Teampack['budget'];
  const section = root.section('caps');
  if (!section) return { counters, budget };
  section.must(...COUNTERS, ...BUDGET_CAPS);
  for (const counter of COUNTERS) counters[counter] = section.integer(counter, { min: 0 }) ?? 0;
  for (const cap of BUDGET_CAPS) {
    // Dollars and hours may be fractions; tokens and turns are counted.
    const whole = cap === 'job_tokens' || cap === 'job_turns';
    budget[cap] = (whole ? section.integer(cap, { min: 1 }) : section.number(cap, { above: 0 })) ?? 0;
  }
  section.done([...COUNTERS, ...BUDGET_CAPS]);
  return { counters, budget };
}

function coverageGate(root: Section): Policy['coverageGate'] {
  const section = root.section('coverage_gate');
  if (!section) return { greenfield: false, brownfield: false };
  section.must('greenfield', 'brownfield');
  const result = { greenfield: section.boolean('greenfield') ?? false, brownfield: section.boolean('brownfield') ?? false };
  section.done(['greenfield', 'brownfield']);
  return result;
}

export class TeampackNotFoundError extends Error {
  constructor(file: string) {
    super(`no teampack at ${file}. The teampack setting in the runtime config names the folder that holds teampack.yaml.`);
  }
}

/** Read and validate the teampack in `dir`. It is `<dir>/teampack.yaml` and nothing else. */
export function loadTeampack(dir: string, options: TeampackOptions = {}): Teampack {
  const file = join(dir, 'teampack.yaml');
  const text = readIfThere(file);
  if (text === undefined) throw new TeampackNotFoundError(file);
  return parseTeampack(text, dir, readIfThere, options);
}
