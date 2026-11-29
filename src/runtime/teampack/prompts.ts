/**
 * The task prompts a teampack must carry, each at `prompts/phases/<name>.md`, and the values the
 * runtime fills into each. A prompt the runtime does not run yet is not listed yet; the list grows
 * as phases are wired.
 */
export const PHASE_PROMPTS = {
  // `job` is the job's name, which the runtime makes (decided 2026-10-17).
  plan: ['job', 'branch', 'spec'],
  // `test_runs` is how the engineer runs the tests in its session, in the teampack's words, as the
  // repository's `whole_suite_in_session` chose (decided 2026-11-22). Every prompt of the engineer's
  // that changes code is given it.
  implement: ['job', 'branch', 'spec', 'test_runs'],
  build_repair: ['job', 'branch', 'failed', 'log_file', 'test_runs'],
  // `changes` says what to review and how to see it: the whole branch before the pull request opens,
  // only the commits since the last round after (decided 2026-11-01).
  // `requirements` is the plan's numbered Requirements, which the reviewer ticks off (decided 2026-11-21).
  review: ['job', 'branch', 'base_branch', 'changes', 'earlier_findings', 'requirements', 'spec'],
  fix_findings: ['job', 'branch', 'findings_dir', 'fix_severities', 'answer_ids', 'spec', 'test_runs'],
  // `also_on_base` lists the failed tests that fail on `base_branch` too, which the engineer leaves
  // alone, or says none (decided 2026-11-22).
  fix_ci: ['job', 'branch', 'base_branch', 'failed_checks', 'also_on_base', 'log_file', 'spec', 'test_runs'],
  resolve_conflict: ['job', 'branch', 'base_branch', 'conflicted_files', 'spec', 'test_runs'],
  // The same session before the first push, where the update is a rebase that may stop at more than
  // one of the job's commits (decided 2026-11-22). `conflicted_files` are those of the first stop.
  resolve_rebase_conflict: ['job', 'branch', 'base_branch', 'conflicted_files', 'spec', 'test_runs'],
  // People's reviews: `review_file` holds each one's text and line comments, `reviewers` names
  // everyone who wrote them (decided 2026-11-01).
  address_review: ['job', 'branch', 'reviewers', 'review_file', 'spec', 'test_runs'],
  answer_question: ['job', 'branch', 'reviewers', 'review_file', 'comment_ids', 'spec'],
  // The coverage gate fell short: `gaps_file` lists the changed lines no test ran, `coverage` is what
  // was measured and `target` the teampack's aim, both in percent (decided 2026-11-06).
  coverage_topup: ['job', 'branch', 'base_branch', 'coverage', 'target', 'gaps_file', 'spec'],
  // The proof found the round's tests passing with its code undone (decided 2026-11-23):
  // `test_files` are the tests the round changed, `code_files` the code that was undone, and
  // `log_file` what the tests printed then.
  fix_proof: ['job', 'branch', 'test_files', 'code_files', 'log_file', 'spec', 'test_runs'],
  // Greenfield's passes (decided 2026-11-09): `sample_dir` is the teampack's reference sample as copied
  // into the worktree, `manifest_file` the slice manifest the foundation writes and the rest read.
  foundation: ['job', 'branch', 'spec', 'sample_dir', 'manifest_file'],
  // `folders` are the only folders the slice's pass may change; `depends_on` names the earlier
  // slices it builds on, or says none.
  slice: ['job', 'branch', 'spec', 'sample_dir', 'manifest_file', 'slice', 'folders', 'depends_on'],
  tests: ['job', 'branch', 'spec', 'sample_dir', 'manifest_file'],
  finalize: ['job', 'branch', 'spec', 'sample_dir', 'manifest_file'],
  // The migration step needs judgment (decided 2026-11-18): `situation` says whether the add command
  // failed or wrote files nobody has read yet, `log_file` holds what it printed.
  migrate: ['job', 'branch', 'situation', 'log_file', 'spec'],
  // Wraps the prompt of the phase that was interrupted, which is `task`. `regrounding` is what a
  // fresh session is told about the work so far; it is empty when the old session is resumed.
  recover: ['job', 'branch', 'regrounding', 'task'],
  // The park triage (decided 2026-11-21): `reason` is the park's reason; `history` the job's ledger,
  // one line per entry; `sessions` every session with what it cost and the last ones' final words;
  // `transcripts_dir` where the job's transcripts are copied for it to read; `links` the real
  // addresses a step may name; `pull_request` the pull request and its red checks; `person_actions`
  // what a person can do with a parked job, which the runtime keeps.
  triage: ['job', 'branch', 'spec', 'reason', 'history', 'sessions', 'transcripts_dir', 'links', 'pull_request', 'person_actions'],
  // The spec review at intake (DESIGN.md section 14, item 12), before there is a job: `repo` and
  // `base_branch` say what the session's checkout is, `spec` is the issue as the job would get it,
  // with its attachments listed, and `answer_shape` is the JSON the runtime reads, which it keeps.
  spec_review: ['repo', 'base_branch', 'spec', 'answer_shape'],
} as const;

export type PhasePrompt = keyof typeof PHASE_PROMPTS;

/**
 * The prompt of the teampack learning job (DESIGN.md section 14, item 11, decision (f)), at
 * `prompts/phases/learn.md`. Required only when the runtime config names a `teampack_repo`, and
 * checked like the others whenever it is there. `comments` are the people's review comments since
 * the last run, each with its id, its pull request, and its author; `standards` names every file
 * under `standards/` with its heading; `turned_down` lists the rules people did not take, never to
 * be proposed again; `open_rules` lists the rules already in the open pull request.
 */
export const LEARNING_PROMPTS = {
  learn: ['comments', 'standards', 'turned_down', 'open_rules'],
} as const;

export type LearningPrompt = keyof typeof LEARNING_PROMPTS;

/** Every prompt the runtime fills, by name, with the values each is given. */
const ALL_PROMPTS: Record<PhasePrompt | LearningPrompt, readonly string[]> = { ...PHASE_PROMPTS, ...LEARNING_PROMPTS };

/**
 * Placeholders a prompt must use, since the pipeline depends on the agent having been told: a
 * reviewer that is not shown its earlier findings raises them again, one not told what to review
 * reviews too much, and an engineer that is not told which findings to answer cannot answer them.
 */
export const REQUIRED_PLACEHOLDERS: Partial<Record<PhasePrompt | LearningPrompt, readonly string[]>> = {
  // An engineer not told how to run the tests ignores what the repository chose.
  implement: ['test_runs'],
  build_repair: ['test_runs'],
  // An engineer not told which tests fail on the base too tries to fix the base in its branch.
  fix_ci: ['test_runs', 'also_on_base'],
  resolve_conflict: ['test_runs'],
  resolve_rebase_conflict: ['test_runs'],
  address_review: ['review_file', 'test_runs'],
  // A reviewer not told the scope reviews the whole branch again where only new commits are due,
  // and one not shown the plan's Requirements cannot say which of them the work meets.
  review: ['changes', 'earlier_findings', 'requirements'],
  fix_findings: ['answer_ids', 'test_runs'],
  // An engineer not pointed at the review has nothing to work from.
  answer_question: ['review_file', 'comment_ids'],
  // Without the lines no test ran, the test-engineer would cover whatever it likes.
  coverage_topup: ['gaps_file'],
  // An engineer not told which tests proved nothing, or how to run them, guesses.
  fix_proof: ['test_files', 'test_runs'],
  // A foundation not pointed at the sample builds to its own taste, and one not told where the
  // manifest goes leaves the runtime no slices to run.
  foundation: ['sample_dir', 'manifest_file'],
  // A slice not told its name and folders is held to folders it never heard of.
  slice: ['slice', 'folders'],
  // An engineer not told what the add command did does not know whether to write or to check.
  migrate: ['situation'],
  // A triage not given the reason has nothing to explain, and one not given what a person can do
  // makes up steps nothing reacts to.
  triage: ['reason', 'person_actions'],
  // A spec reviewer not shown the spec has nothing to review, and one not told the answer's shape
  // writes one the runtime cannot read.
  spec_review: ['spec', 'answer_shape'],
  // A learner not shown the comments has nothing to learn from, one not shown the standards cannot
  // place a rule, and one not shown what was turned down or is already proposed proposes it again.
  learn: ['comments', 'standards', 'turned_down', 'open_rules'],
};

/** The placeholders a prompt must use and does not. */
export function missingPlaceholders(name: PhasePrompt | LearningPrompt, text: string): string[] {
  const found = [...text.matchAll(PLACEHOLDER)].map((match) => match[1]!);
  return (REQUIRED_PLACEHOLDERS[name] ?? []).filter((placeholder) => !found.includes(placeholder));
}

type Values<P extends PhasePrompt | LearningPrompt> = P extends PhasePrompt
  ? Record<(typeof PHASE_PROMPTS)[P][number], string>
  : P extends LearningPrompt
    ? Record<(typeof LEARNING_PROMPTS)[P][number], string>
    : never;

const PLACEHOLDER = /\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g;

/** The placeholders in a prompt that the runtime has no value for. A typo must not reach an agent as `{{jobb}}`. */
export function unknownPlaceholders(name: PhasePrompt | LearningPrompt, text: string): string[] {
  const known: readonly string[] = ALL_PROMPTS[name];
  const found = [...text.matchAll(PLACEHOLDER)].map((match) => match[1]!);
  return [...new Set(found.filter((placeholder) => !known.includes(placeholder)))];
}

/** Fill a prompt's `{{placeholders}}`. A value is put in as it is, and is not searched for placeholders itself. */
export function renderPrompt<P extends PhasePrompt | LearningPrompt>(_name: P, text: string, values: Values<P>): string {
  const lookup = values as Record<string, string>;
  return text.replace(PLACEHOLDER, (whole, key: string) => lookup[key] ?? whole);
}
