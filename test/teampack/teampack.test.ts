import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ConfigError } from '../../src/runtime/config/reader.js';
import { PHASES } from '../../src/runtime/machine/effects.js';
import { COUNTERS, DEFAULT_POLICY } from '../../src/runtime/machine/policy.js';
import { TeampackNotFoundError, loadTeampack, parseTeampack } from '../../src/runtime/teampack/teampack.js';

const EXAMPLE = fileURLToPath(new URL('../../teampacks/example', import.meta.url));
const TEXT = readFileSync(`${EXAMPLE}/teampack.yaml`, 'utf8');
const DIR = '/teampacks/acme';

/** The example teampack's text with one line replaced, or removed when `to` is null. */
function edited(from: string, to: string | null): string {
  const lines = TEXT.split('\n');
  const at = lines.findIndex((line) => line.includes(from));
  if (at < 0) throw new Error(`the example teampack has no line containing "${from}"`);
  if (to === null) lines.splice(at, 1);
  else lines[at] = to;
  return lines.join('\n');
}

/** A teampack folder that is not on disk: every skill file is there, and every agent file is a valid one. */
function files(path: string): string | undefined {
  if (path.endsWith('prompts/phases/review.md')) return 'Review. {{changes}} Earlier: {{earlier_findings}} Requirements: {{requirements}}\n';
  if (path.endsWith('prompts/phases/implement.md')) return 'Implement. {{test_runs}}\n';
  if (path.endsWith('prompts/phases/build_repair.md')) return 'Repair. {{test_runs}}\n';
  if (path.endsWith('prompts/phases/fix_ci.md')) return 'Fix the check. Leave alone: {{also_on_base}}\n\n{{test_runs}}\n';
  if (path.endsWith('prompts/phases/resolve_conflict.md')) return 'Resolve. {{test_runs}}\n';
  if (path.endsWith('prompts/phases/resolve_rebase_conflict.md')) return 'Settle the rebase. {{test_runs}}\n';
  if (path.endsWith('prompts/phases/fix_findings.md')) return 'Fix. Answer: {{answer_ids}}\n\n{{test_runs}}\n';
  if (path.endsWith('prompts/phases/address_review.md')) return 'Change it. See {{review_file}}\n\n{{test_runs}}\n';
  if (path.endsWith('prompts/phases/answer_question.md')) return 'Answer. See {{review_file}}, reply to {{comment_ids}}\n';
  if (path.endsWith('prompts/phases/coverage_topup.md')) return 'Add tests. See {{gaps_file}}\n';
  if (path.endsWith('prompts/phases/fix_proof.md')) return 'Make these fail without the change: {{test_files}}\n\n{{test_runs}}\n';
  if (path.endsWith('prompts/phases/foundation.md')) return 'Build to {{sample_dir}}, then write {{manifest_file}}\n';
  if (path.endsWith('prompts/phases/slice.md')) return 'Write {{slice}} in {{folders}}\n';
  if (path.endsWith('prompts/phases/migrate.md')) return 'Migrate: {{situation}}\n';
  if (path.endsWith('prompts/phases/triage.md')) return 'Explain: {{reason}}\n\n{{person_actions}}\n';
  if (path.endsWith('prompts/phases/spec_review.md')) return 'Review the issue: {{spec}}\n\nAnswer: {{answer_shape}}\n';
  if (path.endsWith('prompts/phases/learn.md')) return 'Learn from {{comments}}, into {{standards}}, not {{turned_down}}, not {{open_rules}}\n';
  const skill = /\/skills\/(.+)\/SKILL\.md$/.exec(path)?.[1];
  if (skill !== undefined) return `---\nname: ${skill}\ndescription: Do the ${skill} task.\n---\n\nHow to do it.\n`;
  const role = /\/agents\/(.+)\.md$/.exec(path)?.[1];
  if (role === undefined) return 'a prompt\n';
  return `---\nname: ${role}\ndescription: The ${role}.\nread_only: ${role === 'reviewer' || role === 'learner' || role === 'spec-reviewer'}\n---\n\nYou are the ${role}.\n`;
}

/** Validate without touching the disk. `read` stands in for the files of the teampack. */
function problems(text: string, read: (path: string) => string | undefined = files): string[] {
  try {
    parseTeampack(text, DIR, read);
  } catch (error) {
    if (error instanceof ConfigError) return error.problems.map((p) => `${p.path}: ${p.message}`);
    throw error;
  }
  throw new Error('expected the teampack to be rejected');
}

describe('the example teampack', () => {
  const teampack = loadTeampack(EXAMPLE);

  it('loads from its folder, agent and skill files included', () => {
    expect(teampack.name).toBe('example');
    expect(teampack.file).toBe(`${EXAMPLE}/teampack.yaml`);
    expect(Object.keys(teampack.roles)).toEqual(['engineer', 'reviewer', 'test-engineer', 'spec-reviewer', 'interviewer', 'learner']);
    expect(teampack.roles.learner!.readOnly).toBe(true);
    expect(teampack.roles.interviewer!.readOnly).toBe(false);
    expect(teampack.learn).toContain('{{comments}}');
    expect(teampack.roles.reviewer).toMatchObject({
      harness: 'claude-code',
      model: 'claude-fable-5-2',
      maxTurns: 80,
      timeoutMin: 20,
      skills: [],
      agentFile: `${EXAMPLE}/agents/reviewer.md`,
    });
    expect(teampack.roles.engineer!.skills).toEqual(['write-migration']);
    expect(teampack.reviewers).toEqual(['reviewer']);
    expect(teampack.routes).toEqual([]);
  });

  it('takes what an agent may do, and its prompt, from the agent file', () => {
    expect(teampack.roles.reviewer!.readOnly).toBe(true);
    expect(teampack.roles.engineer!.readOnly).toBe(false);
    expect(teampack.roles['test-engineer']!.readOnly).toBe(false);
    expect(teampack.roles.reviewer!.description).toContain('Reviews the job');
    expect(teampack.roles.reviewer!.prompt.startsWith('# Reviewer')).toBe(true);
  });

  it('carries the task prompts for planning and implementing', () => {
    expect(teampack.prompts.plan).toContain('Write no production code in this step.');
    expect(teampack.prompts.implement).toContain('{{spec}}');
  });

  it('tells the engineer to go red before green on a bug, to write its account, and how to run the tests, and the reviewer to check the red run', () => {
    for (const phase of ['implement', 'fix_findings', 'fix_ci', 'address_review'] as const) {
      expect(teampack.prompts[phase]).toContain('go red before green');
      expect(teampack.prompts[phase]).toContain('.agent/pull-request.md');
    }
    expect(teampack.prompts.review).toContain('A missing red run is a High\nfinding.');
    expect(teampack.testRuns.scoped).toContain('Do not run the whole test suite');
    expect(teampack.testRuns.wholeSuite).toContain('run the build and the whole test suite once');
  });

  it('maps every phase, sending the test phases to the test engineer', () => {
    expect(Object.keys(teampack.phases)).toEqual([...PHASES]);
    expect(teampack.phases.implement).toBe('engineer');
    expect(teampack.phases.coverage_topup).toBe('test-engineer');
  });

  it('states every cap, and they are the numbers the machine was built and tested with', () => {
    expect(teampack.policy).toEqual(DEFAULT_POLICY);
    expect(teampack.budget).toEqual({ job_hours: 6, job_cost_usd: 25, job_tokens: 8000000, job_turns: 1500 });
    expect(teampack.coverageTarget).toBe(75);
  });
});

describe('the interviewer role', () => {
  it('may be left out, which turns the dashboard\'s interviews off', () => {
    const roles = TEXT.split('\n');
    const at = roles.findIndex((line) => line === '  interviewer:');
    const without = [...roles.slice(0, at), ...roles.slice(at + 6)].join('\n');
    expect(parseTeampack(without, DIR, files).roles.interviewer).toBeUndefined();
  });

  it('may not be read-only, since it writes the TRD', () => {
    const readOnly = (path: string) => (path.endsWith('/agents/interviewer.md') ? '---\nname: interviewer\ndescription: The interviewer.\nread_only: true\n---\n\nYou interview.\n' : files(path));
    expect(problems(TEXT, readOnly)).toContain('roles.interviewer: is read-only; the interviewer writes the TRD, so its agent file must say read_only: false');
  });
});

describe("a role's effort", () => {
  /** The example teampack with an `effort` line added to the engineer. */
  const withEffort = (line: string) => edited('max_turns: 200', `    max_turns: 200\n    ${line}`);

  it('may be left out, and the role then has none', () => {
    const teampack = parseTeampack(TEXT, DIR, files);
    for (const role of Object.values(teampack.roles)) expect('effort' in role).toBe(false);
  });

  it('is carried exactly as written, whatever the text', () => {
    expect(parseTeampack(withEffort('effort: high'), DIR, files).roles.engineer!.effort).toBe('high');
    expect(parseTeampack(withEffort('effort: " Max Thinking "'), DIR, files).roles.engineer!.effort).toBe(' Max Thinking ');
  });

  it('is refused when empty, naming the role', () => {
    expect(problems(withEffort('effort: ""'))).toEqual(['roles.engineer.effort: must not be empty']);
    expect(problems(withEffort('effort: "   "'))).toEqual(['roles.engineer.effort: must not be empty']);
  });

  it('is refused when it is not text, naming the role', () => {
    for (const value of ['3', 'true', '[high]', '']) {
      expect(problems(withEffort(`effort: ${value}`))).toEqual(['roles.engineer.effort: expected text']);
    }
  });
});

describe('a wrong teampack refuses to load', () => {
  it('names the one place it looked when there is no teampack.yaml', () => {
    expect(() => loadTeampack('/no/such/teampack')).toThrow(TeampackNotFoundError);
    expect(() => loadTeampack('/no/such/teampack')).toThrow('no teampack at /no/such/teampack/teampack.yaml');
  });

  it('has no defaults: every top-level key left out is named', () => {
    expect(problems('name: acme\n')).toEqual([
      'version: is required',
      'roles: is required',
      'reviewers: is required',
      'fix_severity: is required',
      'phases: is required',
      'routes: is required',
      'caps: is required',
      'coverage_target: is required',
      'coverage_gate: is required',
    ]);
  });

  it('wants every cap written, loop counters and job ceilings alike', () => {
    expect(problems(edited('ci_fixes:', null))).toEqual(['caps.ci_fixes: is required']);
    expect(problems(edited('job_turns:', null))).toEqual(['caps.job_turns: is required']);
    expect(problems(edited('job_cost_usd:', '  job_cost_usd: 0'))).toEqual(['caps.job_cost_usd: must be more than 0']);
    expect(COUNTERS).toHaveLength(11);
  });

  it('wants every phase mapped: there is no fallback role', () => {
    expect(problems(edited('fix_ci:', null))).toEqual(['phases.fix_ci: is required']);
  });

  it('rejects a role that is named but not defined, wherever it is named', () => {
    expect(problems(edited('fix_ci:', '  fix_ci: gateway-engineer'))).toEqual([
      'phases.fix_ci: no role named gateway-engineer under roles',
    ]);
    expect(problems(edited('reviewers:', 'reviewers: [reviewer, security]'))).toEqual([
      'reviewers: no role named security under roles',
    ]);
    expect(problems(edited('routes:', 'routes: [{ paths: ["web/**"], role: frontend, phases: [fix_ci] }]'))).toEqual([
      'routes[0].role: no role named frontend under roles',
    ]);
  });

  it('wants every key of a role, and of a route', () => {
    expect(problems(edited('timeout_min: 20', null))).toEqual(['roles.reviewer.timeout_min: is required']);
    expect(problems(edited('routes:', 'routes: [{ paths: [], role: engineer }]'))).toEqual([
      'routes[0].phases: is required',
      'routes[0].paths: list at least one path pattern',
    ]);
    expect(problems(edited('routes:', 'routes: [{ paths: ["web/**"], role: engineer, phases: [deploy] }]'))).toEqual([
      'routes[0].phases: no phase named deploy',
    ]);
  });

  it('rejects a misspelled key and says what was probably meant', () => {
    expect(problems(edited('max_turns: 80', '    max_turn: 80'))).toEqual([
      'roles.reviewer.max_turns: is required',
      'roles.reviewer.max_turn: unknown setting. Did you mean "max_turns"?',
    ]);
  });

  it('rejects a role without its agent file, and a skill without its file', () => {
    const missing = (path: string) => (path.endsWith('agents/reviewer.md') || path.includes('write-migration') ? undefined : files(path));
    expect(problems(TEXT, missing)).toEqual([
      `roles.engineer.skills: no skill file at ${DIR}/skills/write-migration/SKILL.md`,
      `roles.reviewer: no agent file at ${DIR}/agents/reviewer.md`,
    ]);
  });

  it('wants a skill file to name its folder and say in one line when it applies', () => {
    const wrong = (path: string) => (path.endsWith('write-migration/SKILL.md') ? '---\nname: migrations\n---\n\nSteps.\n' : files(path));
    expect(problems(TEXT, wrong)).toEqual([
      `roles.engineer.skills: ${DIR}/skills/write-migration/SKILL.md: description: is required; name: expected write-migration, the folder the skill is in`,
    ]);
  });

  it('carries each skill with its description', () => {
    expect(parseTeampack(TEXT, DIR, files).skills).toEqual({ 'write-migration': { description: 'Do the write-migration task.' } });
  });

  it('wants every task prompt the runtime runs, and only placeholders the runtime fills', () => {
    const read = (path: string) => {
      if (path.endsWith('prompts/phases/plan.md')) return undefined;
      if (path.endsWith('prompts/phases/implement.md')) return 'Implement {{job}} on {{ branch }} for {{ticket}}.\n';
      return files(path);
    };
    expect(problems(TEXT, read)).toEqual([
      `(prompts): no prompt file at ${DIR}/prompts/phases/plan.md`,
      `(prompts): ${DIR}/prompts/phases/implement.md uses {{ticket}}, which the implement prompt is not given. It is given: job, branch, spec, test_runs`,
      `(prompts): ${DIR}/prompts/phases/implement.md does not use {{test_runs}}, which the implement prompt must hand to the agent`,
    ]);
  });

  it('wants both texts of how the engineer runs the tests, each put in as it is', () => {
    const read = (path: string) => {
      if (path.endsWith('prompts/test_runs/scoped.md')) return undefined;
      if (path.endsWith('prompts/test_runs/whole_suite.md')) return 'Run {{everything}}.\n';
      return files(path);
    };
    expect(problems(TEXT, read)).toEqual([
      `(prompts): no text of how the engineer runs the tests at ${DIR}/prompts/test_runs/scoped.md`,
      `(prompts): ${DIR}/prompts/test_runs/whole_suite.md uses a placeholder, and nothing is filled into this text`,
    ]);
  });

  it('wants a read-only learner and the learn prompt only with a teampack repository, and checks them whenever they are there', () => {
    const noLearner = TEXT.replace(/\n {2}# The teampack learning job[\s\S]*?skills: \[\]\n/, '\n');
    expect(noLearner).not.toContain('learner:');
    const noPrompt = (path: string) => (path.endsWith('learn.md') ? undefined : files(path));
    // Without a teampack repository, both may be left out.
    expect(parseTeampack(noLearner, DIR, noPrompt).learn).toBeUndefined();
    // With one, both are required.
    const learningProblems = (text: string, read: (path: string) => string | undefined) => {
      try {
        parseTeampack(text, DIR, read, { learning: true });
      } catch (error) {
        if (error instanceof ConfigError) return error.problems.map((p) => `${p.path}: ${p.message}`);
        throw error;
      }
      return [];
    };
    expect(learningProblems(noLearner, noPrompt)).toEqual([
      'roles: no learner role; the runtime config names a teampack_repo, so the teampack learning job needs a read-only learner role and agents/learner.md',
      `(prompts): no prompt file at ${DIR}/prompts/phases/learn.md; the runtime config names a teampack_repo, so the teampack learning job needs it`,
    ]);
    expect(learningProblems(TEXT, files)).toEqual([]);
    // Checked whenever they are there: a learner that may change files, a prompt missing what it must hand over.
    const writes = (path: string) =>
      path.endsWith('agents/learner.md') ? '---\nname: learner\ndescription: Learns.\nread_only: false\n---\n\nLearn.\n' : path.endsWith('learn.md') ? 'Learn from {{comments}} for {{job}}.\n' : files(path);
    expect(problems(TEXT, writes)).toEqual([
      'roles.learner: may change files; the learner only reads, so its agent file must say read_only: true',
      `(prompts): ${DIR}/prompts/phases/learn.md uses {{job}}, which the learn prompt is not given. It is given: comments, standards, turned_down, open_rules`,
      `(prompts): ${DIR}/prompts/phases/learn.md does not use {{standards}}, which the learn prompt must hand to the agent`,
      `(prompts): ${DIR}/prompts/phases/learn.md does not use {{turned_down}}, which the learn prompt must hand to the agent`,
      `(prompts): ${DIR}/prompts/phases/learn.md does not use {{open_rules}}, which the learn prompt must hand to the agent`,
    ]);
  });

  it('wants the review prompt to hand over what to review and the earlier findings, and the fix prompt the findings to answer', () => {
    const read = (path: string) => (path.includes('prompts/phases/') && !path.endsWith('learn.md') && !path.endsWith('spec_review.md') ? 'Do the work for {{job}}.\n' : files(path));
    expect(problems(TEXT, read)).toEqual([
      `(prompts): ${DIR}/prompts/phases/implement.md does not use {{test_runs}}, which the implement prompt must hand to the agent`,
      `(prompts): ${DIR}/prompts/phases/build_repair.md does not use {{test_runs}}, which the build_repair prompt must hand to the agent`,
      `(prompts): ${DIR}/prompts/phases/review.md does not use {{changes}}, which the review prompt must hand to the agent`,
      `(prompts): ${DIR}/prompts/phases/review.md does not use {{earlier_findings}}, which the review prompt must hand to the agent`,
      `(prompts): ${DIR}/prompts/phases/review.md does not use {{requirements}}, which the review prompt must hand to the agent`,
      `(prompts): ${DIR}/prompts/phases/fix_findings.md does not use {{answer_ids}}, which the fix_findings prompt must hand to the agent`,
      `(prompts): ${DIR}/prompts/phases/fix_findings.md does not use {{test_runs}}, which the fix_findings prompt must hand to the agent`,
      `(prompts): ${DIR}/prompts/phases/fix_ci.md does not use {{test_runs}}, which the fix_ci prompt must hand to the agent`,
      `(prompts): ${DIR}/prompts/phases/fix_ci.md does not use {{also_on_base}}, which the fix_ci prompt must hand to the agent`,
      `(prompts): ${DIR}/prompts/phases/resolve_conflict.md does not use {{test_runs}}, which the resolve_conflict prompt must hand to the agent`,
      `(prompts): ${DIR}/prompts/phases/resolve_rebase_conflict.md does not use {{test_runs}}, which the resolve_rebase_conflict prompt must hand to the agent`,
      `(prompts): ${DIR}/prompts/phases/address_review.md does not use {{review_file}}, which the address_review prompt must hand to the agent`,
      `(prompts): ${DIR}/prompts/phases/address_review.md does not use {{test_runs}}, which the address_review prompt must hand to the agent`,
      `(prompts): ${DIR}/prompts/phases/answer_question.md does not use {{review_file}}, which the answer_question prompt must hand to the agent`,
      `(prompts): ${DIR}/prompts/phases/answer_question.md does not use {{comment_ids}}, which the answer_question prompt must hand to the agent`,
      `(prompts): ${DIR}/prompts/phases/coverage_topup.md does not use {{gaps_file}}, which the coverage_topup prompt must hand to the agent`,
      `(prompts): ${DIR}/prompts/phases/fix_proof.md does not use {{test_files}}, which the fix_proof prompt must hand to the agent`,
      `(prompts): ${DIR}/prompts/phases/fix_proof.md does not use {{test_runs}}, which the fix_proof prompt must hand to the agent`,
      `(prompts): ${DIR}/prompts/phases/foundation.md does not use {{sample_dir}}, which the foundation prompt must hand to the agent`,
      `(prompts): ${DIR}/prompts/phases/foundation.md does not use {{manifest_file}}, which the foundation prompt must hand to the agent`,
      `(prompts): ${DIR}/prompts/phases/slice.md does not use {{slice}}, which the slice prompt must hand to the agent`,
      `(prompts): ${DIR}/prompts/phases/slice.md does not use {{folders}}, which the slice prompt must hand to the agent`,
      `(prompts): ${DIR}/prompts/phases/migrate.md does not use {{situation}}, which the migrate prompt must hand to the agent`,
      `(prompts): ${DIR}/prompts/phases/triage.md does not use {{reason}}, which the triage prompt must hand to the agent`,
      `(prompts): ${DIR}/prompts/phases/triage.md does not use {{person_actions}}, which the triage prompt must hand to the agent`,
    ]);
  });

  it('wants a read-only spec reviewer, and the spec review prompt to hand over the spec and the answer shape', () => {
    const withoutRole = TEXT.replace(/ {2}# Reads every issue[\s\S]*?skills: \[\]\n/, '');
    expect(problems(withoutRole)).toEqual([
      'roles: no spec-reviewer role; every issue is reviewed by it before it becomes a job, so the teampack needs a read-only spec-reviewer role and agents/spec-reviewer.md',
    ]);
    const writes = (path: string) => (path.endsWith('agents/spec-reviewer.md') ? '---\nname: spec-reviewer\ndescription: Reads issues.\nread_only: false\n---\n\nYou read.\n' : files(path));
    expect(problems(TEXT, writes)).toEqual(['roles.spec-reviewer: may change files; the spec-reviewer only reads, so its agent file must say read_only: true']);
    const bare = (path: string) => (path.endsWith('spec_review.md') ? 'Review {{repo}}.\n' : files(path));
    expect(problems(TEXT, bare)).toEqual([
      `(prompts): ${DIR}/prompts/phases/spec_review.md does not use {{spec}}, which the spec_review prompt must hand to the agent`,
      `(prompts): ${DIR}/prompts/phases/spec_review.md does not use {{answer_shape}}, which the spec_review prompt must hand to the agent`,
    ]);
  });

  it('gives the triage only to a role that cannot change files, and never routes it', () => {
    expect(problems(edited('  triage: reviewer', '  triage: engineer'))).toEqual([
      'phases.triage: role engineer may change files; the triage must be given to a role whose agent file says read_only: true',
    ]);
    expect(problems(edited('routes: []', 'routes:\n  - { paths: ["web/**"], role: reviewer, phases: [triage] }'))).toEqual([
      'routes[0].phases: the triage is not routed by path: it explains a park, not a change',
    ]);
  });

  it('refuses read_only in teampack.yaml and says where it belongs', () => {
    expect(problems(edited('timeout_min: 20', '    timeout_min: 20\n    read_only: true'))).toEqual([
      `roles.reviewer.read_only: is not a teampack.yaml setting: it is written in the agent file, ${DIR}/agents/reviewer.md`,
    ]);
  });

  it('reports what is wrong in an agent file with the rest, naming the file', () => {
    const agents: Record<string, string> = {
      engineer: '---\nname: engineer\ndescription: Writes code.\n---\n\nYou write code.\n',
      reviewer: '---\nname: critic\ndescription: Reviews.\nread_only: yes\ntools: [Read]\n---\n',
      'test-engineer': 'You write tests.\n',
    };
    const read = (path: string) => agents[/\/agents\/(.+)\.md$/.exec(path)?.[1] ?? ''] ?? files(path);
    expect(problems(TEXT, read)).toEqual([
      `roles.engineer: ${DIR}/agents/engineer.md: read_only: is required`,
      `roles.reviewer: ${DIR}/agents/reviewer.md: name: expected reviewer, the role this file is named after`,
      `roles.reviewer: ${DIR}/agents/reviewer.md: tools: is not an agent file setting: read_only is the only permission written here, and each harness derives its tool settings from it`,
      `roles.reviewer: ${DIR}/agents/reviewer.md: read_only: expected true or false`,
      `roles.reviewer: ${DIR}/agents/reviewer.md: (body): the agent has no prompt after the front matter`,
      `roles.test-engineer: ${DIR}/agents/test-engineer.md: (file): expected YAML front matter between two --- lines at the top`,
    ]);
  });

  it('wants the severity that is fixed written, as one of the four', () => {
    expect(problems(edited('fix_severity:', null))).toEqual(['fix_severity: is required']);
    expect(problems(edited('fix_severity:', 'fix_severity: all'))).toEqual(['fix_severity: expected one of: Critical, High, Medium, Low']);
  });

  it('keeps the coverage target a percentage and the reviewer list non-empty', () => {
    expect(problems(edited('coverage_target:', 'coverage_target: 120'))).toEqual(['coverage_target: must be at most 100']);
    expect(problems(edited('reviewers:', 'reviewers: []'))).toEqual(['reviewers: list at least one role']);
  });
});
