# Writing a teampack

A teampack is the part of AgentsAtWork that is yours: which agents run, on which tool and model, what
they are told, the standards they follow, and every limit. The runtime, the state machine, and the
safety rules are not in the teampack and are not yours to change; needing to change one is a bug to
report.

Start from `teampacks/example`: copy the folder, point `teampack:` in `agentsatwork.yaml` at the copy, and
change it. `agentsatwork doctor` loads the teampack and names every problem, and `agentsatwork onboard`
walks you through it in your own agent tool.

```
my-teampack/
  teampack.yaml                  roles, phases, caps, budget, gates
  agents/<role>.md           one agent definition per role
  prompts/phases/<name>.md   one task prompt per phase the runtime runs
  prompts/test_runs/*.md     how the engineer runs the tests: scoped.md and whole_suite.md
  standards/*.md             your team's standards (optional)
  skills/<name>/SKILL.md     skills a role may use (optional)
  samples/<stack>/           the reference sample greenfield jobs follow (optional)
```

Every key in `teampack.yaml` and in each front matter must be written. A key that is missing,
misspelled, or of the wrong type refuses to load, and every problem is reported at once, with the
file and the key. The one exception is a role's `effort`, which may be left out (see below).

## teampack.yaml

```yaml
name: acme
version: 1

roles:
  engineer:
    harness: claude-code       # claude-code, codex, or opencode
    model: claude-opus-5-5     # the model name the harness takes
    # effort: high             # optional: how hard the model thinks, as the harness takes it
    max_turns: 200             # turns of one session before it stops
    timeout_min: 45            # wall clock of one session before it is killed
    skills: [write-migration]  # skills/<name>/SKILL.md, for this role only
  reviewer:
    harness: codex
    model: your-codex-model    # any model the harness's login offers
    max_turns: 80
    timeout_min: 20
    skills: []
  spec-reviewer:               # reviews every issue before it becomes a job; required, read-only
    harness: claude-code
    model: claude-haiku-5-5    # a small model is enough for this check
    max_turns: 30
    timeout_min: 10
    skills: []
  interviewer:                 # the dashboard's interviews; leave it out to turn them off
    harness: claude-code       # a harness that can continue a session
    model: claude-opus-5-5
    max_turns: 60              # turns of one reply in the chat
    timeout_min: 15            # wall clock of one reply in the chat
    skills: []
  learner:                     # the teampack learning job's session; needed only with a teampack_repo
    harness: claude-code
    model: claude-sonnet-5-5
    max_turns: 30
    timeout_min: 15
    skills: []

reviewers: [reviewer]          # roles that run in each review round; more than one for several reviewers
fix_severity: Low              # Critical, High, Medium, or Low: the least severe finding sent back to be fixed

phases:                        # which role runs which phase; every phase must be listed
  generate: engineer
  implement: engineer
  build_repair: engineer
  migrate: engineer
  tests: engineer
  coverage_topup: engineer
  fix_proof: engineer
  fix_findings: engineer
  fix_ci: engineer
  address_review: engineer
  answer_question: engineer
  resolve_conflict: engineer
  triage: reviewer             # explains a park to a person; must be a read-only role

routes: []                     # overrides by changed path, first match wins

caps: { ... }                  # see Caps and budget
coverage_target: 75
coverage_gate:
  greenfield: true
  brownfield: false
```

A role runs on any harness this runtime has, and roles may mix them. For OpenCode the model is
written as `provider/model`. Whether a role may change files is written in its agent file, not
here.

`effort` sets how hard a role's model thinks, so a role can run the same model faster or more
cheaply. It is the one role key that may be left out: a role without it passes no effort setting,
and its agent tool uses its own default. Any text that is not empty is accepted, and the value goes
to the agent tool exactly as written; the runtime keeps no list of valid values. Write a value the
role's agent tool accepts: if the tool refuses it, the session fails with the tool's own message.
An `effort` that is empty or not text refuses to load, naming the role. Each harness receives it as:

| Harness       | Option                                  |
|---------------|-----------------------------------------|
| `claude-code` | `--effort <value>`                      |
| `codex`       | `-c model_reasoning_effort="<value>"`   |
| `opencode`    | `--variant <value>`                     |

`routes` send some phases to another role when the change touches certain paths:

```yaml
routes:
  - { paths: ["web/**"], role: frontend-engineer, phases: [fix_findings, fix_ci] }
```

`fix_severity` decides how many findings go back to the engineer. `Low` sends every finding back;
`High` sends only Critical and High, and the rest are reported in the pull request and left as they
are. A lower setting means more fix rounds, each a paid session and a paid review.

## Agents

`agents/<role>.md` defines one role. Its front matter has three keys, and the rest of the file is the
role's prompt, given to the agent as its system prompt in every session the role runs.

```markdown
---
name: engineer                 # must be the role's name in teampack.yaml
description: Implements a spec, and fixes what the build, the reviewers, CI, and people report.
read_only: false               # true: the agent may not change files or commit
---

# Engineer

You implement one spec in one repository. ...
```

`read_only` is the only permission an agent file states. Each harness turns it into its own
settings: a read-only role is denied the editing tools, `git add`, and `git commit`. Every role,
read-only or not, is denied pushing, the code host's CLI, network fetchers, web access, and reading
credential files. A tool list is refused: the runtime decides what a role's tools may do.

Write the role prompt for the role, not for one task. Say what the agent is given, how it works in
your team, what it never does, and what to do when stuck. Task-specific instructions belong in the
phase prompts.

## Phase prompts

Each phase the runtime runs has a task prompt in `prompts/phases/<name>.md`, sent as the first
message of the session. The runtime fills in `{{placeholders}}` before sending it. A prompt may use
only the placeholders its phase is given, and some must be used, since the pipeline depends on the
agent having been told. A prompt that uses an unknown placeholder, or leaves out a required one,
refuses to load.

| Prompt | Given | Must use |
|---|---|---|
| `plan` | job, branch, spec | |
| `implement` | job, branch, spec, test_runs | test_runs |
| `build_repair` | job, branch, failed, log_file, test_runs | test_runs |
| `review` | job, branch, base_branch, changes, earlier_findings, requirements, spec | changes, earlier_findings, requirements |
| `fix_findings` | job, branch, findings_dir, fix_severities, answer_ids, spec, test_runs | answer_ids, test_runs |
| `fix_ci` | job, branch, base_branch, failed_checks, also_on_base, log_file, spec, test_runs | test_runs, also_on_base |
| `resolve_conflict` | job, branch, base_branch, conflicted_files, spec, test_runs | test_runs |
| `resolve_rebase_conflict` | job, branch, base_branch, conflicted_files, spec, test_runs | test_runs |
| `address_review` | job, branch, reviewers, review_file, spec, test_runs | review_file, test_runs |
| `answer_question` | job, branch, reviewers, review_file, comment_ids, spec | review_file, comment_ids |
| `coverage_topup` | job, branch, base_branch, coverage, target, gaps_file, spec | gaps_file |
| `fix_proof` | job, branch, test_files, code_files, log_file, spec, test_runs | test_files, test_runs |
| `foundation` | job, branch, spec, sample_dir, manifest_file | sample_dir, manifest_file |
| `slice` | job, branch, spec, sample_dir, manifest_file, slice, folders, depends_on | slice, folders |
| `tests` | job, branch, spec, sample_dir, manifest_file | |
| `finalize` | job, branch, spec, sample_dir, manifest_file | |
| `migrate` | job, branch, situation, log_file, spec | situation |
| `recover` | job, branch, regrounding, task | |
| `triage` | job, branch, spec, reason, history, sessions, transcripts_dir, links, pull_request, person_actions | reason, person_actions |
| `learn` | comments, standards, turned_down, open_rules | all four; the file is required only with a `teampack_repo` |
| `spec_review` | repo, base_branch, spec, answer_shape | spec, answer_shape |

A value is put in as it is and is not searched for placeholders itself.

A conflict is settled by the role `phases.resolve_conflict` names, with one of two prompts. Once
the pull request is open, the base branch is merged into the job's branch, and `resolve_conflict`
asks the engineer to finish that merge and commit it. Right before the first push, the branch is
rebased on the base instead, and `resolve_rebase_conflict` asks the engineer to settle each stop,
`git add` the files, and go on with `GIT_EDITOR=true git rebase --continue` until the rebase is
finished; `conflicted_files` lists the first stop's files. The pipeline checks afterwards that the
merge was committed, or that the rebase is finished with the base under the branch.

`{{also_on_base}}` in `fix_ci` lists the failed tests that fail on `{{base_branch}}` as well, one
`` - `name` `` line each, or says `(none)`. A job whose failed tests all fail on the base waits for
the base to be fixed and runs no CI fix; when only some do, the fix runs, and the prompt should tell
the engineer to leave those alone rather than fix the base in its branch.

`fix_proof` runs when the round's changed tests still pass with its code undone, so they would pass
without the change too. `{{test_files}}` and `{{code_files}}` list the tests that were run and the
code that was undone, one `` - `path` `` line each, and `{{log_file}}` holds what the tests printed.
The prompt should ask the engineer to change only tests, to see each one fail without the change
and pass with it, and to say so in the Test plan; the runtime proves the round again after the build
gate.

`{{test_runs}}` is how the engineer runs the tests in its session, in your words. Write it twice:
`prompts/test_runs/scoped.md` for a repository whose `.agentsatwork.yml` says
`whole_suite_in_session: false` (only the tests for what changed; the build gate runs the whole
suite), and `prompts/test_runs/whole_suite.md` for one that says `true` (the same, plus the whole
suite once before the session finishes). Both files are required, and neither may use a placeholder.

Every session that changes code must leave `.agent/pull-request.md` with a `## Summary` (what was
done and why) and a `## Test plan` (how it is known to work; for a bug fix, the regression test
failing before the fix and passing after). The runtime puts both in the pull request's description
as the engineer's account. The build gate checks the file first, asks the session that ran last once
more when a section is missing or empty, and parks the job when it still is. The example teampack's
`implement` and `finalize` prompts write the file, and the fix prompts keep it current; keep that in
your own prompts.

Some prompts end by asking for one JSON object as the agent's final message, and the runtime reads
that object: `review`, `fix_findings`, `address_review`, and `answer_question`. The `foundation`
prompt asks for a slice manifest written to `{{manifest_file}}`, and `plan` for a plan at
`.agent/plan.md`, which session recovery reads. Change the words around these as you like; keep the
shapes exactly as the example teampack has them, or the runtime cannot read the answer and the job
parks.

The plan, and for a greenfield job the foundation, must write the spec's requirements in
`.agent/plan.md` under a heading that starts with `Requirements`, as a numbered list (`1. ...`,
`2. ...`). The runtime checks the list as soon as that step ends, asks the same session once more
when it cannot read it, and parks the job when it still cannot. Every reviewer is shown the list as
`{{requirements}}` and must say of each number whether it is `done`, `missing`, or `deferred` (put
off by the spec's own words), and may add requirements of the spec the list leaves out as `S1`,
`S2`, and so on. A requirement marked missing needs a finding that names it, so it goes back to the
engineer like any other finding. The job's page on the dashboard shows each round's list.

The `triage` prompt explains a park to a person who does not know the pipeline. It runs at every
park but the one after an agent tool's usage limit, which the runtime lifts by itself, and before
anyone is told: the notification, the issue's comment, and the job's page carry what it answers.
It is the only session allowed to search and fetch the web, and only a read-only role may run it,
so `phases.triage` naming a role that may change files refuses to load, and it is never routed.
`{{person_actions}}` is the runtime's own list of what a person can do with a parked job and what
the pipeline does after each action; keep it in, since the steps may name only those actions. Add
your team's own advice around it, such as where to ask for help. The answer is one JSON object, a
headline, a summary, and numbered steps whose last one says what Resume does and costs; keep its
shape as the example teampack has it. An answer that cannot be read is asked for once more, and then
the park is told without an explanation, saying why. The triage runs whatever is left of the
budget, and its cost is booked to the job.

### The learner and `learn.md`

A teampack in a GitHub repository of its own (`teampack_repo` in the runtime config, see
[operations.md](operations.md)) can learn: once a week the teampack learning job reads the review
comments people wrote on the pipeline's pull requests and proposes rules for `standards/`, as a pull
request on the teampack's repository that a person reviews. Its one session runs on a role of its
own, `learner`, with its own tool and model, so a team can give it a cheaper or a stronger one, and
its instructions are `prompts/phases/learn.md`. Both are required when the runtime config names a
`teampack_repo`, and may be left out otherwise; whenever they are there they are checked. The
`learner` only reads: its agent file must say `read_only: true`, since the runtime writes the
proposed rules itself. It is not in `phases`: no job step runs it.

`learn.md` is given `{{comments}}` (each comment with its id, its pull request, and its author),
`{{standards}}` (every file under `standards/` with its heading), `{{turned_down}}` (the rules people
did not take, never to be proposed again), and `{{open_rules}}` (the rules already in the open pull
request), and must use all four. The answer is one JSON object with at most five rules, each with
the file it goes in and the comments it rests on; keep its shape as the example teampack has it.
The runtime checks every answer in code: a rule needs comments from at least two different pull
requests, and a proposal may only add a new `.md` file under `standards/` or add lines at the end of
one.

### The spec reviewer

Every issue is reviewed before it becomes a job, on a role of its own, `spec-reviewer`, with
`agents/spec-reviewer.md` and `prompts/phases/spec_review.md`. All three are required, and the agent
file must say `read_only: true`. It is not in `phases`: it runs at intake, before there is a job.

The review asks one question: can the agents build this work and prove it works with what they will
have? A job's sessions have the repository, the files attached to the issue, and the tools the
repository installs. They have no internet, no outside service or API, no key or secret, and no
person who can do a step for them while the job runs. An issue whose work, or whose proof, needs one
of those is refused, with a comment that says what is missing, why, and how a person supplies it:
attach it to the issue, add it to the repository, or move that part to a follow-up issue. A step
after the merge is not refused.

The session reads the issue as the job would get it (`{{spec}}`), with its attachments in
`.agent/attachments/`, in a read-only checkout of `{{repo}}` on `{{base_branch}}`. It runs on the
logins of the person the job would run for, and without the web. Its answer is one JSON object,
which the runtime describes to it as `{{answer_shape}}`; keep that placeholder in. An answer that
cannot be read is asked for once more in the same session; a second one that cannot be read, or a
session that fails, refuses the issue and says the review gave no answer. Assigning the coder to the
issue again then reviews it again.

A text is reviewed once: the verdict is kept with a fingerprint of the issue's title and text, and
its parent's for a sub-issue, so reading the issue every minute costs nothing more. A refused text
stays refused, whatever changed in the repository: the refusal tells the person to edit the issue.
Edit the issue and the new text is reviewed; a review under way of the old text is stopped and thrown away. An
accepted review is the job's first session, counted in its cost and budget and shown on its
Sessions tab. A refused one counts on the People page, as interviews do.

Since the review cannot see what a session would reach, say plainly in your agent files that no
session has the internet, so the engineer and the reviewers never plan on it either. The example
teampack's `engineer.md` and `reviewer.md` do.

### The interviewer

The dashboard's interviews (see [operations.md](operations.md), The dashboard) run on a role of
their own, `interviewer`, with `agents/interviewer.md`. A teampack without the role has interviews
off: the Interviews page says so and how to turn them on, and starts or continues none. When the
role is there, its agent file must say `read_only: false`, since the interviewer writes the TRD; a
read-only interviewer refuses to load. It is not in `phases`: no job step runs it.

Each reply in the chat is one run of an agent session, and the next reply continues the same
session, so the role's harness must be able to continue one; `max_turns` and `timeout_min` bound
one reply, not the whole interview. The session's system prompt is the agent file's body, then the
conversation the step follows (`interview` for something new, `plan` for a change, `validate` for
the check), then the runtime's note on talking through a page. The conversations are built into
AgentsAtWork, the same ones the terminal commands run, so the agent file is the place for your
team's own guidance: how you write TRDs, words to use or avoid, what to ask about. Keep the role
prompt off the steps themselves: the conversation says what to do and when.

Write prompts that work for every harness. Say "run the build", "read the file", "commit"; never
name one tool's commands or features.

## Standards

Markdown files in `standards/`. Before every session the runtime copies the folder into the
worktree at `.agent/standards/`, with a generated `INDEX.md` listing each file by its first heading,
and the example prompts tell the agent to read the index and then what applies. `.agent/` is never
committed or pushed.

This is the most valuable part of a teampack: the rules your team would tell a new engineer, the ones a
review keeps coming back to. Put one subject in each file and start it with a heading that says
what it covers. Anything a tool can check (a linter, a formatter, a test) is better as a build step
in the repository than as prose here.

A teampack with no `standards/` folder is allowed.

## Skills

A skill is a set of instructions for one kind of task, offered to the roles that list it.

```markdown
---
name: write-migration          # must be its folder's name
description: Write a database schema migration when a change to the data model needs one.
---

# Write a migration

1. Find how this repository creates migrations ...
```

Before every session, only the skills of the role about to run are copied into `.agent/skills/`,
and an index of each skill's name, description, and file is added to the end of the role's prompt.
The description is what the agent sees first, so make it say when the skill applies.

## Reference samples

`samples/<stack>/` holds a small, working example of how your team builds a module on that stack:
the layout, the naming, the error handling, the tests. Greenfield jobs copy it into the worktree as
`.agent/sample/` and follow it. The folder name is a
stack id (`node`, `dotnet`, `jvm`), and `doctor` checks that the stack's adapter recognizes the
folder as a project of that stack. A greenfield job on a stack with no sample parks and names the
folder it looked for.

Keep the sample small and correct: it must build and pass its own tests, since agents copy what they
see. The example teampack's Node sample is built and tested by this repository's CI.

## Caps and budget

Every loop has a cap, and a job that reaches one parks for a person instead of failing. All are
required.

| Cap | What it bounds |
|---|---|
| `build_repairs` | Fix sessions after a failed build or test run |
| `migrations` | Migration sessions |
| `review_rounds` | Review rounds, each running every reviewer |
| `coverage_topups` | Sessions adding tests to reach `coverage_target`; reaching this cap never parks, the shortfall is reported |
| `proof_fixes` | Sessions making the round's tests fail without its change; unlike coverage, the job parks once they run out |
| `ci_fixes` | Fix sessions after red required checks |
| `human_review_rounds` | Sessions addressing a person's change request |
| `question_rounds` | Sessions answering a person's questions; past it, one comment says so and further questions are left |
| `conflict_resolutions` | Conflicts with the base branch: in the rebase before the first push, in the merge before a CI fix, and on the open pull request |
| `session_recoveries` | Times a session cut off by a crash, a turn cap, or a restart is resumed or restarted |
| `merge_queue_evictions` | Times a pull request the merge queue threw out, with nothing wrong with it, is handed over again |

The budget is the ceiling of one job, checked before every session and review round:

| Cap | Unit |
|---|---|
| `job_hours` | Wall clock since the job was made or last resumed, waiting included |
| `job_cost_usd` | Dollars, as the harness reports them |
| `job_tokens` | Input, output, and cache writes; cache reads are not counted |
| `job_turns` | Turns over all sessions |

A harness that does not report a level is held by the others: Codex reports tokens and no cost, so
`job_tokens` is what bounds it. Cache reads are left out because the agent reads its whole
conversation from the cache again on every turn: on a long session they are almost all of the
tokens (one real implement session: 41.8 million read back, 0.6 million of new work), and they are
already in the cost. A resume gives the job a fresh budget.

## Coverage

`coverage_target` is the share of changed lines the tests must run, in percent. `coverage_gate`
says which flows measure it. A repository that cannot measure says so in its own
`.agentsatwork.yml`, and then the gate does not run there, whatever the teampack says. Falling short
never parks: the role mapped to `coverage_topup` adds tests up to `coverage_topups` times, and the
pull request says what was reached.

## Checking a teampack

```sh
agentsatwork doctor
```

loads the teampack and reports every problem: a missing key, a role without an agent file, a phase
mapped to no role, a route naming an unknown phase, a skill whose front matter is wrong, a prompt
with an unknown or a missing placeholder, a sample folder no stack recognizes, a role whose harness
this runtime does not have, and whether each harness is installed and logged in.
