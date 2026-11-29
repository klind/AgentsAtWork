import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { ConfigError } from '../config/reader.js';
import { parseSpec } from '../spec/spec.js';
import type { Interview } from '../store/interview-store.js';

/**
 * The words of the dashboard's interviews (DESIGN.md section 14, item 122): what the interviewer is
 * told on top of its script, the opening message of each session, and the issue a TRD becomes.
 */

/** The largest PRD the dashboard takes, in bytes (decision (m)). */
export const MAX_PRD_BYTES = 256 * 1024;

/** GitHub's limit on an issue's text, in characters. A longer TRD cannot be filed. */
export const MAX_ISSUE_CHARS = 65_536;

/**
 * Why interviews are off: the teampack new work runs under has no `interviewer` role, which a
 * company that does not want them leaves out (DESIGN.md section 14, item 122, decision (aa)).
 */
export const INTERVIEWS_OFF =
  'interviews are off, since the teampack has no interviewer role. To turn them on, add an interviewer role to its teampack.yaml and an agents/interviewer.md that says read_only: false, as the example teampack has them.';

/** The line the check ends its last message with once it has finished, which the runtime takes off. */
export const CHECK_DONE = 'CHECK DONE';

/** What a turn the runtime sends on its own starts with, so a second one in a row is known. */
export const RUNTIME_ASKS = 'The runtime says:';

/** The script of a step: the interview for something new, the plan for a change, or the check (decisions (p) and (q)). */
export function scriptOf(interview: Pick<Interview, 'flow'>, step: 'interview' | 'check'): 'interview' | 'plan' | 'validate' {
  if (step === 'check') return 'validate';
  return interview.flow === 'greenfield' ? 'interview' : 'plan';
}

/** Where a session's files are, inside the folder it works in. */
export interface InterviewPaths {
  /** The folder the session works in: the interview's own, or its checkout for a change. */
  workdir: string;
  prd: string;
  trd: string;
}

/**
 * What the interviewer is told after its role prompt and its script: it talks through a page, and
 * the page, not the chat, asks the two questions for the pipeline (decision (i)).
 */
export function dashboardNote(step: 'interview' | 'check'): string {
  const lines = [
    '## On the dashboard',
    '',
    'You talk with the person through a page on the AgentsAtWork dashboard, not in a terminal. The',
    'message you end each turn with is shown to them, and their answer comes as your next message.',
    'Ask one thing per message. Where the script mentions the command that started you, that is the',
    'page.',
    '',
    'When the PRD links to an image you cannot open, such as a file that sat beside it on the',
    "person's computer, name it and ask the person what it shows. Write their answer into the TRD as",
    'text.',
  ];
  if (step === 'interview') {
    lines.push(
      '',
      'Skip the two questions for the pipeline (whether it merges by itself, and whether a person',
      'approves before the first push): the page asks them when the issue is filed. Write',
      '`auto_merge: false` and `approval: not_required` in the front matter; the runtime sets both, and',
      '`repo` and `flow`, from what the person chose.',
      '',
      'When you have written the file, say so in one line. The page then checks it against the PRD.',
      'When the person later asks for a change to the TRD, make it in the same file.',
    );
  } else {
    lines.push('', `When the check is finished and the TRD is written back, end your last message with this line alone: ${CHECK_DONE}`);
  }
  return lines.join('\n');
}

/** The first message of a new session, naming its files as the scripts expect. */
export function opening(interview: Pick<Interview, 'flow' | 'repo'>, step: 'interview' | 'check', paths: InterviewPaths): string {
  if (step === 'check') return [`The PRD: ${paths.prd}`, `The TRD: ${paths.trd}`, 'Begin.'].join('\n');
  if (interview.flow === 'greenfield') {
    return [`The PRD: ${paths.prd}`, `Write the TRD to: ${paths.trd}`, `The repository: ${interview.repo}`, 'Begin with the feature checklist.'].join('\n');
  }
  return [`The PRD: ${paths.prd}`, `The repository: ${interview.repo}`, `Its local copy, your working folder: ${paths.workdir}`, `Write the change plan to: ${paths.trd}`, 'Begin.'].join('\n');
}

/** Whether the check's message says it has finished, and the message without that line. */
export function checkDone(text: string): { done: boolean; text: string } {
  const lines = text.trimEnd().split('\n');
  const last = lines.at(-1)?.trim() ?? '';
  if (last !== CHECK_DONE) return { done: false, text };
  return { done: true, text: lines.slice(0, -1).join('\n').trimEnd() };
}

/** What the person chooses next to the "File the issue" button (decision (i)). */
export interface FilingChoices {
  autoMerge: boolean;
  approval: 'required' | 'not_required';
}

export type IssueText = { title: string; body: string } | { problems: string[] };

/**
 * The issue a TRD becomes (decision (g)): its title from the TRD's front matter, and its text the
 * YAML block intake reads, then the TRD, then one line saying it came from a dashboard interview.
 * `repo`, `flow`, `auto_merge`, and `approval` are the runtime's, from the person's choices, never
 * the model's. Answers what is wrong when it cannot be filed, as `submit` would refuse it.
 */
export function issueOf(trd: string, interview: Pick<Interview, 'repo' | 'flow'>, choices: FilingChoices, github: string): IssueText {
  const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(trd);
  if (!match) return { problems: ['the TRD does not start with front matter between two --- lines'] };
  let data: unknown;
  try {
    data = parseYaml(match[1]!);
  } catch (error) {
    return { problems: [`the TRD's front matter is not valid YAML: ${(error as Error).message.split('\n')[0]}`] };
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return { problems: ["the TRD's front matter is not a set of keys and values"] };
  const front = { ...(data as Record<string, unknown>), repo: interview.repo, flow: interview.flow, auto_merge: choices.autoMerge, approval: choices.approval };
  let spec;
  try {
    spec = parseSpec(`---\n${stringifyYaml(front)}---\n${trd.slice(match[0].length)}`, 'the TRD');
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    return { problems: error.problems.map((problem) => `${problem.path}: ${problem.message}`) };
  }
  const fromTheIssue = [spec.author === undefined ? null : 'author', spec.trackerRef === undefined ? null : 'tracker_ref'].filter((key) => key !== null);
  if (fromTheIssue.length > 0) return { problems: [`the TRD's front matter writes ${fromTheIssue.join(' and ')}, which the issue gives itself`] };
  const body = [
    '```yaml',
    `flow: ${spec.flow}`,
    `auto_merge: ${spec.autoMerge}`,
    `approval: ${spec.approval}`,
    '```',
    '',
    spec.body.trimEnd(),
    '',
    '---',
    '',
    `Filed from an interview on the AgentsAtWork dashboard, for @${github}.`,
    '',
  ].join('\n');
  if (body.length > MAX_ISSUE_CHARS) {
    return { problems: [`the issue's text would be ${body.length} characters, and GitHub takes at most ${MAX_ISSUE_CHARS}. Ask the interviewer to shorten the TRD.`] };
  }
  return { title: spec.title, body };
}
