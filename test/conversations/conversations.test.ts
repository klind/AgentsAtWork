import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import type { HarnessAdapter } from '../../src/adapters/harness/harness.js';
import type { InteractiveRequest } from '../../src/adapters/harness/interactive.js';
import { interactiveCommand } from '../../src/adapters/harness/claude-code/claude-code.js';
import {
  CONVERSATIONS,
  CONVERSATIONS_DIR,
  ConversationError,
  draft,
  interview,
  plan,
  script,
  submitSettings,
  submitSpec,
  type ConversationDeps,
  type PersonsGh,
} from '../../src/conversations/conversations.js';
import { shims, writeShims } from '../../src/conversations/shims.js';
import { main } from '../../src/runtime/cli.js';
import { ConfigError } from '../../src/runtime/config/reader.js';
import { issueSpec } from '../../src/runtime/intake/issues.js';
import { parseSpec } from '../../src/runtime/spec/spec.js';

const TRD = `---
title: Notes service
repo: acme/api
flow: greenfield
auto_merge: false
approval: not_required
---

# Notes
`;

let dir: string;
let talks: InteractiveRequest[];
let answers: string[];
let submitted: string[];
let printed: string;
/** What the stand-in agent writes, by the conversation the script is. */
let writes: Partial<Record<string, (request: InteractiveRequest) => void>>;

const nameOf = (request: InteractiveRequest) => CONVERSATIONS.find((name) => request.systemPrompt === script(name))!;
const target = (request: InteractiveRequest, label: string) => request.initialPrompt.split('\n').find((line) => line.startsWith(label))!.slice(label.length);

const harness: HarnessAdapter = {
  id: 'stand-in',
  capabilities: () => ({ resume: false, sessionId: false, systemPrompt: true, reportsCostUsd: false, reportsTokens: false }),
  check: async () => [],
  login: { kind: 'token', how: '', renewAfterDays: 335, present: () => true, env: () => ({}), save: () => {} },
  run: async () => {
    throw new Error('not used');
  },
  reconstruct: () => null,
  view: () => ({ steps: [], context: null }),
  interactive: async (request) => {
    talks.push(request);
    writes[nameOf(request)]?.(request);
    return 0;
  },
};

const deps = (): ConversationDeps => ({
  harness,
  io: { out: (text) => void (printed += text), ask: async () => answers.shift() ?? '', env: { HOME: '/home/op' }, cwd: dir },
  submit: async (file) => {
    submitted.push(file);
    return 'https://github.com/acme/api/issues/1';
  },
  harnessIds: ['stand-in'],
  stackIds: ['node'],
});

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'agentsatwork-talk-')));
  writeFileSync(join(dir, 'prd.md'), '# PRD\n');
  talks = [];
  answers = [];
  submitted = [];
  printed = '';
  writes = {
    interview: (request) => writeFileSync(target(request, 'Write the TRD to: '), TRD),
    plan: (request) => writeFileSync(target(request, 'Write the change plan to: '), TRD),
    draft: (request) => writeFileSync(target(request, 'Write the PRD to: '), '# PRD\n'),
  };
});

describe('the interview', () => {
  it('runs the interview, then the validation, then offers to submit, in the person\'s tool', async () => {
    answers = ['y'];
    await interview({ prd: 'prd.md', repo: 'acme/api', out: 'trd.md' }, deps());
    expect(talks.map(nameOf)).toEqual(['interview', 'validate']);
    expect(talks[0]).toMatchObject({ cwd: dir, env: { HOME: '/home/op' } });
    expect(talks[0]!.initialPrompt).toBe(`The PRD: ${join(dir, 'prd.md')}\nWrite the TRD to: ${join(dir, 'trd.md')}\nThe repository: acme/api\nBegin with the feature checklist.`);
    expect(talks[1]!.initialPrompt).toBe(`The PRD: ${join(dir, 'prd.md')}\nThe TRD: ${join(dir, 'trd.md')}\nBegin.`);
    expect(submitted).toEqual([join(dir, 'trd.md')]);
  });

  it('submits nothing without a yes', async () => {
    answers = ['n'];
    await interview({ prd: 'prd.md', repo: 'acme/api', out: 'trd.md' }, deps());
    expect(submitted).toEqual([]);
    expect(printed).toContain(`agentsatwork submit ${join(dir, 'trd.md')}`);
  });

  it('refuses a missing PRD, a TRD file that is there already, and a repository that is not owner/name', async () => {
    await expect(interview({ prd: 'none.md', repo: 'acme/api', out: 'trd.md' }, deps())).rejects.toThrow(new ConversationError(`no PRD at ${join(dir, 'none.md')}`));
    writeFileSync(join(dir, 'trd.md'), 'old');
    await expect(interview({ prd: 'prd.md', repo: 'acme/api', out: 'trd.md' }, deps())).rejects.toThrow(/is there already/);
    await expect(interview({ prd: 'prd.md', repo: 'api', out: 'new.md' }, deps())).rejects.toThrow('"api" is not a repository name');
    expect(talks).toEqual([]);
  });

  it('stops when the conversation ends without the TRD', async () => {
    writes = {};
    await expect(interview({ prd: 'prd.md', repo: 'acme/api', out: 'trd.md' }, deps())).rejects.toThrow('the interview ended without writing it');
    expect(talks.map(nameOf)).toEqual(['interview']);
  });
});

describe('the plan', () => {
  it('works in the local copy of the repository, and offers to submit', async () => {
    mkdirSync(join(dir, 'api'));
    answers = ['yes'];
    await plan({ prd: 'prd.md', repo: 'acme/api', repoDir: 'api', out: 'plan.md' }, deps());
    expect(talks[0]!.cwd).toBe(join(dir, 'api'));
    expect(submitted).toEqual([join(dir, 'plan.md')]);
  });
});

describe('the draft', () => {
  it('writes the PRD, then continues into the interview when the person says so', async () => {
    answers = ['1', 'acme/api', 'trd.md', 'n'];
    await draft({ out: 'idea.md', idea: 'A notes service' }, deps());
    expect(talks.map(nameOf)).toEqual(['draft', 'interview', 'validate']);
    expect(talks[0]!.initialPrompt).toContain('The idea: A notes service');
    expect(talks[1]!.initialPrompt).toContain(`The PRD: ${join(dir, 'idea.md')}`);
  });

  it('stops after the PRD when the person says stop', async () => {
    answers = ['3'];
    await draft({ out: 'idea.md' }, deps());
    expect(talks.map(nameOf)).toEqual(['draft']);
  });
});

describe('submitting a spec', () => {
  const settings = { repos: ['acme/api'], coder: 'coder-bot' };
  let calls: { args: string[]; input: string }[];
  const gh: PersonsGh = async (args, input) => {
    calls.push({ args, input });
    return 'Creating issue in acme/api\n\nhttps://github.com/acme/api/issues/12\n';
  };
  beforeEach(() => {
    calls = [];
  });

  it('files a valid spec for an allowed repository as an issue assigned to the coder, which intake reads back as the same spec', async () => {
    writeFileSync(join(dir, 'trd.md'), TRD);
    expect(await submitSpec(join(dir, 'trd.md'), settings, gh)).toBe('https://github.com/acme/api/issues/12');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args).toEqual(['issue', 'create', '--repo', 'acme/api', '--title', 'Notes service', '--assignee', 'coder-bot', '--body-file', '-']);
    expect(calls[0]!.input).toBe('```yaml\nflow: greenfield\nauto_merge: false\napproval: not_required\n```\n\n# Notes\n');

    const read = issueSpec({ number: 12, title: 'Notes service', body: calls[0]!.input, author: 'ada', url: '' }, 'acme/api');
    if (!('text' in read)) throw new Error(read.problems.join('; '));
    const back = parseSpec(read.text, 'acme/api#12');
    expect(back).toMatchObject({ title: 'Notes service', repo: 'acme/api', flow: 'greenfield', autoMerge: false, approval: 'not_required', body: '# Notes' });
  });

  it('refuses a file that is not a spec, a repository outside the allow list, and keys the issue gives itself, filing nothing', async () => {
    writeFileSync(join(dir, 'bad.md'), '---\ntitle: x\n---\n\nbody\n');
    await expect(submitSpec(join(dir, 'bad.md'), settings, gh)).rejects.toThrow(/is not a spec the runtime takes:\n {2}repo: is required/);
    writeFileSync(join(dir, 'other.md'), TRD.replace('acme/api', 'acme/web'));
    await expect(submitSpec(join(dir, 'other.md'), settings, gh)).rejects.toThrow("is for acme/web, which is not in the runtime config's repos: acme/api");
    writeFileSync(join(dir, 'ref.md'), TRD.replace('approval: not_required', 'approval: not_required\nauthor: ada\ntracker_ref: "#3"'));
    await expect(submitSpec(join(dir, 'ref.md'), settings, gh)).rejects.toThrow('writes author and tracker_ref, which the issue gives itself. Remove those lines and submit it again.');
    expect(calls).toEqual([]);
  });

  it('says so when gh names no issue', async () => {
    writeFileSync(join(dir, 'trd.md'), TRD);
    await expect(submitSpec(join(dir, 'trd.md'), settings, async () => 'something went wrong\n')).rejects.toThrow('gh filed no issue that it named; it printed: something went wrong');
  });

  it('reads only the allow list and the coder from the runtime config, never its env file', () => {
    const text = 'secrets_file: ./no-such-env\nrepos: [acme/api]\nforge: { kind: github, coder: coder-bot, reviewer: reviewer-bot }\ndatabase: postgres\n';
    expect(submitSettings(text, 'agentsatwork.yaml')).toEqual({ repos: ['acme/api'], coder: 'coder-bot' });
    expect(() => submitSettings('repos: [acme/api]\n', 'agentsatwork.yaml')).toThrow(ConfigError);
  });
});

describe('the shims', () => {
  it('load the script and are made for each tool in its own layout', () => {
    const claude = shims('claude-code');
    expect(Object.keys(claude).sort()).toEqual(CONVERSATIONS.map((name) => join(`agentsatwork-${name}`, 'SKILL.md')).sort());
    expect(claude[join('agentsatwork-plan', 'SKILL.md')]).toContain(`Read the conversation script at \`${join(CONVERSATIONS_DIR, 'plan.md')}\``);
    expect(Object.keys(shims('codex'))).toContain('agentsatwork-interview.md');
    expect(shims('opencode')['agentsatwork-draft.md']).toContain('$ARGUMENTS');
    expect(writeShims('codex', join(dir, 'prompts'))).toHaveLength(5);
  });
});

describe('the scripts', () => {
  it('never name a harness tool', () => {
    for (const name of CONVERSATIONS) expect(script(name)).not.toMatch(/claude|codex|opencode|slash command|AskUser/i);
  });
});

describe('Claude Code in a conversation', () => {
  it('runs interactively with the script added to its system prompt and the opener as the first message', () => {
    expect(interactiveCommand({ cwd: dir, systemPrompt: 'SCRIPT', initialPrompt: 'Begin.', env: {} })).toEqual(['claude', '--append-system-prompt', 'SCRIPT', 'Begin.']);
  });
});

describe('the conversation commands', () => {
  const io = (out: string[], err: string[]) => ({
    out: (text: string) => void out.push(text),
    err: (text: string) => void err.push(text),
    logger: { info: () => {}, error: () => {} },
    cwd: dir,
    signal: new AbortController().signal,
    harnesses: { 'stand-in': harness },
    ask: async () => 'n',
    env: {},
  });

  it('want the harness and every file named', async () => {
    const err: string[] = [];
    expect(await main(['interview', '--prd', 'prd.md'], io([], err))).toBe(2);
    expect(err.join('')).toContain('interview needs --harness, the agent tool to talk in: stand-in');
    expect(await main(['interview', '--harness', 'stand-in', '--prd', 'prd.md'], io([], err))).toBe(2);
    expect(err.join('')).toContain('interview needs --repo, --out');
  });

  it('run the conversation and say what went wrong when it cannot start', async () => {
    const err: string[] = [];
    expect(await main(['validate', '--harness', 'stand-in', '--prd', 'prd.md', '--trd', 'none.md'], io([], err))).toBe(1);
    expect(err.join('')).toContain(`no TRD at ${join(dir, 'none.md')}`);
    writeFileSync(join(dir, 'trd.md'), TRD);
    expect(await main(['validate', '--harness', 'stand-in', '--prd', 'prd.md', '--trd', 'trd.md'], io([], []))).toBe(0);
    expect(talks.map(nameOf)).toEqual(['validate']);
  });
});
