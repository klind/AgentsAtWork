import { execFile } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { HarnessAdapter } from '../adapters/harness/harness.js';
import { ConfigError, Reader } from '../runtime/config/reader.js';
import { parseSpec } from '../runtime/spec/spec.js';

/** The five conversations of DESIGN.md section 11, each a harness-neutral script. */
export const CONVERSATIONS = ['draft', 'interview', 'validate', 'plan', 'onboard'] as const;
export type Conversation = (typeof CONVERSATIONS)[number];

/** Where the scripts are: `conversations/` beside `src/` and `dist/`, whichever this runs from. */
export const CONVERSATIONS_DIR = fileURLToPath(new URL('../../conversations', import.meta.url));
export const EXAMPLE_TEAMPACK = fileURLToPath(new URL('../../teampacks/example', import.meta.url));
export const EXAMPLE_CONFIG = fileURLToPath(new URL('../../agentsatwork.example.yaml', import.meta.url));

/** The script of a conversation, as the harness gets it. */
export function script(name: Conversation): string {
  return readFileSync(join(CONVERSATIONS_DIR, `${name}.md`), 'utf8');
}

/** A conversation cannot start: a file it needs is missing, or one it would write is there already. */
export class ConversationError extends Error {}

export interface ConversationIo {
  out(text: string): void;
  /** Ask the person a question in the terminal, between conversations, and answer what they typed. */
  ask(question: string): Promise<string>;
  /** The person's own environment, which their tool runs with. */
  env: Record<string, string | undefined>;
  cwd: string;
}

export interface ConversationDeps {
  harness: HarnessAdapter;
  io: ConversationIo;
  /**
   * Hand a spec to the runtime: validate it and file it as an issue assigned to the coder. Answers
   * the issue's address. Throws a ConversationError that says why when it cannot.
   */
  submit: (file: string) => Promise<string>;
  /** For `onboard`: the agent tools and stacks this runtime has. */
  harnessIds: readonly string[];
  stackIds: readonly string[];
}

const existing = (path: string, what: string): string => {
  if (!existsSync(path) || !statSync(path).isFile()) throw new ConversationError(`no ${what} at ${path}`);
  return path;
};
const fresh = (path: string, what: string): string => {
  if (existsSync(path)) throw new ConversationError(`${path} is there already. Name a new file for the ${what}, or move the old one away.`);
  return path;
};
const folder = (path: string, what: string): string => {
  if (!existsSync(path) || !statSync(path).isDirectory()) throw new ConversationError(`no ${what} at ${path}`);
  return path;
};
const repoName = (repo: string): string => {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw new ConversationError(`"${repo}" is not a repository name: expected owner/name`);
  return repo;
};

/** Open the person's tool on one script and wait for them to finish. A tool that fails ends the chain. */
async function talk(deps: ConversationDeps, name: Conversation, cwd: string, opening: string[]): Promise<void> {
  deps.io.out(`Starting the ${name} conversation in ${deps.harness.id}. End it the way you end the tool when it says it is done.\n`);
  const code = await deps.harness.interactive({ cwd, systemPrompt: script(name), initialPrompt: opening.join('\n'), env: deps.io.env });
  if (code !== 0) throw new ConversationError(`${deps.harness.id} ended with exit code ${code} during the ${name} conversation`);
}

/** Offer to hand the spec to the runtime. Nothing is submitted without the person saying yes. */
async function offerSubmit(deps: ConversationDeps, file: string): Promise<void> {
  const answer = (await deps.io.ask(`Submit ${file} to the pipeline now? (y/n) `)).trim().toLowerCase();
  if (answer !== 'y' && answer !== 'yes') {
    deps.io.out(`Not submitted. To submit it later, run: agentsatwork submit ${file}\n`);
    return;
  }
  deps.io.out(`Submitted: ${await deps.submit(file)}\n`);
}

export async function draft(options: { out: string; idea?: string }, deps: ConversationDeps): Promise<void> {
  const out = fresh(resolve(deps.io.cwd, options.out), 'PRD');
  await talk(deps, 'draft', deps.io.cwd, [`Write the PRD to: ${out}`, options.idea ? `The idea: ${options.idea}` : 'No idea is given yet: ask for it first.', 'Begin.']);
  existing(out, 'PRD: the conversation ended without writing it');
  deps.io.out(`The PRD is at ${out}. It goes no further until you take it on.\n`);

  // Chaining lives here, not in the scripts (decided 2026-09-19).
  const next = (await deps.io.ask('What next? 1 interview: something new; 2 plan: a change to existing code; 3 stop. ')).trim();
  if (next === '1') {
    const repo = (await deps.io.ask('Which repository does it go into (owner/name)? ')).trim();
    const trd = (await deps.io.ask('Write the TRD to which file? ')).trim();
    await interview({ prd: out, repo, out: trd }, deps);
  } else if (next === '2') {
    const repo = (await deps.io.ask('Which repository does it change (owner/name)? ')).trim();
    const dir = (await deps.io.ask('Where is your local copy of it? ')).trim();
    const planFile = (await deps.io.ask('Write the change plan to which file? ')).trim();
    await plan({ prd: out, repo, repoDir: dir, out: planFile }, deps);
  }
}

/** The interview, then the validation, then the offer to submit (decided 2026-09-19). */
export async function interview(options: { prd: string; repo: string; out: string }, deps: ConversationDeps): Promise<void> {
  const prd = existing(resolve(deps.io.cwd, options.prd), 'PRD');
  const repo = repoName(options.repo);
  const out = fresh(resolve(deps.io.cwd, options.out), 'TRD');
  await talk(deps, 'interview', deps.io.cwd, [`The PRD: ${prd}`, `Write the TRD to: ${out}`, `The repository: ${repo}`, 'Begin with the feature checklist.']);
  existing(out, 'TRD: the interview ended without writing it');
  await validate({ prd, trd: out }, deps);
  await offerSubmit(deps, out);
}

export async function validate(options: { prd: string; trd: string }, deps: ConversationDeps): Promise<void> {
  const prd = existing(resolve(deps.io.cwd, options.prd), 'PRD');
  const trd = existing(resolve(deps.io.cwd, options.trd), 'TRD');
  await talk(deps, 'validate', deps.io.cwd, [`The PRD: ${prd}`, `The TRD: ${trd}`, 'Begin.']);
}

export async function plan(options: { prd: string; repo: string; repoDir: string; out: string }, deps: ConversationDeps): Promise<void> {
  const prd = existing(resolve(deps.io.cwd, options.prd), 'PRD');
  const repo = repoName(options.repo);
  const dir = folder(resolve(deps.io.cwd, options.repoDir), `local copy of ${repo}`);
  const out = fresh(resolve(deps.io.cwd, options.out), 'change plan');
  await talk(deps, 'plan', dir, [`The PRD: ${prd}`, `The repository: ${repo}`, `Its local copy, your working folder: ${dir}`, `Write the change plan to: ${out}`, 'Begin.']);
  existing(out, 'change plan: the conversation ended without writing it');
  await offerSubmit(deps, out);
}

export async function onboard(deps: ConversationDeps): Promise<void> {
  await talk(deps, 'onboard', deps.io.cwd, [
    `The example teampack: ${EXAMPLE_TEAMPACK}`,
    `The example runtime config: ${EXAMPLE_CONFIG}`,
    `Your working folder: ${deps.io.cwd}`,
    `The agent tools this runtime has: ${deps.harnessIds.join(', ')}`,
    `The stacks this runtime has: ${deps.stackIds.join(', ')}`,
    'Begin.',
  ]);
}

/** What `submit` needs of the runtime config: the allow list and the coder's account. */
export interface SubmitSettings {
  repos: readonly string[];
  coder: string;
}

/**
 * Run the person's own `gh` with `input` on standard input, and answer what it printed. Throws a
 * ConversationError with what it said when it fails.
 */
export type PersonsGh = (args: string[], input: string) => Promise<string>;

/**
 * File a spec as an issue (decided 2026-11-21: the inbox is gone, and every job comes from an
 * issue). The spec is checked as intake will check it: a valid spec for a repository of the allow
 * list. The issue is filed on that repository with the person's own login, so it is theirs, and
 * assigned to the coder's account, which is what makes it a job. Its title is the spec's title, and
 * its text the YAML block intake reads followed by the spec's text. Answers the issue's address.
 */
export async function submitSpec(file: string, settings: SubmitSettings, gh: PersonsGh): Promise<string> {
  const path = existing(resolve(file), 'spec');
  let spec;
  try {
    spec = parseSpec(readFileSync(path, 'utf8'), path);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    throw new ConversationError(`${path} is not a spec the runtime takes:\n${error.problems.map((problem) => `  ${problem.path}: ${problem.message}`).join('\n')}`);
  }
  if (!settings.repos.includes(spec.repo)) throw new ConversationError(`${path} is for ${spec.repo}, which is not in the runtime config's repos: ${settings.repos.join(', ')}`);
  // The issue names its own author and number, and intake refuses a block that writes them.
  const fromTheIssue = [spec.author === undefined ? null : 'author', spec.trackerRef === undefined ? null : 'tracker_ref'].filter((key) => key !== null);
  if (fromTheIssue.length > 0) {
    throw new ConversationError(`${path} writes ${fromTheIssue.join(' and ')}, which the issue gives itself. Remove ${fromTheIssue.length === 1 ? 'that line' : 'those lines'} and submit it again.`);
  }
  const body = ['```yaml', `flow: ${spec.flow}`, `auto_merge: ${spec.autoMerge}`, `approval: ${spec.approval}`, '```', '', spec.body, ''].join('\n');
  const printed = await gh(['issue', 'create', '--repo', spec.repo, '--title', spec.title, '--assignee', settings.coder, '--body-file', '-'], body);
  // gh prints the new issue's address as its last line.
  const address = printed.trim().split('\n').pop()?.trim() ?? '';
  if (!/^https:\/\/\S+$/.test(address)) throw new ConversationError(`gh filed no issue that it named; it printed: ${printed.trim() || '(nothing)'}`);
  return address;
}

/**
 * The person's own `gh`, run with their own environment: it files the issue with their login. The
 * runtime's tokens are never used here.
 */
export function personsGh(env: Record<string, string | undefined>): PersonsGh {
  return (args, input) =>
    new Promise((resolvePrinted, reject) => {
      const child = execFile('gh', args, { env: env as NodeJS.ProcessEnv, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
        if (error) {
          const said = `${stderr}`.trim() || error.message;
          reject(new ConversationError(`gh could not file the issue: ${said}`));
          return;
        }
        resolvePrinted(`${stdout}`);
      });
      child.stdin?.end(input);
    });
}

/**
 * Read what `submit` needs from the runtime config file: `repos` and `forge.coder`, checked as the
 * runtime checks them. Nothing else is read, the env file included, so a person can submit from
 * their own machine with a copy of the config file and no secrets.
 */
export function submitSettings(text: string, file: string): SubmitSettings {
  const reader = new Reader(text);
  const root = reader.root;
  if (!root) throw new ConfigError(file, reader.problems);
  root.must('repos', 'forge');
  const repos = root.stringList('repos') ?? [];
  for (const name of repos) if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(name)) root.problem('repos', `expected owner/name, got "${name}"`);
  let coder = '';
  const forge = root.section('forge');
  if (forge) {
    forge.must('coder');
    coder = forge.string('coder') ?? '';
    if (coder !== '' && (!/^[A-Za-z0-9](?:-?[A-Za-z0-9])*$/.test(coder) || coder.length > 39)) forge.problem('coder', `"${coder}" is not the name of a GitHub account`);
  }
  if (reader.problems.length > 0) throw new ConfigError(file, reader.problems);
  return { repos, coder };
}
