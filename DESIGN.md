# AgentsAtWork: design brief

The name is final (decided 2026-09-19): AgentsAtWork, described as an open source software factory.
npm package `agentsatwork`, CLI command `agentsatwork`, repo config file `.agentsatwork.yml`, runtime
config `agentsatwork.yaml`. The package name was free on npm when checked.

A stack-agnostic pipeline that turns a ticket or spec into reviewed, merged pull requests, driven by
specialized coding agents, with a deterministic runtime that survives crashes and runs many jobs at
once. It merges two earlier systems: an earlier tool (Claude Code skills, agents, hooks, and Workflow
scripts, company-specific) and an earlier pipeline (a .NET saga runtime around headless Claude
Code). This document fixes what v1 is, what it is not, and the contracts the code is built against.

Status: draft 1, 2026-09-05. Decisions recorded here were made in conversation and are binding
until changed in this file.

## 1. Goals and non-goals

Goals

- Any stack. .NET, Node, JVM, Python on day one through stack adapters; more by adding an adapter.
- Any company. Company knowledge lives in a teampack the adopter writes: agent roles, standards, rules.
  The runtime contains no company rule and no stack command.
- Any harness and model. Sessions run through coding-agent CLIs behind an adapter. Model, effort,
  and turn limits are configured per role. This includes the conversational front end: a user with
  only Codex, or only OpenCode, can run every conversation the pipeline offers.
- Durable. A job is a row. Restarting the runtime, or the machine, loses no job and resumes
  interrupted sessions.
- Concurrent. Many jobs run at once, each in its own git worktree, under a configurable cap.
- Deterministic control flow. No LLM ever decides what happens next. LLMs run only inside agent
  sessions, and every session result is parsed by code before it can change state.
- Safe by default. Dry run on, credentials never reach agents, every outward write is gated,
  every loop is capped, every cost is booked.
- Open source, Apache-2.0, no content from the earlier systems' private code anywhere in the repository.

Non-goals for v1

- A hosted or multi-tenant service. v1 is a self-hosted runtime, one team per deployment.
- Windows. AgentsAtWork is built and tested on macOS and Linux only (decided 2026-09-19). No promise
  is made about Windows or WSL until someone has actually tried it; the README says macOS and Linux
  and nothing more.
- Our own agent loop on raw model APIs. Harness adapters only.
- GitLab, Bitbucket, Jira, Linear adapters. Interfaces exist; only GitHub ships.
- A web UI for the conversational front end. Conversations run in the user's own coding-agent CLI.
- Self-improvement and fix-triage loops from the earlier pipeline. Kept for after v1 (decided
  2026-09-19), targeting the adopter's teampack, not the runtime. The ledger captures their evidence from
  day one so adding them later is a feature, not a rebuild (section 10).
- Gamification of any kind: no leaderboards, points, records, wall page, or per-person fact tables.
  Metrics stay aggregate and anonymous. Decided 2026-09-19.
- An MCP server. The dashboard, the report, and the JSON endpoints are the read surface. Decided
  2026-09-19.

## 2. Two flows, one runtime

Work enters one of four ways:

| The person has | They run | Handed to the runtime |
|---|---|---|
| An idea, no PRD yet | `draft`, then one of the next two | see below |
| A PRD for something new | `interview`, then `validate` | a TRD, as a greenfield spec |
| A PRD for a change to existing code | `plan` | a change plan, as a brownfield spec |
| A ticket, or a finished spec file | nothing: assign the ticket to the pipeline, or `submit` the file, which files it as such a ticket | the ticket |

Both flows share intake, worktrees, the local review loop, PR handling, and merge.

The inbox is dropped (decided 2026-11-21, asked while deciding section 14 item 6): every job comes
from an issue tracker (GitHub Issues now; Jira, Linear, or another like them through the tracker
interface), and there is no spec folder on the runtime's machine. Kristian's reasoning: much of what
the runtime does lives on the issue (the status labels, the comments as the job moves, what people
write after a park, closing the issue to cancel, the park's explanation, and the issues the
post-merge checks file), and a folder has none of it, so every feature would carry a second, poorer
path. The alternatives were the inbox as a full way in, or kept for trying out and tests only.
`submit` stays (decided 2026-11-21) and files the spec as an issue on the repository the spec
names, with the person's own login, assigned to the coder account, after checking the spec as now;
it runs from any machine with that login, the conversations still end by offering it, and the issue
belongs to the person who asked for the work. For Jira and Linear it goes through their tracker
adapter once those exist. The alternatives were no `submit`, the person filing the issue by hand,
and filing with the coder account's token from the runtime's machine. The first dry run's job comes
from an issue `setup` files in the playground repository (decided 2026-11-21), from an example spec
shipped with the runtime, with the person's login and the same code as `submit`; the dry run takes
it, and `setup` offers to close it at the end. The alternatives were the person filing it by hand,
and a command that runs a spec with no issue in dry run only, which would bring the inbox back
under another name. Built the same day (assumption 97); `setup` itself is not built yet.

Brownfield: a change to an existing repository. A spec (from a ticket, a file, or the change-planner
skill) enters. An engineer agent implements it. The local review loop runs to convergence. One PR is
opened. CI failures, human reviews, and conflicts are handled until merge.

Greenfield: a new service or module inside a repository. The spec is a TRD. The engineer generates in
scoped passes (foundation, one pass per slice, tests, finalize), following the company's reference
sample (section 15, closed 2026-11-09). There is no plan step before the foundation (decided
2026-11-09, the earlier tool's way): the foundation session reads the spec and the sample, writes the
shared parts, and ends by writing the slice manifest, so deciding the bones and the slices is the
plan, and the slices are stated in one place. The other choice was a plan session first, as in
brownfield, which costs a session and would state the slices twice. The local review loop runs. One PR is opened, then the same PR handling as brownfield.

Every job opens exactly one pull request, greenfield included (decided 2026-09-19). The earlier tool split a
new service into a stack of PRs (foundation, one per slice, gateway) because a human cannot review
thousands of lines at once. Here the reviewers are agents, so the size of one PR does not matter, and
dropping the split removes the splitter, per-branch compile checks, coalescing, and the question of
how a stack gets merged.

It also removes the foundation gate (decided 2026-09-19). The earlier tool built the foundation alone only
because the foundation shipped as the first PR of the stack, so it had to compile with zero slices
present; that check never failed a run, it only decided the PR shape. With one PR the rule has no
purpose and would do harm: a foundation file that names a type living in a slice is fine code here,
and a foundation-only build would flag it and spend a repair session on nothing. The build gate after
all generation is the first compile. Generation in passes stays, for the reasons the earlier tool gives that
never involved the split: a lost session costs one pass, not the service, and no two passes touch the
same file. The runtime holds a slice pass to that (decided 2026-11-09): after the pass it lists the
files the pass changed and compares them with the slice's `folders` in the manifest; a file outside
it sends the same session back once with the list, to move it or leave the shared wiring to the
finalize pass, and a second miss parks the job, as an unreadable verdict does. The foundation's
files, such as the one that registers routes, are changed only by the foundation and finalize
passes. The other choices were a rule in the prompt that nothing checks, and no rule.

Each slice pass writes its slice's tests as well as its code (decided 2026-11-09, the earlier tool's way),
so a slice is tested as soon as it is written, by the session that knows it best; a slice therefore
usually owns two folders, its code and its tests. The test-engineer's tests pass then checks that
every slice has tests and adds the tests that span the module, such as the spec's rules. The other
choice was the test-engineer writing every test in the tests pass, more independent, but with
nothing tested until every slice is done and every test lost with that one pass. If M3 runs show that a broken base found late is expensive, an early build can be added
then, with evidence.

The greenfield-specific machinery (scaffold, slice manifest, scoped generation passes) is the last
milestone inside v1. Brownfield proves the runtime first.

## 3. Architecture

```
conversations (any harness)  runtime (Node, TypeScript)                 adapters
draft      ─┐                ┌──────────────────────────────┐          harness: claude-code, codex, opencode
interview   ├─ spec ────────▶│ intake · jobs · state machine │◀────────▶ stack:   dotnet, node, jvm, python
validate    │                │ worktrees · sessions · ledger │          tracker: github (linear, jira later)
plan · onboard ─┘            │ effects · caps · dashboard    │          forge:   github (gitlab later)
  ▲                          └──────────────────────────────┘
  │ launched interactively               ▲
  │ through the harness adapter          │ reads
  └──────────────────────────────── teampack (agents, standards, rules, samples)
```

Written in TypeScript, compiled to JavaScript (decided 2026-09-19): the adapter interfaces and the
teampack schema are contracts third parties code against, and types make them checkable.

Built with npm (decided 2026-09-19), on the current Node LTS. That means Node 24 or newer (decided
2026-09-19): one version to test, and `package.json` requires it. Node 22 is not supported even while
it is still maintained; Kristian kept this on 2026-11-28, when the trial server's Ubuntu 26.04
offered only Node 22 (it leaves maintenance at the end of April 2027). npm ships with Node, so a contributor or
adopter clones the repo and runs `npm install` with nothing else to set up. The project is a single
package with few dependencies, where pnpm's advantages do not apply; switching later is mechanical if
it grows into several packages. This is separate from what adopters use: the Node stack adapter
detects npm, pnpm, or yarn from the target repo's lockfile. The sample repo uses npm as well.

YAML is parsed with the `yaml` package (decided 2026-09-20). Node has no YAML parser, and YAML is the
format of the runtime config, the repo config, `teampack.yaml`, and spec front matter. `yaml` has no
dependencies of its own and ships its types (checked against the npm registry), follows YAML 1.2 so
the word `no` stays a string, and reports errors with line and column, which matters for files
adopters write by hand. With Kysely it is one of two runtime dependencies.

Tests run on vitest (decided 2026-09-19). It runs TypeScript test files directly with no compile step,
and it is a development dependency only: adopters never install it. Node's built-in test runner was
the alternative; it adds nothing to install but does not understand TypeScript without extra steps.

One process. It owns the database, the state machine, the worktree pool, and the session pool. It
spawns one harness subprocess per active session. Adapters are in-process modules behind interfaces
(section 6). Nothing else runs: no broker, no separate scheduler, no sidecar.

Multiple runners against one Postgres are supported by leases (section 8), not required.

### Repository layout

```
src/
  runtime/        state machine, job store, worktree manager, session runner, effects, caps, ledger,
                  dashboard, invariants
  adapters/
    harness/      claude-code/  codex/  opencode/
    stack/        dotnet/  node/  jvm/  python/
    tracker/      github/  (linear/  jira/)
    forge/        github/  (gitlab/)
teampacks/
  example/        neutral teampack: engineer, reviewer, test-engineer agents; standards; rules;
                  a Node reference sample for greenfield
conversations/    draft, interview, validate, plan, onboard: harness-neutral dialogue scripts (Markdown)
shims/            optional thin wrappers: claude-code/ (skills), codex/ (custom prompts), opencode/ (commands)
docs/             teampack authoring guide, adapter authoring guide, operations
test/             unit, adapter conformance suites, an end-to-end run against a sample repo
```

Adapters sit beside the runtime, not inside it (decided 2026-10-03), so the folders show what is core
and what is a plug-in. All compiled code is under `src/`, which keeps the build one step: `src/`
compiles to `dist/`, and the command is `dist/runtime/cli.js`. The first draft had `runtime/` and
`adapters/` at the top level.

## 4. Core concepts

Job. One unit of work from spec to merge. Identified by a UUID, and named by the runtime with the
first 8 characters of it (decided 2026-10-17): the name is what its folders, worktree, and branch
are called by, and what the dashboard and the pull request show. A spec no longer carries an id of
its own. A hand-written id cannot be kept unique by twenty or fifty people, and a ticket already
has a key, which goes in `tracker_ref` and names nothing. A job's branch is
`agentsatwork/<name>-<the title in a few words>`, so no two jobs ever share a branch on the code
host. An exact copy of a spec whose job has not ended is refused, by a hash of the spec's text
(line endings and spaces at line ends do not count); once that job has ended, the same spec makes a
new job with a name of its own. The alternatives were names taken from the source's own key where
it has one (a ticket's), and keeping the author's id as the earlier pipeline does for its files.
Jobs from before 2026-10-17 keep their spec id as their name.

The details, as built and accepted (2026-10-19). A name that clashes with an existing one draws a
new id, twice at most. The branch's title part is the title in lower case, letters and digits only
(accents dropped), joined by hyphens, cut at a hyphen to 40 characters, and left out when nothing is
left. The hash covers the whole file, front matter included, so the same text for another repository
or with other settings is another spec; blank lines at either end do not count either. An `id` line
in a spec is refused with its own message, so an old spec is noticed. A job made through the dev
endpoint has no spec file and no hash, so it is never refused as a copy. When the runtime stopped
between making a job and filing its spec, the same file is filed under that job when it is seen
again. Phase prompts name the job with the placeholder `job`, the pull request description begins
with `Job <name>`, and the dashboard's first column is the job's name. Migration `0008_job_name`
renames `jobs.spec_id` to `name`, unique among all jobs, and adds `spec_hash`, unique among jobs that
have not ended.

Near duplicates are not caught yet, and are planned (decided 2026-10-17): several people may write
specs for the same feature that are alike but not the same. An agent at intake would read a new
spec beside the specs of the jobs that have not ended and say whether it overlaps one, and how.
Its judgement can be wrong both ways, so it never refuses: it holds the new job for a person,
saying which job it looks like. Whether two such specs are both wanted is a person's call. Two
specs that touch the same code without describing the same thing are not duplicates; they meet as
a merge conflict, which the pipeline resolves.

Spec. Markdown with YAML front matter. Required: `title`, `repo`, `flow` (`brownfield` or `greenfield`), `auto_merge` (`true` or `false`), `approval`
(`required` or `not_required`). Information only, may be left out: `author`, `tracker_ref`. Any other
key is refused, `id` with a message saying the runtime names the job. `title` was information only until 2026-10-04; it is now the title of the job's pull
request, so it changes what the runtime does and must be written, as one line that is not empty. Body is the PRD, TRD, or change plan, and may not be empty.

Two keys of the first draft are gone (2026-10-03). `target_branch`: the base branch has one source,
the repository's own `.agentsatwork.yml` (section 6). `teampack_overrides`: its shape was never designed,
and a spec overriding the teampack would give teampack settings a second source; this one is a working
assumption (27 in section 15).

Session. One harness subprocess run for one role. Has a caller-chosen id persisted before spawn, a
transcript file, a parsed result, and a cost.

Role. A named agent definition from the teampack (engineer, reviewer, test-engineer, plus any roles the
adopter adds). Each role maps to a harness, a model, and limits. The runtime never hardcodes which
role runs a phase: the teampack's phase map decides (section 7), so the number of agents is whatever the
teampack defines.

Effect. An outward action the state machine wants performed (push, open PR, post review, comment,
enqueue session). Recorded in the same transaction as the transition, executed afterward,
idempotent by effect id.

Ledger. Append-only job events: every state change, session start and end, gate result, effect
execution, human interaction. The dashboard, reports, and metrics read only the ledger and job row.

## 5. The state machine

Adapted from the earlier pipeline, extended with the earlier tool's pre-PR gates. States are exhaustive; a job
is always in exactly one.

### States

| State | Meaning | Session running |
|---|---|---|
| `Received` | Spec accepted, job row created | no |
| `PreparingWorktree` | Clone or fetch, worktree add, teampack materialized into worktree | no |
| `Generating` | Greenfield only: scoped generation passes | yes |
| `Implementing` | Brownfield: engineer implements the spec | yes |
| `BuildGate` | Stack build, then tests; repair loop on failure of either | yes (repair only) |
| `Migrating` | Stack migration step, no-op when the adapter says so | yes |
| `Reviewing` | All configured reviewers run, findings written | yes |
| `Fixing` | Engineer fixes the findings at the teampack's `fix_severity` or more severe | yes |
| `CoverageGate` | Once after review converges, in the flows the teampack names, where the repository can measure | yes (top-up only) |
| `ProvingTests` | Just before each push: the round's code is undone in a throwaway copy and its changed tests must fail | yes (fix_proof only) |
| `AwaitingApproval` | Opt-in: parked before the first push, showing the diff and the planned PR | no |
| `OpeningPullRequest` | Rebase the branch on a base that moved, then push the branch, open the PR, request external review | no |
| `AwaitingCi` | Polling checks on the PR | no |
| `Approving` | Green: the reviewer account approves, after a review of any commits since the last round | no |
| `CheckingBase` | A red required check: the base branch's CI on the base commit the branch contains is read and compared | no |
| `WaitingOnBase` | Every failed test fails on the base too: waits, spending no CI fix, until the base passes again | no |
| `FixingCi` | Engineer fixes a red check from trimmed logs | yes |
| `AddressingReview` | Engineer addresses a human or external review | yes |
| `AnsweringQuestion` | Reply-only session for a review comment that asks a question | yes |
| `ResolvingConflict` | Merge base into branch (rebase before the first push), engineer resolves if not clean | yes |
| `ReadyToMerge` | Green, approved, waiting on merge preconditions | no |
| `Merging` | Auto-merge enabled or merge queue entered | no |
| `AwaitingReviewer` | A person's change request is fixed and green; waits until no change request stands | no |
| `HumanDriven` | Parked, approved, a human merges | no |
| `NeedsHuman` | Parked on a fault or cap, resumable | no |
| `Merged` | Terminal | no |
| `Cancelled` | Terminal | no |

Terminal states are never left. Cancel and fault handling bind to every non-terminal state.

### Transition rules that carry the design

- Every gate has a cap from config. Hitting a cap parks in `NeedsHuman` with a reason naming the
  cap. Resume from `NeedsHuman` resets the caps and logs what was consumed.
- A park on the budget says so in plain words with the amounts, the job page's Cost card says it and
  what Resume does, and the timeline names the level (decided by Kristian, 2026-11-30; a line under
  the Resume button for every kind of park was tried and dropped, and the red box with the reason
  above the cards is left out for a park on the budget, since the Cost card says it, on a red
  background). Choices made without asking, for
  Kristian to look at: the reason reads "budget used up: cost, $25.10 of $25.00" (or time, tokens,
  turns), while a loop's park still says "cap reached"; the amounts count from the job's creation or
  latest resume, and the `BudgetExceeded` event carries them with the budget; the Cost card says
  "Stopped: budget of $25.00 used up. Resume gives a full new budget." in place of the token count,
  for all four levels; the timeline shows the reason the runtime recorded with the state
  change, for every park.
- The job list has no Cost or Loops column (decided by Kristian, 2026-11-30); both are on the job's
  page, and a parked job's reason stays under its state, in red.
- The job list shows 25 jobs per page, newest first (asked by Kristian, 2026-12-02); the figures
  above it still count every job. Choices made without asking, for Kristian to look at: the pages
  are cut in the browser from the one `GET /jobs` answer, not by the runtime; the page is in the
  address as `?page=2`, so the back button from a job returns to it; the footer shows "26–31 of 31"
  with Newer and Older buttons and "Page 2 of 2", and is left out when one page holds every job.
- The job's page has a Loops card on every job (decided by Kristian, 2026-11-30): the loop nearest its
  limit, for example "6 of 10", review rounds; on a red background when a loop's limit stopped the
  job, with "Stopped: 10 of 10 review rounds used. Resume counts from zero again." and no red box
  above the cards. Choices made without asking, for Kristian to look at: the loops that never park
  (`coverage_topups`, `question_rounds`) are left out; session recoveries show a limit of one more
  than the cap, since past it a cut-off session gets one fresh session; a job whose teampack commit
  is not loaded, as one that has ended, shows its count without a limit; a job parked before the
  ledger kept the loop (2026-11-30) keeps the red box.
- A resume also gives the job a fresh budget (decided 2026-10-04): cost, tokens, turns, and hours
  count from the job's latest resume, so pressing Resume on a job that parked on its budget is the
  person saying "spend more". The dashboard still shows what the job has spent over its whole life.
  The earlier pipeline keeps cost and its clock running over the whole job, so there a job parked on
  its cost cap parks again until someone raises the cap; this is a deliberate difference.
- `Reviewing` runs every reviewer role in parallel. Round 1 is full scope. Any code change re-runs
  every reviewer, scoped to changed files plus files with open findings. Which findings are fixed is
  the teampack's `fix_severity` (below). The loop ends when a round yields no fixable findings after all
  reviewers have seen the latest code, or at the cap.
- Which findings go back to the engineer is a teampack setting (decided 2026-10-04): `fix_severity`
  names the least severe kind that is fixed, one of Critical, High, Medium, Low, and everything more
  severe is fixed with it. The example teampack says `Low`: the engineer handles every finding. The first
  draft, like the earlier tool, fixed only Critical and High and reported the rest. The first real review
  showed what that costs: the reviewer found a real regression the engineer had introduced (a
  rejected add skipped a task id), graded it Medium, and the job went on to the pull request with
  it. The key is required like every other. The price of a low setting is more fix rounds, each a
  paid engineer session and a paid review, and a reviewer that always finds one more small thing
  would run the job into the `review_rounds` cap and park it; the reviewer's prompt therefore tells
  it that every finding it reports may be sent back, and to report only what it would stand behind.
- The engineer may decline a finding, and the reviewer is told (decided 2026-10-12). A fix session
  answers every finding it was sent: fixed, or declined with its reason. The next review round is
  handed the last round's findings with those answers, so a reviewer does not raise a declined
  finding again without having read why it was declined. When it raises one again all the same, the
  engineer gets one more round with the reviewer's new evidence; when the engineer declines the
  same finding a second time, the job parks in `NeedsHuman`, since the two disagree and a person
  has the last word. The second real try at the CI fix showed the need: the reviewer raised one
  finding in three rounds, the engineer declined it each time and committed nothing, its reason
  went into a file nobody read, and the two would have gone on to the `review_rounds` cap.
  The earlier pipeline hands the reviewer its own last summary and parks after two review rounds in a
  row without a commit; this rule counts declines of one finding in place of empty rounds.
- The example teampack's review prompt tells the reviewer that the pull request does not exist yet, and
  to leave alone what can only be done once it does, such as writing its number or its address into
  a file (decided 2026-10-20). On `SAMPLE-9` the reviewer asked for the number in the changelog, the
  engineer declined, and the second review accepted that: one fix round and one review spent on
  something nobody could do yet, and a reviewer that insisted would have parked the job. The CI fix
  added the number once the pull request was open. This is a prompt in the teampack, not code; a
  teampack decides for itself. The alternative was to leave it to the decline rule.
- The pipeline gives every finding its id (decided 2026-10-12), when it writes the findings file. A
  finding keeps its id for as long as it stays open. The next review prompt lists the last round's
  findings with their ids and the engineer's answers, and the reviewer's verdict says for each
  earlier id whether it is `resolved` or `still_open`, with new findings listed apart. A verdict
  that leaves an earlier id out is unreadable and is asked for once more, like any other unreadable
  verdict. The reviewer does not invent ids, as it does in the earlier pipeline, and the pipeline does
  not compare titles: in the run above the reviewer reworded and regraded the one finding in every
  round.
- A finding's id is the role, the round, and a number (decided 2026-10-12): `reviewer-2-1` is the
  first finding the `reviewer` role raised in round 2. It is unique within the job, the same when a
  round is run again, short enough for an agent to copy without a slip, and it shows who raised the
  finding and how old it is. A timestamp was considered and dropped: it is long, differs on every
  run, and an id has to be unique only within its job.
- The engineer answers the findings in its last message (decided 2026-10-12), one JSON object, the
  way the reviewer gives its verdict:
  `{"answers": [{"id": "reviewer-2-1", "answer": "fixed" | "declined", "reason": "..."}]}`. Every
  finding it was sent has an answer, and a declined one has its reason. An unreadable or incomplete
  answer is asked for once more in the same session, then the job parks. The earlier pipeline has the
  engineer write a prose file that code does not read; here the rule to park
  on a second decline is in code, so the answer has to be something code can read.
- How long a decline reason may be is the teampack's to say, in its `fix_findings` prompt (decided
  2026-10-12). The example teampack asks for one or two sentences with the concrete reason, as
  the earlier pipeline does. The same text goes to the reviewer and into the pull request description,
  and code cuts nothing. In the first real run the reason was ten lines, all of them printed in the
  description, and the reviewer needed far less to accept it.
- `CoverageGate` runs once, after review converges. Below target adds tests and loops back through
  `BuildGate` and `Reviewing`, bounded by its own small cap. Coverage never blocks; failing tests do.
- `ProvingTests` runs just before each push (decided 2026-11-23, section 15): after review and the
  coverage gate before the first push, and after the build gate before each later one. Tests that
  pass with the round's code undone start a `fix_proof` session within `proof_fixes`, which goes
  back through `BuildGate` (and `Reviewing`, before the first push); once the cap is spent the job
  parks. A proven round, one the check cannot tell, and one with nothing to check all go on.
- The gate is built now and tried on brownfield, ahead of greenfield (decided 2026-11-06). The
  example teampack keeps it off for brownfield, as the earlier tool does; a teampack that wants it there says
  `brownfield: true`.
- The repository says how coverage is measured, in its own `coverage` section of
  `.agentsatwork.yml`, shaped like `migrations` (decided 2026-11-06): `{ enabled: false }`, or
  `enabled: true` with a `command` that runs the tests with coverage, the `report` it writes, and
  its `format`. A repository that cannot measure never runs the gate, whatever the teampack says: the
  teampack says which flows want the gate, the repository whether it can measure. The `test` line was
  the other place for it, at the price of coverage on every pass through the build gate; the stack
  adapter was the third, and would have broken the rule that it supplies no commands.
- The report is read in one of two formats, named in the config, `lcov` or `cobertura` (decided
  2026-11-06). Node's own test runner writes LCOV and .NET's coverlet writes Cobertura by default,
  and between them they cover jest, vitest, c8, and pytest-cov too. A format is stated, never
  guessed. Java's JaCoCo and Go need a converter for now.
- What is measured is the share of the lines the job changed that a test ran (decided 2026-11-06),
  as code hosts' "patch coverage" counts it: the changed lines from `git diff` against the base
  branch, each looked up in the report. In greenfield every line is changed, so it is the whole
  project's coverage there, and one rule serves both flows. The whole report's total, as the earlier tool
  reads it, barely moves on a brownfield job, so it would fail every job in a poorly tested project
  and pass untested code in a well tested one.
- A coverage command that fails, or writes no report the pipeline can read, parks the job at once
  (decided 2026-11-06). The gate runs on the commit whose tests just passed in the build gate,
  since review commits nothing, so a failure there is almost never the code: more likely the
  command, or a test that behaves differently with coverage on. A repair session could not fix the
  command, which is read from the default branch. The `failing_tests` phase and its `test_repairs`
  cap, decided 2026-09-19 when only the coverage gate ran the tests, are therefore gone; new tests
  from a top-up fail in the build gate and are repaired there.
- Attended mode is stated in two places, and the stricter wins (decided 2026-10-03). Every spec
  writes `approval: required` or `approval: not_required`, and every repository's `.agentsatwork.yml`
  writes the same key. A job is attended when either says `required`: the person filing the work can
  ask for it per job, and a sensitive repository can insist on it for all its jobs. Neither overrides
  the other, so this is not a precedence. The spec's value is on the job row from intake; the
  repository's is added when its config is first read, at worktree preparation. An attended job stops in
  `AwaitingApproval` after the local gates pass and before anything is pushed. The dashboard shows the
  diff and the planned PR; approve continues to `OpeningPullRequest`, decline leaves the branch
  local and ends the job as `Cancelled` with the manual steps in the report. The gate itself was
  decided 2026-09-19 as opt-in with unattended as the default; since 2026-10-03 nothing is a default,
  both places must say which.
- After the PR exists, the poller drives `AwaitingCi`, `AddressingReview`, `AnsweringQuestion`,
  `ResolvingConflict`. Human CHANGES_REQUESTED reviews route to a fix session with their own cap and
  never consume the bot review budget. The pipeline never dismisses a human review.
- `auto_merge: true` enables auto-merge or enqueues when approved and the auto-merge label is still
  present. `auto_merge: false` parks in `HumanDriven`. Adding the auto-merge label to a `HumanDriven`
  job hands it to the pipeline; removing it before merge is the veto.
- The reviewer account approves on the code host once CI is green, on the strength of the local
  review (decided 2026-11-01). The review loop runs before the pull request opens, so by green it
  is done; a second full review of the same code would mostly repeat it. When nothing was committed
  since the last review round saw the branch, the reviewer account posts `APPROVE` at once, with a
  summary of the local review, and no session runs. When something was (a CI fix, a resolved
  conflict), a review round first looks at those commits only: no fixable finding, and the approval
  follows; fixable findings go to the engineer as before, and the fix is pushed, waits for green,
  and is reviewed in turn. The earlier pipeline reviews only after the pull request is open and green,
  in a full review, and posts `APPROVE` or `REQUEST_CHANGES`; here `REQUEST_CHANGES` is never
  posted, since findings go back to the engineer locally. The alternative was the earlier pipeline's
  full review on the pull request after green, one more paid review per job.
- The review stays before the pull request, on the machine that runs the job (confirmed by Kristian
  2026-11-01): the engineer and the reviewers work together there until nothing fixable is left,
  and only then is the branch pushed and the pull request opened, so a pull request never holds code
  no reviewer has read. One reason given: there will be several kinds of reviewer, such as security,
  code, and performance, and they all take part in the same loop. The earlier pipeline opens the pull
  request with unreviewed code and reviews after green, posting its findings on the pull request;
  each round of fixes there costs a push and a full CI run. Posting the local findings on the pull
  request as well was left out for now.
- Commits a person pushed to the job's branch are taken in at approval, reviewed, and only then
  approved (decided 2026-11-01). When the pull request's head is not the worktree's commit, the
  branch is fetched and the worktree fast-forwarded to it; those commits are then new since the last
  review round, and a round reviews them as it would a CI fix. The approval names the commit that
  was reviewed, so a commit that arrives later is not covered by it. A branch that cannot be
  fast-forwarded was rewritten, as by a force push, and parks the job. The earlier pipeline takes such
  commits in too, before every coder session, and reviews the branch's tip; but its approval names
  no commit, so a push between its fetch and its approval is approved unreviewed. The alternatives
  were to park on any push the pipeline did not make, or the earlier pipeline's way.
- Both ways of handing a merge to the code host are supported from the start: its auto-merge, and
  its merge queue (decided 2026-11-01). The project is meant to run many jobs at once, and that is
  when two pull requests that are each green break the base branch together; a merge queue tests
  each against the base as it will be. The earlier pipeline supports both, for the same reason. The
  cost is accepted: CI runs a second time in the queue, a repository's workflow must also run on
  the queue's events, and a pull request the queue throws out needs handling of its own. The
  alternative was auto-merge first and the merge queue as a later step.
- Which of the two a job uses is read from the code host, as the earlier pipeline does it, but right
  before the merge is handed over instead of when the pull request opens (decided 2026-11-01): the
  base branch's rules are read in `ReadyToMerge`, and a merge queue rule among them means the merge
  queue; otherwise auto-merge. The earlier pipeline reads them once at opening and pins the answer, so a
  queue turned on or off while a job runs makes its merge fail; here it costs one more read per
  merge. The required checks are still pinned at opening. A merge queue set up through classic
  branch protection instead of a ruleset is not seen. The alternatives were a key in the repo config
  that states the way, which can disagree with what the code host enforces, or requiring a merge
  queue in every repository.
- With auto-merge, the merge method is the earlier pipeline's order (decided 2026-11-01): squash when
  the repository allows it, then a merge commit, then rebase, read from the repository's settings at
  the same time as the rules. A job's commits are working steps, so one commit per job keeps the
  base branch readable. Unlike the earlier pipeline, which assumes squash when the settings cannot be
  read, a failed read parks the job. With a merge queue, the queue's own rule sets the method. The
  alternative was a key in the repo config naming the method.
- Human-merge paths are checked right before the merge is handed over, as the earlier pipeline does it
  (decided 2026-11-01): the pull request's changed files are read from the code host, and a file
  matches an entry of `human_merge_paths` when its path starts with it, ignoring case; there are no
  wildcards. On a match the pipeline comments on the pull request, naming the files and saying that
  a person merges it whatever the job's `auto_merge` or the label say, and the job goes to
  `HumanDriven`. `protected_paths` will use the same rule. The alternatives were the same without
  the comment, or wildcard patterns.
- A human-driven job says why a person merges (decided 2026-12-10, asked for by Kristian after a job
  went to `HumanDriven` with no word on the dashboard of why). Every rule into `HumanDriven` gives a
  reason, and the job keeps it as its `reason` while it is human driven, as a job waiting on a red
  base does: the files a person must merge, named by the merge check; auto-merge off for the job; or
  the auto-merge label removed. Back from answering a question the reason stays; leaving for any
  other state clears it, and a park or a cancel sets its own. The dashboard shows it under the step
  into `HumanDriven` on the timeline, as a notice on the job page, and under the job in the list,
  in the yellow of a job that waits on someone else, and the job page's tag then says "a person
  merges" even when the job's `auto_merge` is on. The alternative was for the dashboard to read the
  reason from the ledger's event, which only the merge check's event carries.
- A pull request that comes back unmerged from `Merging` is handled as the earlier pipeline does it
  (decided 2026-11-01). It comes back when the merge queue throws it out, or, with auto-merge, when
  the request to merge is gone while the pull request is still open. The poller reads the pull
  request again first, since the code host reports leaving the queue a moment before the merge.
  Then: a red required check starts a CI fix, counted against the CI fix cap; a removed label or a
  person's request for changes is left to what already handles them; otherwise the pull request is
  a bystander, often thrown out with another pull request of the same queue batch, and the job goes
  back to `ReadyToMerge` to hand the merge over again. A new cap, `merge_queue_evictions`, 3 as in
  the earlier pipeline, bounds that, and past it the job parks. The alternative was to park on any
  pull request that comes back.
- The auto-merge label is an ordinary label on the pull request, named by each repository's
  `auto_merge_label`; the setup writes `aaw: auto-merge` (since 2026-12-05; before that
  `auto-merge`, and in the earlier pipeline `llm-auto-merge`). The term is the earlier pipeline's, kept on purpose (decided 2026-09-19); earlier drafts
  of this brief called it the veto label. It decides who owns the merge, in both directions (decided 2026-09-19):
  present means the pipeline, absent means a human. The job row's `auto_merge` flag starts as the
  spec's value and after that follows the label. Adding the label to a `HumanDriven` job turns the
  flag on and moves the job to `ReadyToMerge`, and it stays handed over through later CI fixes.
  Removing the label in `ReadyToMerge` or `Merging` turns the flag off and moves the job to
  `HumanDriven`, with the usual notification, so the state always says who is expected to merge.
  The earlier pipeline differs: there a handover is one-way and a removed label only holds the merge.
  While the job is busy elsewhere (waiting on CI, a local build, a CI fix, a review, a conflict, or
  parked), a label change only updates the flag, and the next green CI routes by it. The poller
  reports a label event whenever the label on the PR disagrees with the flag, so a change that
  arrives in a state that does not handle it, such as `AnsweringQuestion`, is reported again later
  and is not lost.
- Only a red required check starts a CI fix, and every red required check goes to one fix session
  together, each with its log (decided 2026-10-04). A red check that nobody requires costs no
  session and blocks nothing. This is the earlier pipeline's rule. Its third behavior, rerunning a check
  whose log matches a known transient signature instead of fixing anything, is left out for now:
  it belongs with the teampack's known-noise lists (section 12), and until then a transient failure
  costs a fix session that should end by changing nothing, which parks the job.
- Before a red required check starts a CI fix, the base branch's own CI is read (decided
  2026-11-22, section 15). When every test the red checks failed also failed on the base, on the
  base commit the branch contains, the job waits in `WaitingOnBase`, spending no CI fix attempt and
  no hours, until the base's CI job that failed them passes in a newer run; then the base is merged
  in and pushed, and the checks run again. Otherwise the CI fix runs, told which of its failed tests
  fail on the base too, to leave them alone.
- The CI fix waits until every required check of the head commit has finished, then one session
  gets every red one with its log (decided by Kristian on 2026-11-21). Before this, the first red
  check started the fix while others still ran: the code host does not hand out a log before the
  whole run has finished, so asking early failed and parked the job after its attempts, and a check
  that turned red later cost a second session. The fix now starts only when the slowest check is
  done; starting at once and waiting only for the red check's log, as the earlier pipeline does, was the
  alternative.
- A cancelled required check stays red and goes to the CI fix like a failed one, but the log the
  engineer gets names each cancelled job as cancelled, apart from the failed ones (decided by
  Kristian on 2026-11-21, as the earlier pipeline does). A person who cancelled on purpose costs one
  session that commits nothing and parks the job; a job that ran past its time limit and was
  reported as cancelled, a hanging test, gets the fix it needs. Parking at once without a session
  was the alternative.
- Closing a PR cancels the job. Merging it manually completes the job.
- A session that ends on a rate-limit signature parks in `NeedsHuman` and schedules an automatic
  resume at the reset time. No account or model hopping.
- Resume continues where the job stopped (decided 2026-09-19). Before any PR exists, a resumed job
  returns to the state it was parked from and that state's entry effect runs again, so no finished
  work is repeated. Once a PR exists, it resumes into `AwaitingCi` and the poller re-detects what
  needs doing from the pull request. The earlier pipeline instead reruns the coder for any park before
  the PR; that loses little with one pre-PR step and too much with seven. The rule this creates:
  every pre-PR entry effect must be restartable from what is on disk (the diff, finding files, the
  manifest), and must never depend on memory from the run that parked. If a resume walks back into
  the same fault, the job parks again.

- A fix made after the PR exists is built locally before it is pushed (decided 2026-09-19). A CI
  fix, an addressed review, and a resolved conflict all go to `BuildGate`. A passing build is pushed
  and the job returns to `AwaitingCi`; a failing one gets the usual build repair loop and its cap. So
  a fix that does not compile never reaches the PR, never spends a CI run, and never consumes a CI fix
  attempt. The earlier pipeline pushes straight away, but it has no local build gate to use. The fix does
  not go back through migration or the local review loop. The job row carries a `published` flag,
  set when the pull request opens, which is how the build gate knows to push rather than continue to
  review, and how resume knows a PR exists.

- When coverage top-ups run out and coverage is still below target, the job is flagged and carries
  on; it does not park (decided 2026-09-19). This is the earlier tool's behavior: coverage never blocks the
  run, the shortfall is stated in the report, and the adopter's own CI coverage check, if they have
  one, is the authority on the changed lines. It is the one cap that does not park (invariant 7).
  Failing tests are different and do block.
- Failing-test repairs had their own budget, separate from coverage top-ups (decided 2026-09-19),
  the cap `test_repairs`. Since the build gate runs the tests on every job (2026-10-03), failing
  tests are repaired there under `build_repairs`, and a coverage run that fails parks at once, so
  the cap was removed on 2026-11-06 (see `CoverageGate` above). The earlier tool shares one budget of 3
  between the two.
- What a person writes on the pull request is read as the earlier pipeline reads it (decided
  2026-11-01): only reviews count, not comments in the pull request's conversation. A review that
  requests changes is a change request; a review that only comments is a question when it has a
  body or a comment on a line. Reviews by the coder's and the reviewer's accounts are skipped. Each
  review is acted on once: the newest one handled is remembered per job, for change requests and
  questions apart. When both wait, the change request goes first, and the question is taken up on
  a later round. Every review of one kind that waits goes into one session, oldest first, so
  nothing a person writes is passed over (decided 2026-11-01); the earlier pipeline takes only the
  newest and counts the older ones as covered. Reading reviews matters mostly for jobs a person merges (`auto_merge: false`,
  human-merge paths, a removed label), since a job the pipeline merges is open for minutes. The
  alternative was to read conversation comments as questions too.
- A change request is answered as the earlier pipeline answers it (decided 2026-11-01): the engineer
  gets the review's text and its line comments and fixes the code; the fix is built and tested
  here, then pushed; the engineer's short note on what it changed is posted as one comment on the
  pull request, asking the person to look again, since their review stays until they do. The
  engineer may instead say the request needs a person, for example because it contradicts the
  spec, and the job parks with that reason. The alternative was no comment, leaving the person to
  find the new commits.
- A question is answered as the earlier pipeline answers it (decided 2026-11-01): the engineer gets the
  review's text and its line comments and changes no code. Each line comment gets its answer as a
  reply in its own thread; a question in the review's text, or an answer that fits no single line,
  goes into one comment on the pull request, and so does the answer to a thread whose reply fails.
  The alternative was one comment for all answers.
- After a person's change request is fixed, the job waits for that person to approve, then the
  merge goes back to whoever owned it before (decided 2026-11-01, replacing the same day's decision
  that the change request gave the merge to a person and took the label off). That is how a team
  works: the reviewer looks again and approves, and someone else merges, here the pipeline when the
  label is on and a person when it is not. A new change request is another round. The job waits
  for everyone whose change request still stands, counted as the code host counts it: a person's
  newest review that approves or requests changes is the one that counts, and a change request a
  maintainer dismissed no longer stands (decided 2026-11-01), so an absent reviewer does not hold
  the merge forever. The alternative was to wait only for the author of the newest change request.
  The label stays
  where it is and keeps saying who owns the merge. The earlier pipeline leaves it to the code host's
  rules, which on a repository that requires no approval merge without the person looking again.
  The alternatives were to give the merge to a person after the fix, and the earlier pipeline's way.
- Once the merge is handed over to the code host (`Merging`), no review is acted on (decided
  2026-11-01, replacing the same day's decision to take the merge back): the code host cannot stop
  people from reviewing an open pull request, since locking it only keeps out those without write
  access. Instead the pipeline posts one comment naming the people, saying the pull request was
  already handed over and asking them to raise it as a new change; no cap is spent and the job stays
  in `Merging`. The window is usually minutes. The alternatives were to take the merge back and act
  on the review, and to ignore the review without a word.
- The pipeline does not ask GitHub Copilot, or any code host's own reviewer, for a review (decided
  2026-11-07, replacing the 2026-10-04 decision to build it in M2). A team that wants another
  reviewer adds a review agent to its teampack's `reviewers`, with its own model and instructions; it
  reviews before the pull request opens, in the review loop, with its findings sorted by
  `fix_severity` and its rounds capped. Copilot would have needed a paid plan, a wait of up to
  minutes on every job because it reviews only after the pull request opens, a step to give its
  comments a severity, and a second fix loop, and it exists only on GitHub. A Copilot review that a
  repository's own rules ask for arrives like any review that only comments, and is answered as a
  question. The alternative was the earlier tool's stage 3.5: ask Copilot when the pull request opens, wait
  up to 10 minutes, fix its Critical and High comments, for at most 2 rounds.
- Answering review questions has its own cap, `question_rounds`, default 10 (decided 2026-09-19). It
  never spends a human review round. Past the cap the job does not park, because a question is never
  a merge blocker: the first question over the cap gets a single comment on the PR saying the pipeline
  will not answer further questions on this job, and later ones are recorded in the ledger and
  otherwise ignored. The behavior past the cap is the earlier pipeline's, whose cap is 3 and which posts no comment.
- After a question is answered, the job goes back to the state it was in when the question arrived
  (decided 2026-09-19), as the earlier pipeline does. A reply-only session changes nothing about the pull
  request, so nothing is re-checked, re-requested, or re-announced. The job row remembers that state
  only while the job is in `AnsweringQuestion`. If the job parks there instead, the memory is dropped
  and resume goes through `AwaitingCi` like all post-PR work.
- A `HumanDriven` job still responds to human reviewers (decided 2026-09-19), as in the earlier pipeline.
  A change request there routes to `AddressingReview` on the human review budget; the fix is built
  locally, pushed, and when CI is green again and no person's change request stands (decided
  2026-11-01), the job returns to `HumanDriven` and notifies that it is waiting for a human to
  merge. A question is answered and the job stays `HumanDriven`. A merge
  conflict is resolved too (decided 2026-09-19), on the usual conflict cap: a conflicting PR cannot be
  merged by anyone and CI cannot even run on it, so leaving it would strand the human. Base is merged
  into the branch, never a force push, so a person working on the branch loses nothing but must pull.
  Red checks on a human-driven PR stay with the human. This is the same line the earlier pipeline draws.
- A merge of the base branch that git can do alone is committed by the pipeline, with the identity
  an agent would have (decided 2026-10-13). The pipeline runs that git command in the environment a
  session gets (`session_env`), so the operator's git config names the author, and every commit on
  a job's branch has one author. No session is paid for work that needs no thought, and there is no
  setting for a commit author. A machine whose session environment gives git no name and address
  parks the job with that as the reason, before any merge starts. Only a merge that git cannot do
  goes to the engineer. The alternatives were to hand every merge to the engineer, clean or not, or
  a configured author as in the earlier pipeline (a name and an address in its settings), which would
  have reopened the decision of 2026-10-04 that the pipeline sets no commit author. The commit of a
  migration the pipeline adds (assumption 55) can be solved the same way; it is not built.
- After a push, the poller does not act on what the code host says about a conflict or the checks
  while it still names the old commit as the pull request's head (decided 2026-10-17). The first
  real conflict (`SAMPLE-10`, pull request 6 of the sample) showed why: 246 milliseconds after the
  push of a correct merge, GitHub still said `CONFLICTING`, so the job was sent to resolve the
  conflict again, found the base branch already merged in, and parked. The pipeline keeps the
  commit each push replaced and compares it with the head the code host names. The alternatives
  were to treat "already merged in" as not known yet and go back to waiting, or both.
- How a conflict is resolved, as built and accepted (2026-10-19). The poller reports a conflict for a
  job in `AwaitingCi`, `ReadyToMerge`, `Merging`, or `HumanDriven`, before the checks and in their
  place, since CI does not run on a pull request that cannot be merged. The handler fetches and
  merges the base branch named in the job's repo config into the job's branch (`git merge --no-ff`,
  run as the operator with `user.useConfigOnly`, message `Merge <base> into <branch>`). A merge
  with conflicts goes to the engineer in a new session, not the implementing one resumed (where
  the earlier pipeline resumes its coder session), with the teampack prompt `resolve_conflict.md` listing
  the files in conflict. Afterwards the pipeline checks only that the merge is done: no merge under
  way and the base branch merged in. It does not look for conflict markers; the build gate catches a
  bad resolution. A session that left a conflict, or abandoned the merge, parks the job with no
  second try. A merge with every conflict resolved and only the commit missing is committed by the
  pipeline, where the earlier pipeline parks. A merge found under way is carried on with, never started
  again; a base branch that moved meanwhile is merged in the next round, on the cap. Recovery covers
  `ResolvingConflict`, and the budget is checked before the step. `doctor` does not check that the
  session environment gives git a name and address. First real run 2026-10-17 (`SAMPLE-10`): one
  session, 0.10 dollars, a `CHANGELOG.md` conflict resolved by keeping both lines. Worth revisiting
  if a conflict marker ever reaches a pull request: then the pipeline should look for markers too.
- The branch is brought up to date with the base before the first push, and the base is merged in
  at the start of every CI fix (decided 2026-11-22; section 15, both entries of that day, and
  assumption 103). Before the first push it is a rebase, and a conflict there goes to the same
  conflict session with the teampack prompt `resolve_rebase_conflict.md`.

- Every passing build before the PR exists continues to `Migrating`, which continues to `Reviewing`
  (decided 2026-09-19): after implementing, after every fix round, after every coverage top-up; after
  a clean rebase right before the first push, `Migrating` goes back to `OpeningPullRequest` instead
  (decided 2026-11-22). The
  earlier tool migrates once, before review round 1, so a review fix that changes the data model ships
  without a migration; this closes that gap. The cost falls on the stack adapter, whose `migrate` must
  be cheap and must answer "not applicable" when the model has not changed since the last migration
  (section 6). A local build after the PR exists does not migrate; it is pushed.
- When the migration step has written a migration, the job goes back to `BuildGate` before review
  (decided 2026-09-19), because that is new code nobody has compiled. The next pass through
  `Migrating` finds nothing pending and continues to `Reviewing`. The pipeline guarantees that
  reviewers and the coverage gate only see code that builds; the earlier tool leaves this to a sentence in
  its migration agent's instructions. A check command that keeps reporting pending changes would loop
  here, so the loop has a cap, `migrations`, default 3, and the park reason points at the check.

- A cap is the number of times a loop's action may run (decided 2026-09-19), for every cap in the
  file. `ci_fixes: 4` means four fix sessions; the fifth red check parks. `review_rounds: 10` means ten
  fix rounds, so up to eleven reviews: the work after the last allowed action is always a check, never
  a fix, so a job never ends on code nobody looked at. A clean round always passes, even with the cap
  spent. This is the earlier pipeline's counting. The earlier tool counts reviews and measurements instead (its
  10 means ten reviews, its coverage 3 means two top-ups); an adopter who wants that ceiling sets the
  number one lower.
- An event that does not apply in the job's current state changes nothing, so late or repeated
  deliveries are harmless. It is written to the runtime's structured log, not to the ledger (decided
  2026-09-19). The poller repeats some reports on purpose until they land, and the ledger is what the
  dashboard and the report show, so it holds only what happened to the job. The earlier pipeline drops
  such events without a trace; the log keeps one for an operator who is debugging. Where a person did
  something that the machine chooses not to act on, such as a question past the cap, the case has a
  rule of its own and therefore a ledger row.
- Each state knows its own work (decided 2026-09-19). Entering a state queues that state's entry
  effect: run the build, start the review, open the PR, send the notification. A rule may name its
  own effects instead, which is how a failed build queues a repair session without leaving
  `BuildGate`. Resume depends on this: a resumed job returns to a state and that state's work runs
  again, with nothing to repeat by hand. The earlier pipeline has every transition publish its command
  explicitly, which makes each rule complete on its own but keeps the same fact in two places once
  resume needs a map from state to work.

- `Implementing` plans before it implements, in two passes of one session (decided 2026-10-03), as
  the earlier pipeline does. The engineer first writes `.agent/plan.md` and no code; the runtime then
  resumes that same session with the implement prompt. The plan is on disk before any code is
  written, which matters most when the spec is a short ticket, and the second pass keeps what the
  first one read. Both passes are the `implement` phase: no new state and no new line in the phase
  map. A separate `plan` phase was the alternative; a teampack could then give planning to another role
  or model, at the price of one more phase to map and an implementing session that starts cold. The
  step is restartable from disk, as the resume rule asks: when `.agent/plan.md` is already there,
  only the implement pass runs, in a fresh session. As built (`src/runtime/sessions/implement.ts`):
  a failed plan pass stops the step, and a plan pass that ended well without writing the file still
  goes on to implement, whose prompt tells the agent to write the plan first.

- The build gate runs the repository's `build` line and then its `test` line, for every job (decided
  2026-10-03). The first draft ran `test` only inside the coverage gate, which the example teampack
  turns off for brownfield, so a brownfield job's tests were run only by the engineer in its session
  and by CI after the pull request. Now whether the tests pass is checked by code before anything is
  pushed, not taken on an agent's word, which is this design's own rule. A failing test line fails
  the gate like a failing build: the same `BuildFailed`, the same repair session, the same
  `build_repairs` cap, with the ledger saying which of the two failed. The tests do not run when the
  build failed. The cost is the test time on every pass through the gate. The earlier pipeline has no
  local gate and leaves tests to CI; the earlier tool runs build and tests through its orchestrator before
  the pull request. How this meets the coverage gate's own test run was settled when that gate was
  built (2026-11-06): the coverage run is a measurement, and when it fails the job parks.

- The pull request's title and description are built by code from the spec (decided 2026-10-04).
  The title is the spec's `title`. The description names the spec, repeats what was asked in the
  spec's own words, and lists what the review rounds found: what was sent back to the engineer
  before the last review, and what the last review found and left as it is. It is always present and
  always the same shape, with no extra session. Its accepted weakness: it says what was asked and
  what the review found, not what the engineer changed and why, which the diff shows. The
  alternative was to have the engineer write both into a file, as the earlier pipeline does, which gives
  a richer description but can be missing or malformed, needs a retry session, and is an agent's
  claim nobody verified; or both together. In the earlier tool the orchestrator writes the pull request
  text from the TRD and the slice manifest. As built (`src/runtime/pull-request/text.ts`, and the
  `open-pull-request` handler): before anything is pushed, the step parks the job when the worktree
  holds uncommitted changes or the branch has no commit of its own, since only commits are pushed.
  In dry run nothing is pushed or opened; what would be sent is in the ledger, the pull request is
  number 0, and the job goes on to `AwaitingCi`.
- A job that took over a pull request someone else opened (section 15, assumption 123, built
  2026-12-05) goes from `PreparingWorktree` straight to `AwaitingCi`, its worktree on the pull
  request's own branch. At its first green it reviews the whole change; the first round with nothing
  to fix sets `whole_reviewed` and goes to the coverage gate when due and to a proof of the whole
  change, which sets `whole_proved` and pushes with nothing new allowed; every green after follows
  the rules above. Removing the auto-merge label cancels it in any state that has not ended, and its
  cancel leaves the pull request open.

The machine itself is a pure function of the job row, one event, and the policy, in
`src/runtime/machine/`. Events are facts reported by workers, the poller, or a human; the table in
`table.ts` is the authority on what they mean, and the rules above explain it. Every rule in this
section that carries the date 2026-09-19 was first a working assumption Claude made while building
M0, then put to Kristian one at a time with what the earlier pipeline or the earlier tool does.

### Session recovery

Where the harness allows it (Claude Code), the runtime picks the session id and writes it to the job
row before spawning. Where the tool assigns the id (Codex, OpenCode), the runtime writes it as soon as
the first event reports it. On restart, a job in a
session-running state with a recorded id is resumed through the harness adapter if the transcript
shows durable progress (commits, a plan file, or a transcript above a size threshold). Otherwise the
phase restarts fresh under its own name. Both consume one recovery from the budget, so a crash loop
cannot restart forever. Past the budget, a fresh session is re-grounded with the spec, the plan, and
the diff so far. That re-grounded session happens once (decided 2026-09-19). If it is interrupted too,
the job parks with the reason naming `session_recoveries`, and a human resume gives it a fresh budget.
The earlier pipeline re-grounds again every time, bounded only by the job's cost and wall-clock caps; here
every loop has its own cap, so a crash loop stops after three interruptions rather than after the
budget is spent. Whether a default of 1 is too low for a laptop that restarts often is reviewed with
the other default caps (assumption 9).

## 6. Adapter interfaces

TypeScript. Every adapter ships a conformance test that the repository runs in CI against a fake or
a recorded fixture. Signatures are illustrative; the shape is binding.

### Harness

```ts
interface HarnessAdapter {
  readonly id: 'claude-code' | 'codex' | 'opencode' | string;
  capabilities(): { resume: boolean; sessionId: boolean; systemPrompt: boolean; permissionFile: boolean;
                    reportsCostUsd: boolean; reportsTokens: boolean };   // turns and wall clock are mandatory
  materialize(role: ResolvedRole, worktree: string): Promise<void>;       // write settings, deny lists
  run(req: SessionRequest, signal: AbortSignal): Promise<SessionResult>;   // spawn, stream, parse
  reconstruct(transcriptPath: string): Promise<SessionResult | null>;      // post-hoc from disk
  interactive(req: InteractiveRequest): Promise<number>;                   // open the CLI for a conversation, return exit code
}
interface InteractiveRequest {
  cwd: string; systemPrompt: string; initialPrompt?: string;              // the conversation script and its opener
  env: Record<string, string>;
}
interface SessionRequest {
  role: ResolvedRole; cwd: string; prompt: string; systemPrompt: string;
  sessionId?: string; resumeSessionId?: string; transcriptPath: string;
  env: Record<string, string>; timeoutMs: number; onProgress?: (line: string) => void;
}
interface SessionResult {
  sessionId: string; isError: boolean; errorKind?: 'max-turns' | 'rate-limit' | 'timeout' | 'other';
  costUsd?: number; turns: number; model?: string; resultText: string;   // costUsd absent when not reported
  usage?: { input: number; output: number; cacheRead: number; cacheWrite: number };
}
```

Verified against the installed CLIs on 2026-09-19 (Claude Code 2.1, Codex CLI 0.155, OpenCode 1.2), from
their help output. Not yet verified by running sessions: what each tool's event stream reports for
tokens and cost.

| Capability | Claude Code | Codex | OpenCode |
|---|---|---|---|
| Headless run | `claude -p` | `codex exec` | `opencode run` |
| Machine-readable events | `--output-format stream-json` | `--json` (JSONL) | `--format json` |
| Resume a session by id | `--resume <id>` | `codex exec resume <id>` | `--session <id>` |
| Caller chooses the session id | yes, `--session-id <uuid>` | no, id is assigned by the tool | no, id is assigned by the tool |
| System prompt | `--append-system-prompt` flag | no flag; `-c developer_instructions=...` (assumption 89) | through a named agent definition, `--agent <name>` |
| Model choice | `--model` | `-m` | `-m provider/model` |
| Working directory | process cwd | `-C <dir>` | `--dir <dir>` |
| Turn limit | `--max-turns` | none | none |
| Permissions | settings file, allowed and disallowed tools | a permission profile: paths to read, write, or deny (assumption 89) | per-agent configuration |
| Structured final answer | parsed from the result text | `--output-schema <file>` enforces a JSON schema | parsed from the result text |

Three harnesses are supported, and OpenCode stays (decided 2026-09-19, after briefly considering dropping
it). Claude Code and Codex are each built by a model company for its own models. OpenCode is an
independent open source agent built to use almost any provider, and it is how AgentsAtWork delivers the
any-model goal, OpenRouter included. OpenRouter support is promised through OpenCode, not through a
Codex configuration workaround, which remains unverified. OpenCode needs the most adapter workarounds
of the three, so the order is fixed: the runtime is built and proven on Claude Code and Codex, and the
OpenCode adapter lands in M4. Nothing in M0 to M3 depends on it.

Consequences the adapters must absorb, so the runtime stays uniform:

- Session id. Only Claude Code lets the caller pick it. For the others the adapter reads the id from
  the first event and the runtime persists it the moment it arrives. A crash between spawn and first
  event loses a session that has done nothing, which restarts fresh at no cost.
- Turn limit. Enforced by the runtime for every harness by counting turns in the event stream and
  killing the process tree at the cap. Claude Code's own flag is set as well, as a second line.
- System prompt. Each adapter delivers the role prompt its tool's way. For Codex this was first
  planned as instructions composed into the worktree; it is `developer_instructions` on the command
  line instead (assumption 89), so a target repo's own `AGENTS.md` is never touched.
- Reviewer verdicts. Codex can enforce a JSON schema on the final answer; the others need tolerant
  parsing with one retry, as the earlier pipeline does.

The harness never receives repository credentials. Its environment is built by the runtime and
contains only what the harness needs to authenticate to its own model provider.

### Stack

```ts
interface StackAdapter {
  readonly id: 'dotnet' | 'node' | 'jvm' | 'python' | string;
  detect(repoRoot: string): Promise<boolean>;
  build(ctx: RepoContext, targets: string[]): Promise<GateResult>;
  test(ctx: RepoContext, targets: string[], opts: { coverage: boolean }): Promise<TestResult>;
  migrate(ctx: RepoContext): Promise<{ applicable: boolean; result?: GateResult }>;
  trimLog(raw: string): string;                                            // CI or build log to prompt-sized
}
```

Greenfield needs nothing of a stack (decided 2026-11-09): the engineer builds the new service to
match the teampack's reference sample and writes the slice manifest itself (section 15). The first
draft had an optional `greenfield.scaffold` here that laid out a scaffold and returned the
manifest; with no scaffold it has nothing to do.

`migrate` is called after every passing pre-PR build (section 5), so it must be cheap, and it must
answer `applicable: false` when the model has not changed since the last migration.

Migrations (decided 2026-09-19). A migration here is a database schema migration: the generated file
that brings the database in line with the code's data model (EF Core, Prisma, Alembic, Flyway and the
like). The step is off unless the repository asks for it, and no adopter has to write an agent or
adapter code to use it:

- The mechanical half belongs to the stack adapter and the repo config. Two commands: a check that
  says whether the model has changes no migration covers, and a command that adds one. The first
  draft had the adapter supply defaults for the migration tools it recognizes, with optional
  overrides in `.agentsatwork.yml`; under the every-key-must-be-written rule of section 12 the
  repository writes both commands, or writes that the step is off. The step has its own section
  (decided 2026-10-03), in the shape of an optional feature of the runtime config:
  `migrations: { enabled: false }`, or `enabled: true` with `check` and `add`. The stack adapter
  supplies no migration command. When the step is off, `migrate` answers `applicable: false` and the
  state passes through. That is the case for most first runs, including the sample repository.
- The judgment half belongs to the teampack. When the add command fails because the model is wrong, or
  the company has conventions (a DBA applies scripts, so also emit SQL), a session runs as the
  `migrate` phase, mapped to the engineer by default, guided by the example teampack's neutral
  `write-migration` skill, which the adopter edits. A dedicated migration role remains one agent file,
  one role line, and one phase-map line away; the example teampack does not ship one.
- It applies to both flows. The earlier tool migrates only greenfield and leaves brownfield migrations to a
  line in the engineer's prompt; here the check runs for every job, so "remember the migration" is a
  gate, not an instruction.

The target repository declares its stack and overrides in `.agentsatwork.yml` at its root:

```yaml
stack: node
base_branch: main    # the only place the base branch is stated (decided 2026-10-03)
approval: not_required   # or required: every job in this repo waits for a person before its first push
commands:            # each is one line, run through a shell; the build line installs dependencies
  build: pnpm install --frozen-lockfile && pnpm build
  test: pnpm test
  test_files: pnpm vitest run {files}   # runs the given test files; the proof fills in {files} (section 15)
  timeout_min: 30    # how long any one command may run before it is killed
  whole_suite_in_session: true   # the engineer runs the whole suite once before finishing a session
test_paths: ["**/*.test.ts", "test/**"]   # which changed files are tests, for the proof; every other file is code
migrations:          # or { enabled: false }, see Migrations above
  enabled: true
  check: pnpm prisma migrate diff --exit-code ...
  add: pnpm prisma migrate dev --create-only
coverage:            # or { enabled: false }: the coverage gate then does not run here
  enabled: true
  command: pnpm vitest run --coverage --coverage.reporter=lcov
  report: coverage/lcov.info
  format: lcov       # or cobertura
protected_paths: [".github/workflows/", "Directory.Build.props", "CODEOWNERS"]
human_merge_paths: [".github/workflows/", "deploy/"]
required_checks: { source: ruleset }   # or { source: list, names: [build, test] }
auto_merge_label: "aaw: auto-merge"   # quoted, since it holds a colon
isolation: host      # or container, and then also container_image: <image>
```

As built (2026-10-03, `src/runtime/repo/repo-config.ts`, applying the every-key-must-be-written rule of
section 12): every key above is required, the two path lists may be empty, and the file is
`.agentsatwork.yml` at the repository root and nowhere else. The build and test commands are written
by the repository; the stack adapter supplies no default for them. A command is one line of text and
runs through a shell, `/bin/sh -c` (decided 2026-10-03), so what works typed in a terminal works
here, `&&`, pipes, and quotes included. That gives the line full shell power and adds no new risk:
the file comes from a repository on the allow list, whose build scripts already run on the machine.
Splitting the line into a program and arguments was the alternative; anything beyond one simple
command would then need a script file in the repository. What a stack name is checked against is
working assumption 33 in section 15, not a decision.

There is no install command (decided 2026-10-03). A fresh worktree holds only source, so a
project's dependencies must be installed before it builds, and an agent can change the dependency
list in the middle of a job. The repository writes the install into its build line, such as
`build: npm ci && npm run build`: one fewer setting, and a changed dependency list is picked up at
every build. The cost is the install time on every build. A third required command, `install`, was
the alternative; it would have needed a rule for when it runs. In the earlier pipeline and the earlier tool the
agent installs dependencies itself, inside its session. With the commands written by the repository,
the Node stack adapter no longer detects a package manager from the lockfile, as section 3 once said.

A command has a time limit, written by the repository (decided 2026-10-03): `timeout_min` under
`commands`, in whole minutes. It applies to each command separately, the migration commands
included. A command that runs past it is killed with everything it started, and its gate fails like
any other failed build or test. How long a build takes is a fact about the repository, so the number
sits beside the commands it limits. The alternatives were one number for all repositories in the
teampack's caps, or one per machine in the runtime config. The earlier pipeline and the earlier tool need no such
limit: their builds run inside an agent session, under the session's own.

The file is read from the repository's default branch (decided 2026-10-03), the one the code host
shows first, usually `main`. The base branch is stated in the file, so the file cannot be read from
the base branch without knowing it first. The copy on the default branch names the base branch, which
may be another one, such as `develop`; a copy on any other branch is ignored. The alternative was to
state the base branch outside the repository again, in the allow list, as the earlier pipeline does.
A repository whose default branch has no `.agentsatwork.yml` is refused with a message naming the
repository and that branch. The runtime asks the code host which branch is the default at every
worktree preparation, since it can change.

The source of the required checks is written in words (decided 2026-10-03). `source: ruleset` takes
the names from the branch ruleset on the code host; `source: list` takes exactly the `names` written,
at least one, for a repository with no ruleset to ask. The first draft, like the earlier pipeline's
override of the required checks, used one list where empty meant "discover from the ruleset": an empty
value with a second, hidden meaning, which the rules of section 12 exist to remove. `required_checks:
[]` is now refused. "Ruleset" is GitHub's word and is kept (decided 2026-10-03): only GitHub is
supported for now, so the file uses the name its users know. A neutral word is a question for the
day a second code host is added.

### Tracker

```ts
interface TrackerAdapter {
  readonly id: 'github' | 'linear' | 'jira' | string;
  assignedIssues(repo: string, login: string): Promise<Issue[]>;          // open, assigned to the coder
  issueState(repo: string, issue: number): Promise<'open' | 'closed'>;
  comment(repo: string, issue: number, body: string): Promise<void>;
  unassign(repo: string, issue: number, login: string): Promise<void>;
  close(repo: string, issue: number): Promise<void>;
}
```

As built in M2 for GitHub Issues (2026-11-07), with the coder's token. Decided by Kristian, one
question at a time, with the earlier pipeline's Jira intake as the reference:

- An issue asks for the pipeline by being assigned to the coder's account (decided 2026-11-07,
  settling assumption 4), as the earlier pipeline's Jira tickets are assigned to its service account.
  Only people with write access can assign an issue, so a stranger cannot start a paid job. The
  job's repository is the issue's, which must be in `repos`. The alternatives were a label, which
  anyone with triage access can add, and a column of a GitHub Project board.
- The issue carries the spec as a block of YAML at its top, fenced as ```` ```yaml ````, that writes
  `flow`, `auto_merge`, and `approval`; everything after the block is the spec's text
  (decided 2026-11-07). The title, the repository, the author, and `tracker_ref` (`#<number>`) come
  from the issue, and the block may not write them. The rules are the inbox's: a key left out or
  misspelled is refused. The earlier pipeline reads a code block in the Jira description the same way.
  The alternatives were labels for the four values, and the four values as settings with the whole
  issue as the text.
- An issue that does not make a valid spec gets one comment listing every problem, and the coder
  is taken off it (decided 2026-11-07), so assigning it again is the retry. The alternatives were a
  `refused` label, and a comment only, remembered by the runtime.
- The issue hears of its job in comments (decided 2026-11-07): when the job is taken, when it parks
  with its reason, and when it is cancelled, after which the coder is taken off the issue so it can
  be assigned again. The pull request says `Closes #<number>`, so GitHub links it on the issue and
  closes the issue when it merges into the default branch. The config's `project` and `assignee`
  are gone.
- A status label shows where the job is (decided 2026-11-07, after the first real run, replacing
  the same day's decision of comments only: a GitHub issue is only open or closed, so nothing on it
  said the job was under way). One label at a time, in four groups, the earlier pipeline's Jira columns
  IN PROGRESS, CODE REVIEW, REVIEWED, and BLOCKED, with done being the closed issue:
  `agentsatwork: implementing` until the pull request opens, the build, the pipeline's own review,
  its fixes, and the coverage gate included; `agentsatwork: in review` while the pull request waits
  for its checks and its approval, fixes of CI, of a review, or of a conflict included;
  `agentsatwork: merging` once it is ready to merge or handed over; `agentsatwork: needs a person`
  while the job is parked or waits for a person's approval, review, or merge; none once the job has
  ended. The pipeline makes each label in the repository the first time it needs it, so a
  repository needs no setup, and any other label starting with `agentsatwork: ` is taken off, those
  of earlier names included. Reached the same day in three tries on real jobs: three groups
  (`in progress`, then named `implementing`, `in review`, `needs a person`); then, at Kristian's
  word, the job's state as the dashboard names it, which put about fifteen labels on one issue's
  timeline; then these four. The alternatives were the three groups, a label per state, six finer
  groups, one `in progress` label, a GitHub Project board's Status field, and an organization's
  issue field.
- The labels' prefix is `aaw: ` since 2026-12-05 (decided by Kristian, who found `agentsatwork: `
  made them too long): `aaw: implementing`, `aaw: in review`, `aaw: merging`, `aaw: needs a person`,
  and `aaw: auto-merge` as the auto-merge label the setup writes. The alternatives were keeping
  `agentsatwork: `, and no prefix, which could clash with a repository's own `in review`. Since
  the auto-merge label now shares the prefix, and a taken-over pull request carries both it and a
  status label, only the four status labels by name count as status labels, never anything else
  that starts with `aaw: `; taking the auto-merge label off would cancel the job. Every label that
  starts with `agentsatwork: ` is one of an earlier name and is taken off the next time a status
  label is set. Choices made without asking, for Kristian to look at: (a) a team's own labels may
  start with `aaw: ` and are left alone; (b) `doctor` quotes the label in the `gh label create` it
  suggests, since the name holds a space; (c) the old `agentsatwork: ` labels stay in each
  repository's label list until someone deletes them.
- Closing the issue cancels its job, as closing its pull request does, and the pull request is
  closed with a comment (decided 2026-11-07). Taking the coder off the issue or editing it changes
  nothing: people reassign issues for many reasons, and the job works from the issue as it was when
  taken. The earlier pipeline lets nothing flow back from Jira; the other alternative was to cancel on
  an unassign too.

### Forge (code host)

```ts
interface ForgeAdapter {
  readonly id: 'github' | 'gitlab' | string;
  identity(role: 'coder' | 'reviewer'): Identity;                          // separate tokens per role
  push(ctx: RepoContext, branch: string, id: Identity): Promise<void>;
  openPullRequest(ctx: RepoContext, pr: NewPullRequest, id: Identity): Promise<PullRequestRef>;
  requiredChecks(ctx: RepoContext, baseBranch: string): Promise<string[] | null>;
  status(pr: PullRequestRef): Promise<PullRequestStatus>;                  // checks, reviews, labels, mergeable
  failureLogs(pr: PullRequestRef, check: string): Promise<string>;
  postReview(pr: PullRequestRef, review: ReviewVerdict, id: Identity): Promise<void>;
  resolveOwnThreads(pr: PullRequestRef, id: Identity): Promise<void>;
  enableAutoMerge(pr: PullRequestRef, method: MergeMethod): Promise<void>;
  enqueue(pr: PullRequestRef): Promise<void>;                              // merge queue, when the base has one
  requestExternalReview?(pr: PullRequestRef): Promise<'requested' | 'unavailable'>;
  close(pr: PullRequestRef, comment: string, id: Identity): Promise<void>;
}
```

The GitHub adapter works through the `gh` command-line tool (decided 2026-10-03), as the earlier tool and
the earlier pipeline do: `gh pr create`, `gh pr view`, `gh api`. It is the proven path in both, and `gh`
handles paging and retries. The cost is accepted: every adopter installs `gh`, `doctor` checks that
it is there at a supported version, and its output can change between versions. The token is handed
to `gh` in its environment for each command, so no `gh` login on the machine is used or changed, and
two identities work side by side. The alternative was GitHub's web API called directly with Node's
built-in HTTP client: nothing for an adopter to install, more code here. A push is plain `git`, with
an address that carries the token for that one command.

Identities. Two are always required, a coder and a reviewer (decided 2026-09-19). GitHub does not
let the account that opened a pull request approve it, so a bot approval that satisfies branch
protection must come from a second account. Requiring both up front means autonomous merge works
from the first job and there is one setup path to document and test. v1 uses two personal access
tokens: the coder with contents and pull-request write, the reviewer with pull-request write and
contents read. `doctor` verifies both tokens, that they belong to different accounts, and that the
reviewer's approval satisfies the target branch's ruleset. GitHub App support can come later behind
the same `identity` method; an App cannot approve its own PRs either, so it would be two Apps.

Every write method is wrapped by the runtime's dry-run gate and by the safety invariants in
section 9 before the adapter is called.

Rate limits (decided by Kristian on 2026-11-21, the first decision of the robustness item in
section 14). The code host limits each account, not each job, and the coder account makes the calls
of every job, the poller, and issue intake, so once one call is refused for a rate limit every call
is wasted until the limit resets. When any call meets a rate limit, the runtime keeps the time the
code host says it resets, for the hourly limit and for the short secondary one alike. Until then
the effects that call the code host wait without spending an attempt, and the poller and intake skip
their rounds; sessions and builds that do not call the code host go on. The log and the dashboard
say what the runtime waits for and until when. Afterwards everything carries on by itself, with no
park and no resume. Before this, an effect spent its five attempts in about 30 seconds and parked
its job.

Passing failures (decided by Kristian on 2026-11-21). Every call to the code host that fails for a
passing reason on the code host's side is made again, up to three times within about ten seconds,
inside the adapter: a server error (500, 502, 503, 504), a connection or stream that was cut off, a
GraphQL "something went wrong", and a push refused without a reason, the cases the earlier pipeline met.
A refusal for a reason (403, 404, 422, and the like) fails at once, as before. This matters most
where an effect does paid work first and calls the code host last, so that repeating the whole
effect would repeat the work: the answer to a person's question parked its job when its comment
was refused, and the note on a fixed change request was dropped. A write the code host did whose
answer was lost can be made twice; for a comment that means a second copy.

A merge hand-over refused because the base branch moved at that moment ("base branch was modified")
needs nothing new (decided by Kristian on 2026-11-21): the handler asks how the pull request stands
and otherwise lets the effect try again, which the earlier pipeline lacked. A test proves it. If a real
run shows the attempts end before the code host has caught up, the wait is made longer then.

Calls to the code host are counted (decided by Kristian on 2026-11-21): the log says, every so
often, how many calls each part made (the poller, intake, each kind of effect) and how much of each
account's rate limit is left. Conditional reads with ETags, which the earlier pipeline sends, wait until
the counts show a need: they work only on REST reads, and the poller reads through GraphQL, so they
would mean rewriting its reads. At the time, two open pull requests cost about 700 calls an hour
against a limit of 5,000.

Taking over a labeled pull request (section 15, assumption 123, built 2026-12-05) adds an optional
group of calls, `takeOver`: the open pull requests that carry a label, who added the label the last
time and that event's id (from the issue events), the issues a pull request closes with their text,
and adding and taking off a pull request's labels and making a label, through REST calls as for
issues. A code host without the group takes no pull request over.

## 7. The teampack

A directory the adopter owns. The example teampack in `teampacks/example/` is the template and the reference.

```
teampack.yaml
agents/
  engineer.md
  reviewer.md
  test-engineer.md
  (migration.md, gateway.md, any custom role)
skills/<name>/SKILL.md   task-specific instructions an agent loads on demand, assigned per role
standards/           markdown copied into every worktree under .agent/standards/, with a generated INDEX.md
prompts/
  phases/            per-phase task prompts: plan, implement, fix_ci, address_review, answer_question, resolve_conflict, resolve_rebase_conflict
  fragments/<role>/  small numbered rule files inserted between role prompt and guardrails
  guardrails.md      rules that apply in every repository
rules/
  protected-paths.yaml
  known-noise.md     patterns already judged not defects
samples/<stack>/     the reference sample greenfield jobs follow, per stack the teampack supports
```

`teampack.yaml`

```yaml
name: example
version: 1
roles:
  engineer:      { harness: claude-code, model: claude-opus-5-5, max_turns: 200, timeout_min: 45,
                   skills: [add-endpoint, write-migration] }
  reviewer:      { harness: claude-code, model: claude-fable-5-2, max_turns: 80,  timeout_min: 20,
                   skills: [] }
  test-engineer: { harness: opencode,    model: openrouter/openai/gpt-5.1, max_turns: 120, timeout_min: 30,
                   skills: [] }
reviewers: [reviewer]            # roles that run in the review loop; add more for a multi-reviewer loop
fix_severity: Low                # the least severe finding the engineer fixes: Critical, High, Medium, or Low
phases:                          # which role runs which phase; every phase must be listed
  generate:          engineer
  implement:         engineer
  build_repair:      engineer
  migrate:           engineer    # point at a migration role if the teampack defines one
  tests:             test-engineer   # the greenfield tests pass
  coverage_topup:    test-engineer
  fix_proof:         engineer    # the tests passed with the change undone (section 15)
  fix_findings:      engineer
  fix_ci:            engineer
  address_review:    engineer
  answer_question:   engineer
  resolve_conflict:  engineer
routes:                          # override the role for a phase by changed path, first match wins; [] for none
  - { paths: ["web/**", "apps/frontend/**"], role: frontend-engineer, phases: [implement, fix_findings, fix_ci] }
  - { paths: ["services/gateway/**"],        role: gateway-engineer,  phases: [fix_findings, fix_ci] }
caps:                     # each is the number of times that loop's action may run; all must be written
  build_repairs: 10
  migrations: 3           # migrations written per job before it parks; guards a misconfigured check
  review_rounds: 10
  coverage_topups: 3
  proof_fixes: 3          # fix_proof sessions per job; out of them, the job parks, unlike coverage
  ci_fixes: 4
  human_review_rounds: 3
  question_rounds: 10     # past it: one comment on the PR, then questions are ignored, never a park
  conflict_resolutions: 2
  session_recoveries: 1
  job_hours: 6
  job_cost_usd: 25        # enforced when the harness reports dollars
  job_tokens: 8000000     # enforced when the harness reports tokens
  job_turns: 1500         # always enforced, every harness reports turns
coverage_target: 75     # the share of changed lines the tests must run, in percent
coverage_gate: { greenfield: true, brownfield: false }   # which flows run the coverage gate
```

As built (2026-10-03, `src/runtime/teampack/teampack.ts`, applying the every-key-must-be-written rule of section
12): every key above is required, including `skills` on each role, `routes` (which
may be `[]`), and `coverage_gate`, which states what an earlier draft called "greenfield only by
default". A route must list its phases; the earlier "lists none means all phases" is gone, since it
was an implicit default. Loading the teampack also reads every role's `agents/<role>.md`, reports what
is wrong in it together with the teampack's own problems, and checks that every listed skill has
`skills/<name>/SKILL.md`. The runtime reads the teampack once at startup and takes
its policy from it. The example teampack in `teampacks/example/` uses Claude Code for all three roles until
the OpenCode adapter exists (M4). Its engineer and its test-engineer run on Opus 5.5
(`claude-opus-5-5`, decided 2026-10-04; both were on Sonnet 5.5 before).

A role may also set `effort`, how hard its model thinks, so a team can run the same model with less
thinking per turn instead of only changing the model. Two decisions by Kristian on 2026-12-09: (a)
`effort` is optional, the one role key with no value required: a role without it passes no effort
setting, and its agent tool uses its own default; (b) any text is accepted: the runtime checks only
that the value is a non-empty string, refusing an empty or non-text one at load with the role named,
and passes it on exactly as written. It keeps no list of valid values for any harness: the
teampack's author writes a value the role's agent tool accepts, and a value the tool refuses fails
the session with the tool's own message. Claude Code receives it as `--effort <value>`, Codex as
`-c model_reasoning_effort=<value>` (a TOML string, beside the adapter's other `-c` overrides), and
OpenCode as `--variant <value>`. Every session started on a teampack role carries it (job sessions,
the park triage, the spec review, and the interviews; the learner's when its session is built); the
one-turn login check of `people` builds its own role and sets none. The example teampack sets no
effort on any role, so it runs on every agent tool's default.

The author of an agent's commits is the operator (decided 2026-10-04): git fills in the name and
email from the settings of whoever runs the runtime, and the pipeline sets nothing. The first real
sessions showed this is what happens when nothing is done, and Kristian chose to leave it so. The
alternatives were a name and email written in the teampack and set for every session, as
the earlier pipeline does through the session's environment, or the coder account's identity read from
the code host. Section 13 lists "commit author" among the conventions a teampack sets; under this
decision the teampack sets none.

Phase map and routes. The runtime resolves the role for a phase in two steps, both deterministic:

1. If a `routes` entry matches the files the phase will touch (the finding's file, the failing
   check's paths, the conflicting files) and lists this phase, that role runs it.
   This is how the earlier tool sent gateway findings to the gateway engineer, generalized.
2. Otherwise the `phases` entry for that phase.

There is no third step (decided 2026-10-03). Every phase must be listed under `phases`, and every
role named in `phases`, `routes`, or `reviewers` must be defined under `roles`; otherwise the runtime
refuses to start and names the phase or the role. A teampack with only an engineer and a reviewer writes
`engineer` on every line. This replaces the decision of 2026-09-19 that a missing phase or an
undefined role fell back to `engineer` with a ledger event: it predates the no-fallbacks rule
(section 12), and under it nobody could read from the teampack which agent ran a phase.

Every cap must be written too (decided 2026-10-03), all fifteen, for the same reason as the
settings of the runtime config: no number a job runs under is hidden in code. A cap left out refuses
to start and is named. The earlier pipeline gives every cap a default in code.

When findings in one round resolve to different roles, the runtime groups them by role and runs one
fix session per role, in a fixed order, rebuilding once after all of them. Writing roles that share
the engineer's session continuity (handoff file, resume rule) keep their own session id per role.

The example teampack ships three templates (engineer, reviewer, test-engineer) and maps the tests pass
and coverage top-ups to the test-engineer. Failing tests are repaired by the engineer in the build
gate, and the coverage gate has no repair of its own (decided 2026-11-06). Adding an agent is adding a file
under `agents/`, a line under `roles`, and a line under `phases` or `routes`. No runtime change.

Skills (decided 2026-09-19). A skill is a self-contained instruction file for one kind of task, such
as adding an endpoint or writing a migration. Standards are always loaded; skills are loaded only when
the task calls for them, which keeps an agent's context small. Each skill is a folder under `skills/`
with a `SKILL.md` carrying a name and a one-line description in front matter, plus any files it
references. Each role lists the skills it may use, so a reviewer never sees the engineer's skills. The
harness adapter installs them in the tool's native form where one exists (a Claude Code skills folder)
and otherwise writes a short index of name and description into the role's prompt with the files
readable under `.agent/skills/`. The skill text is identical either way. As built, every harness
gets the second form for now (assumption 81).

Agent definition files use front matter for `name`, `description`, and `read_only`, followed by the
role prompt in Markdown. The harness adapter translates this into its own format (a Claude Code
agent file and settings deny list, a Codex config, an OpenCode agent).

There is no `tools` list in v1 (decided 2026-10-03). `read_only` is the only permission an adopter
writes, and each harness adapter turns it into that tool's own settings: read-only means no editing
or writing tools. On top of it the runtime applies one fixed deny list to every agent, as section 9
requires: no push, no code host CLI, no network fetchers, no secret paths. An agent file then works
under any harness, which a list could not: Claude Code has named tools, Codex has only a sandbox
mode, and OpenCode has names of its own. The first draft had a `tools` allow list; the earlier tool and
the earlier pipeline both use Claude Code's tool names, the only harness either supports. The other
choices were a list in the harness's own words, which ties an agent file to one harness, and a
neutral vocabulary for the adapters to translate, which the three harnesses do not map onto
cleanly. Writing `tools` is refused with a message saying so.

A writing agent edits files only inside its own worktree (decided 2026-11-09). Its scratch files
belong there too, under `.agent/`, which the runtime git-ignores (section 9, invariant 6): session
recovery reads them back, they go with the worktree when the job ends, and two jobs never share
one. Kristian decided this after a real engineer session wrote its `.agent/plan.md` into the folder
above its worktree, then noticed and wrote it again in the worktree. As built for Claude Code, a
writing role is allowed `Edit(//<worktree>/**)` (the worktree's real path) instead of every edit,
and Claude Code holds `Write` and `NotebookEdit` to the same rule. Bash is not held to the worktree:
that needs an operating system sandbox, which is heavier and may get in the way of package installs
and builds, and is left until a write outside the worktree through Bash is seen. The other choice
was a sentence in the system prompt and no rule. Tried with one real session and the runtime's own
command line (2026-11-09, 0.01 dollars): `Write` into `.agent/plan.md` in the worktree went
through, `Write` to a file beside the worktree was refused, and the session said so and went on.

`read_only` is written in the agent file and nowhere else (decided 2026-10-03). The permission
travels with the prompt it belongs to, so an agent file copied into another teampack carries it along,
as in the earlier tool, whose agent files state their allowed tools in the header. The first draft also had
it on the role's line in `teampack.yaml`, one setting in two places; writing it there is now refused
with a message naming the agent file. The alternative was `teampack.yaml` only, with everything the
runtime acts on for a role on one line; the earlier pipeline is closer to that, with one settings file
per kind of role. As built (`src/runtime/teampack/agent.ts`): `name`, `description`, and `read_only` are
required, `name` must repeat the role's name, the prompt may not be empty, and any other key is
refused.

Rule for what goes where: if a rule can be checked mechanically, it belongs in `rules/` and the
runtime enforces it. If it needs judgment, it belongs in a prompt. Fragments are hypotheses that a
pattern generalizes; when one keeps mattering, promote it to a rule and delete the fragment.

## 8. Persistence, concurrency, effects

State is always in a database, and exactly two are supported: SQLite and Postgres. Decided 2026-09-19;
no third dialect and no adopter-supplied store, since every dialect is a test matrix we own and a
custom store could silently break the transaction guarantee the design rests on. Both run in CI.

One config key chooses. `database: sqlite` means a single file at `<runtime_root>/db.sqlite`
with no server, install, or account. `database: postgres` means Postgres, reached with the
`DATABASE_URL` connection string in the secrets file, since it carries a password (assumption 91;
first planned as the connection string written in the config). Same binary,
same schema, same migrations at startup, one store interface with two implementations behind a single
query layer, Kysely (a typed SQL query builder, not an ORM). The SQLite driver is `node:sqlite`, the
one built into Node (decided 2026-09-19): nothing to install and nothing to compile, so `npm install`
cannot fail on a missing C toolchain the way a native module can. Kysely's SQLite dialect is written
for better-sqlite3's interface, so `src/runtime/store/database.ts` holds a small shim, about twenty lines,
that presents `node:sqlite` in that shape; it is the only file that knows the driver. `node:sqlite`
ran without an experimental warning on Node 24.21 when checked; whether Node labels it fully stable
was not verified, and if it changes underneath us the shim is where that is absorbed. Storage adds no
runtime dependency beyond Kysely. Nothing else in the runtime knows which database is active. To keep one schema for both databases, columns use
only the types they share: text and integer. Booleans are 0 or 1, timestamps are ISO 8601 text in UTC,
structured detail is JSON text.

Where it runs is a separate question from which database it uses:

| Deployment | Storage | Why |
|---|---|---|
| Laptop, one person | SQLite | Zero setup. A sleeping laptop pauses jobs; recovery resumes them. |
| One VM, one team | SQLite is still fine | One process, one writer; write-ahead mode handles the load. |
| One VM, managed backups or outside tools querying | Postgres | Operational preference, not a need. |
| Several runner machines | Postgres, required | Leases need a store several processes can write to. |

The SQLite file must be on a local disk, never a network share; `doctor` checks this.

The database holds control state only, and stays small. Bulky artifacts stay as files under the
runtime root with their paths in the database: transcripts, worktrees, clones, specs, reports, handoff
files.

So the first choice is never a trap: `export` and `import` commands move a deployment from SQLite to
Postgres with its history, and `snapshot` copies a live SQLite file safely for backup. If a database is
lost outright, the work is not: branches and PRs are on the code host, and the runtime can re-adopt
open PRs.

Tables

- `jobs`: the state row. Spec id, repo, flow, state, branch, worktree path, PR ref, counters for
  every cap, cost totals per phase, session ids, timestamps, `runner_id`, `lease_until`, `version`.
- `job_events`: append-only ledger, indexed by job.
- `sessions`: one row per session with id, role, phase, transcript path, result summary, cost.
- `effects`: pending and executed outward actions with idempotency key, attempts, last error.
- `pull_requests`: the job's PR ref, base, head, state. One row per job, since every job opens exactly
  one PR; kept as its own table so re-adopting an open PR and a later change of mind stay cheap.

Metrics are computed from `jobs` and `job_events`. There is no separate facts table.

Transition rule. A transition handler reads the job row, computes the new state and the effects,
and writes job row, ledger events, and effect rows in one transaction with an optimistic version
check. Effects are then executed by a worker that marks each done or failed. A failed effect retries
with backoff up to a cap, then parks the job. This is the earlier pipeline's outbox pattern without a
broker: the same atomicity, one process.

Concurrency. A scheduler loop claims runnable jobs up to `max_concurrent_jobs`, one worktree each
under `<runtime_root>/worktrees/<job>`. Local clones live under `<runtime_root>/repos/<owner>/<name>`
and are fetched with a one-shot credentialed URL that is never written to git config. Clone and
fetch of the same repository are serialized with a per-repo lock; worktree operations are not.

A worktree the job already has is kept (decided 2026-10-03). Worktree preparation can run more than
once for a job, after a crash or a resume, and it leaves an existing worktree as it is, with all the
work in it, committed or not. This is the resume rule of section 5 applied to the first step: no
finished work is repeated. When the folder is gone and the job's branch is not, the folder is added
back from the branch with its commits. When the folder is there on another branch, the step refuses,
touches nothing, and says to remove the folder. The earlier pipeline deletes a leftover worktree and its
branch and starts fresh from the base branch, which suits a pipeline that reruns the coder after any
park before the pull request, and would lose work here.

A job's worktree is cleaned up as soon as the job ends, in `Merged` or `Cancelled` (decided
2026-10-17), as the earlier pipeline does. A parked job keeps everything, since a park is a pause and
a person may resume it. The alternatives were a sweep some time after the job ends, which leaves a
window to look at an ended job's worktree, and cleanup only when the operator asks for it.
Uncommitted work in the folder is lost. The job's local branch in the clone is deleted when the job
is `Merged`, since its commits are on the code host, and kept when it is `Cancelled`, so a cancel
made by mistake can still be recovered from the clone (decided 2026-10-17). The earlier pipeline
deletes the local branch in every case. Every job has names of its own (section 4), so a kept
branch never meets a later job for the same spec, which starts fresh from the base branch. (Before
jobs were named by the runtime, the same day, a kept branch was to be renamed out of the way and
the archive folder given a suffix; neither is needed now.) The job's folder `jobs/<name>/` moves to
`jobs/archive/<name>`, and the transcript paths in `sessions` are rewritten in the same step, so
`jobs/` lists only jobs that have not ended (decided 2026-10-17). The alternatives were to leave
the folder where it is, or to delete it.
A job cancelled while its pull request is open closes that pull request, with a
comment saying the job was cancelled, as the earlier pipeline does (decided 2026-10-17). It is best
effort: a failure is logged and the job stays `Cancelled`. Nothing is closed in dry run. The
alternatives were to leave it open with a comment, or as it is. The pipeline never deletes a branch
on the code host, as the earlier pipeline does not (decided 2026-10-17); a merged branch goes only by
the repository's own setting ("Automatically delete head branches" on GitHub), and the branch of a
closed pull request stays so it can be reopened. The alternatives were to delete it after a merge,
or after every end. A cleanup that fails is logged in the job's ledger and the runtime log, never
changes the job's outcome, and is tried again at every start of the runtime, which cleans up every
ended job that still has something to clean: a worktree, a folder outside `archive/`, or a pull
request still to be closed (decided 2026-10-17). The same step covers a runtime that stopped in the
middle, and the jobs that ended before cleanup was built. The alternatives were to leave leftovers
to a person, as the earlier pipeline does, or a button on the dashboard.
The details, as built and accepted (2026-10-19). The `cleanup-worktree` effect closes the pull
request of a cancelled job, whoever cancelled it, with the comment "Closed by AgentsAtWork: job
<name> was <reason>. The branch is kept, so this pull request can be reopened."; it reads the pull
request first, and one a person merged or closed meanwhile is recorded as such and left alone. When
the close fails, the rest of the cleanup waits for the next start too. Then it removes the worktree
even with uncommitted changes, a merge under way, or a lock (`git worktree remove --force --force`),
deletes a merged job's local branch, rewrites `sessions.transcript_path` (the ledger and
`jobs.worktree_path` keep the paths as they were), and archives the folder, in that order. The
handler never throws and does not use the effect's own retries; the next try is the next start. In
dry run the pull request stays on record as open, so the job is queued again at every start and
logs that it would close it. The clone in `repos/` is never removed, and nothing deletes the kept
branches of cancelled jobs. First real run 2026-10-19, on the eight ended jobs `SAMPLE-3` to
`SAMPLE-10`: every worktree removed, the three merged jobs' branches deleted and the five cancelled
jobs' kept, every folder archived with its 26 transcript paths rewritten, and pull request 3 of
`SAMPLE-7` left open in dry run with `wouldClose` in the ledger.

Multi-runner. With Postgres, several runtimes may share the tables. A job is claimed by writing
`runner_id` and `lease_until`; only the holder processes it, because its worktree is machine-local.
Expired leases are reclaimed after a grace period. Not needed for v1 operation, designed in so it is
not retrofitted. Built in M4 as assumption 91 says.

Runtime root layout

```
<runtime_root>/
  repos/           local clones (the inbox/ spec folder was dropped 2026-11-21, section 2)
  worktrees/       one per active job
  jobs/<name>/     logs/<phase>-<timestamp>.jsonl transcripts, .agent artifacts, report.md and report.json
  jobs/archive/    ended jobs
  STOP             kill switch: pauses intake and new sessions while present
  db.sqlite        local mode
```

## 9. Safety invariants

Enforced in the runtime as code, before any adapter call. These replace the earlier tool's hooks, which only
guard a Claude Code session.

1. Agents never hold repository or tracker credentials. The harness environment is built by the
   runtime and contains only the model provider credential for that role.
2. Agents never push. Every push, PR, review, comment, merge action runs in the runtime under a
   per-role identity.
3. Dry run is on by default. In dry run every outward write is logged, not executed, and PRs get
   number 0 so the flow can be driven by dev endpoints.
4. The pipeline never writes to the base branch and never force pushes, with one exception
   (decided 2026-11-22): the first push of a branch rebased on the base right before it replaces
   the branch on the code host with `--force-with-lease`, held to where the branch stood when the
   rebase was made, after any commits a person pushed to it were taken in. Once the pull request
   is open, conflicts are resolved by merging base into the branch.
5. Protected paths are rejected before review ever sees the diff. Human-merge paths may be reviewed
   and approved but never auto-merged.
6. Runtime state never lands in the target repository. Every path under `.agent/` written into a
   worktree is git-ignored by the runtime and stripped before push.
7. Every loop has a cap and every cap parks rather than errors. Two caps do not park, because what
   they bound never blocks a merge (section 5): the coverage top-up cap flags the shortfall and
   carries on, and the question cap says so once on the PR and then ignores further questions.
   An empty required-checks set never means merge anything; it parks.
8. Spend is booked from transcripts on disk, recomputed rather than accumulated, combined by max so
   redelivery cannot double count. The per-job budget is layered (decided 2026-09-19): a dollar cap,
   a token cap, and a turns-and-wall-clock cap. The runtime enforces every level the harness can
   report, and every harness reports turns and time, so a working ceiling always exists. A job past
   any cap parks. `doctor` states which levels each configured harness supports.
9. The pipeline never dismisses a human review and never resolves a thread it did not author.
10. A killed session ends quietly; the saga is already moving to `Cancelled`.

Isolation (decided 2026-09-19). Host by default, container as a supported option in v1. Out of the box
a job's sessions and builds run directly on the machine as the runtime's user, protected by the
harness's own permission settings (the deny list for push, code host CLIs, network fetchers, and secret
paths), so a first run needs no Docker. Setting `isolation: container` for a repo runs the whole job,
agent sessions and stack commands alike, inside a container that can see only that job's worktree, with
an image per stack and the model credential passed in at start. The seam is designed in from M1, so
every session and every stack command already goes through one `Executor` interface with a host
implementation; the container implementation lands by M4 (built 2026-11-18, assumption 86). The README states plainly what host mode
does and does not protect against, and recommends a dedicated machine or container mode for untrusted
repositories. Container mode also answers the several-toolchains-on-one-machine problem.

In host mode an agent may run any command except those on a fixed deny list (decided 2026-10-03).
The list, as the Claude Code adapter applies it: `git push`, `git -C`, `gh`, `curl`, `wget`, `ssh`,
`scp`, web fetch and search, and reading SSH keys, code host credentials, Claude credentials, and
the runtime's secrets file. A read-only role is also denied the editing tools, `git add`, and
`git commit`. One session is let through web fetch and search: the park triage (decided
2026-11-21, section 14 item 4). This works for any stack with nothing to set up. Its weakness is accepted: a deny list
blocks only what someone thought of, and it cannot stop a read-only role from writing a file through
a shell command. The earlier pipeline draws the line the other way, with an allow list of about forty
named commands (`dotnet`, `npm`, `git`, `ls`...) and everything else refused; that is safer, but the
list is stack-specific, so an adopter would have to write it, and an agent needing an unlisted
command would fail until it was added. Container mode is the boundary for untrusted repositories.

Every session gets `GH_CONFIG_DIR` pointed at an empty folder, whatever `session_env` lists
(decided 2026-10-24). The deny list matches how a command line begins, so `gh` inside another
program (`sh -c "gh pr list"`) is not known to be refused, and the operator's `HOME` in
`session_env` would then hand it the operator's own login. With an empty config folder gh finds no
login at all, however it was started: tried on this machine, `gh auth status` says "You are not
logged into any GitHub hosts". The config refuses to list gh's login variables under `session_env`.
The pipeline's own gh calls (push, pull requests) do not run in a session and keep the runtime's
environment. The alternative was to write the gap down and wait for container mode.

The same holds for git (decided 2026-10-24). `git push` is denied, but `git -c x=y push`,
`sh -c "git push"`, or an alias do not begin with it, and a worktree's clone has no remote, yet a
push to a URL named in full would ask git's credential helper, which on a Mac is often `osxkeychain`
in the system config and answers with the operator's login. Seen on this machine: the helper is in
`/opt/homebrew/etc/gitconfig`, and it answered for `github.com`. Every session therefore gets
`GIT_CONFIG_NOSYSTEM=1`, so git ignores the system config; `GIT_TERMINAL_PROMPT=0`, so it never
asks; and `GIT_SSH_COMMAND=false`, so it cannot reach a remote over ssh with the operator's keys.
The operator's own `~/.gitconfig` still applies, so commits keep the operator's name; a credential
helper set there is not turned off, and it is the operator's to check. The config refuses to list
any of these variables, or `SSH_AUTH_SOCK` and the askpass variables, under `session_env`. The
alternative was to write the gap down and wait for container mode.

## 10. Observability

- Every session transcript is streamed to disk line by line, so a killed session leaves a complete
  prefix.
- Every state change, gate result, and effect is a ledger row. The report for an ended job is built
  from the row and the ledger only, and served as Markdown and JSON.
- Evidence for the later self-improvement and fix-triage loops is captured from the first release, as
  ledger events with structured detail: every human review and review comment routed to an agent,
  every permission denial from a session (tool, input, phase), a normalized signature of each shell
  command an agent ran, every park with its exact reason, every session restart, and every error
  result envelope. Nothing reads these in v1 beyond the dashboard; they exist so the loops have
  history to learn from when they arrive.
- A dashboard page over the ledger: job list with state, cost, PR links; job detail with timeline,
  live transcript, current diff, resume and cancel. Embedded in the runtime, no build step.
  Changed by Kristian on 2026-11-28, after the trial showed the pages hard to read: the dashboard
  becomes a front end of its own on the runtime's JSON API, built with Vite, React, Tailwind, and
  shadcn/ui (its components copied into the repository), in a `dashboard/` folder with its own
  `package.json`, so the UI's packages stay out of the runtime's dependencies. Vite builds it into
  static files that the runtime serves itself, never from a CDN, so it works with no internet and
  loads no code from elsewhere. The alternatives were no framework with a small design system of
  our own, Preact or Lit without a build step, and React with our own components or a packaged
  library (Mantine, MUI). The cost is a front-end build in `npm run build` and a second way of
  working in the repository. The look, decided by Kristian on 2026-11-29 in place of tweakcn's
  "Modern Minimal" theme chosen the day before: a brand theme in `dashboard/src/theme.css` that
  takes the colors of the Pet Parent Connect admin dashboard (Tailwind's gray and blue palette,
  a gray-900 page with gray-800 cards and gray-700 borders, blue-600 for actions, the system
  font stack, and Tailwind's default mono), dark by default with its light mode behind a toggle
  (the same palette turned over, on a `#cfcfcf` page, Kristian's choice of 2026-11-28, so the
  white cards stand out). The theme is tokens only: shadcn's components keep their own radius
  (0.375rem), hover, focus ring, and padding, so the file can be copied unchanged into Pet Parent
  Connect, which Kristian means to move to shadcn later, and into other dashboards. There is no
  other accent color: every action button is solid blue, except Cancel and Decline, which are
  outline buttons whose confirm dialog has the one red button (Kristian, 2026-11-28). Status
  colors are added in the theme's own style (a dark tint, colored text, a thin border): red for a
  job that needs a person, green for merged, yellow for warnings and dry run; a job in progress is
  gray, so blue stays the color of what a person can do, except the turning ring shown while the
  runtime is at work on a job, which Kristian made blue on 2026-11-28. No font is bundled or
  loaded from a font service: the system's own fonts are used. The alternatives were graphite with orange, with blue, and
  with orange for the brand and blue for activity. Built the same day (assumption 115), in the
  layout of shadcn's dashboard block.
  Changed on 2026-12-18 to Annualia's look, so the two match: a black page with `#080808` cards
  in dark mode, a `#e6e6e6` page with white cards and white, outlined fields in light mode, and a
  0.625rem radius (values in `dashboard/src/theme.css`). The mode now follows the computer's
  setting, with a System, Light, and Dark switch in the title bar; only Light or Dark is kept, in
  localStorage under `agentsatwork.theme`, and a script in `index.html` sets it before the page is
  drawn. A choice kept under the old key, `agentsatwork-theme`, is not read.
- Metrics endpoint: jobs started, merged, cancelled, parked; merge rate; cost per merged PR; time to
  first PR and to merge; CI-red rate; rounds per job; human interventions. Anonymous by design.
- The dashboard and every endpoint bind to localhost by default. Binding to any other address
  requires an access token, checked on every request; the runtime refuses to start otherwise.
  Decided 2026-09-19.
- Notifications (decided 2026-09-19): the runtime posts a JSON event to a configured webhook URL when a
  job parks, merges, or is cancelled, with the job id, the reason, the PR link, and the dashboard
  link. A built-in formatter shapes the payload for Slack incoming-webhooks; the generic form works
  with Teams, Discord, or anything that accepts a POST. No interactive bot, no app to register, and
  acting on a job happens in the dashboard. Notification failures never affect a job.
- Telemetry is opt-in only (decided 2026-09-19). Off by default: nothing leaves the adopter's machine
  except calls to the services they configured. Setting `telemetry: { enabled: true }` shares one
  anonymous record per finished job: flow, stack, harness, outcome, failure stage, durations per
  stage, rounds, and the runtime version. Never repo names, spec text, code, paths, identities, or
  costs. `agentsatwork telemetry show` prints exactly what would be sent, and the README states all
  of this. The collector is not part of v1; the flag and the record schema ship first so the promise
  is fixed before any data flows.
- Structured logs to stdout. Under systemd, ready and stopping notifications. Decided by Kristian
  on 2026-11-28, after the trial showed the raw lines were hard to read: the logs are written by
  pino, in pino's own shape (`level` as a number, `time` in milliseconds, `pid`, `hostname`,
  `msg`), so log tools and pino-pretty read them as they are and the hostname tells several
  runtimes apart; `agentsatwork logs` follows the service's journal and shows it with pino-pretty,
  one readable line each (`--since`, `--no-follow`); setup's service step prints
  `sudo usermod -aG systemd-journal <account>` beside the systemctl lines, so the runtime's account
  may read its own log, and doctor checks it. The alternatives were our own small formatter, our
  own field names (`at`, `level` as a word, `message`) configured in pino, and a pipe from
  `journalctl` run by root. A logging library was never weighed when the project started; this is
  that choice, made late.

## 11. The conversational front end

Five conversations. Four are ported from the earlier tool's skills with company content removed; `draft` is
new. They never touch the
runtime's internals; each ends by offering to `submit` the spec, which files it as a tracker item the
runtime will claim (the inbox was dropped 2026-11-21, section 2).

- `draft` (decided 2026-09-19): starts from an idea in a few sentences and writes the PRD. It asks,
  one question at a time, who the users are, what problem this solves, what is in scope, what is
  explicitly out of scope, and how success will be judged, then writes a PRD for the person to review
  and edit. The earlier tool has no equivalent; it refuses to start without a PRD. Optional: anyone who
  already has a PRD skips it. The PRD remains a human decision: `draft` never submits anything, and
  its output only moves forward when the person runs `interview` or `plan` on it.
- `onboard`: walks a new team through making the teampack their own: their standards, the agent
  prompts, and the harness and model of each role. Narrowed on 2026-11-20 (section 13, Setup): the
  accounts, tokens, config files, and the first dry-run job moved to `agentsatwork setup`, which is
  plain code. The script under `conversations/onboard.md` still covers everything until that change
  is built.
- `interview`: produces a TRD for a greenfield job, one question at a time, feature checklist from the
  PRD first.
- `validate`: checks every PRD feature landed in the TRD, patches gaps.
- `plan`: analyses a PRD against the repository, writes a change plan for a brownfield job.

They must work for a user who has only Codex, or only OpenCode, not just Claude Code. So:

- Each conversation is a harness-neutral script: a Markdown document under `conversations/` that
  states the dialogue, the questions in order with their defaults, the template to fill, and the file
  to write at the end. Scripts never name a harness tool. They say "ask the user", "read the file",
  "write the spec". Multiple-choice questions are plain numbered options in text.
- The runtime CLI launches them: `agentsatwork draft`, `interview`, `validate`, `plan`, `onboard`. Each command
  opens the user's configured harness in interactive mode through the harness adapter's `interactive`
  method, with the script as the system prompt and the workspace as the working directory. The
  conversation runs in the user's own tool with the user's own model.
- Chaining is deterministic and lives in the CLI, not in the prompts: `interview` runs the interview,
  then `validate`, then offers to submit. `draft` ends by offering to continue into `interview` for
  something new or `plan` for a change to existing code. The earlier tool chained by having one skill invoke the next slash
  command, which was a Claude Code convention and a recurring source of failure.
- Optional shims under `shims/` wrap the same scripts for users who prefer to start from inside their
  tool: a Claude Code skill, a Codex custom prompt, an OpenCode command. A shim is a few lines that
  load the script. The script is the single source of truth; shims are generated, never edited.

Out of scope for the scripts: anything the harness cannot do in interactive mode. That keeps them to
reading files, asking questions, and writing files, which is all four conversations need.

## 12. Configuration

Runtime config in `agentsatwork.yaml`. Secrets in an env file with mode 600, never in config.

Settings come from the file and nowhere else (decided 2026-10-03). No environment variable overrides
a setting: an override would give one setting two sources with a precedence, which the no-fallbacks
rule below forbids, and nobody could tell from the file what the runtime is using. To run with
different settings, name a different file with `--config`. The earlier pipeline allows overrides, as any
.NET app does by default (an environment variable beats `appsettings.json`); this is a deliberate
difference. The first draft of this brief had overrides for six settings.

Every setting must be written (decided 2026-10-03). The runtime has no built-in default for any
setting: one left out refuses to start, and all missing settings are named at once. What the runtime
uses is then exactly what the file says, with nothing implicit. The earlier pipeline gives every option a
default in code; this is a deliberate difference. The cost is accepted: the smallest config is the
full example below, and a release that adds a setting makes existing files refuse until it is added.
`onboard` writes the file, and `agentsatwork.example.yaml` in the repository is complete and tested,
so nobody starts from an empty page.

The rule holds for every file an adopter writes (decided 2026-10-03): the runtime config, `teampack.yaml`,
agent files, the repo's `.agentsatwork.yml`, and spec front matter. Any key that changes what the
runtime does must be written; a list may be empty but must be present (`routes: []`). Only pure
information may be left out, such as a spec's `title`, `author`, and `tracker_ref`, because leaving it
out changes no behavior. One role key in `teampack.yaml` is the exception (decided by Kristian on
2026-12-09, section 7): `effort` may be left out, and then the agent tool's own default applies. Where an older passage of this brief still says a key is optional, has a
default, or falls back, this rule wins, and the passage is corrected when the code for it is written.
Known cases: a role's `skills`, `read_only` in its agent file, `routes`, and the coverage gate per flow in
`teampack.yaml`; the build, test, and migration commands, the auto-merge label name, and `isolation` in
`.agentsatwork.yml`.

An optional feature is written out too (decided 2026-10-03). `tracker`, `notify`, and `telemetry` are
required sections, each with `enabled: true` or `enabled: false`, so the file says in plain words
that a feature is off. When a feature is on, every key in its section is required. When it is off the
other keys may be left out, and any that are written are still checked.

No fallbacks (decided 2026-09-20). This is a rule for the whole project, stated here because config
is where it first applied: a thing is looked for in exactly one place, and when it is not there the
runtime refuses with a message naming that place. No search order, no "otherwise try". A search order
makes the same command do different things depending on hidden state, and nobody can tell which
source won.

So the config file is `agentsatwork.yaml` in the working directory, and nowhere else. `--config <path>`
names a different file; that is an instruction from the person typing, not a fallback, and when it is
given the working directory is not looked at. There is no per-user file under `~/.config` and no
environment variable that chooses the file. A background service carries `--config` in its start
command. (The first draft said "beside the binary", which suits a service deployed into a fixed
folder like the earlier pipeline, not a CLI installed by npm.)

The file is validated strictly at startup (decided 2026-09-20). A misspelled key, a missing required
value, or a value of the wrong type refuses to start; every problem is reported at once, with its
line and, for a misspelled key, what was probably meant. A typo never falls back to a default in
silence. The earlier pipeline validates nothing at startup, so a wrong config there produces a pipeline
that rejects every spec or parks every job; this closes that gap. The schema is plain TypeScript in
`src/runtime/config/`, no validation library. Validation here covers only what the file says. Anything
that needs the outside world (tokens valid, repo reachable, toolchain present) belongs to `doctor`.
The details the loader had to settle that this brief does not are listed as assumptions 11 to 17 in
section 15.

Secrets come from the env file and nowhere else (decided 2026-10-03). The process environment is not
read, so a token exported in a shell is ignored, as in the earlier pipeline. One place holds every secret,
and that place has an enforced mode.

Paths have one rule (decided 2026-10-03), for `secrets_file`, `runtime_root`, and `teampack` alike: `~` is
the home folder, an absolute path is itself, and a relative path is relative to the folder that holds
the config file, never to the folder the command was started from. The same file then means the same
thing wherever it is run, and a config folder with its teampack beside it can be moved as a unit.
The earlier pipeline resolves some paths against the home folder and some against its install folder.

The base branch has one source (decided 2026-10-03): `base_branch` in the repository's own
`.agentsatwork.yml`. The branch is a fact about the repository, so it lives there, beside its stack
and commands. The first draft also allowed it on the repo's line in the allow list and as
`target_branch` in a spec; both are gone, and writing either is refused with a message saying where
it belongs. The earlier pipeline keeps it in the allow list of its config. With nothing left to say about
a repository in this file, `repos` is a plain list of `owner/name` (working assumption 28 in section
15 covers that change of shape).

The repo allow list matches by exact case (decided 2026-10-03). A spec must name the repo with
exactly the casing written under `repos`, otherwise it is rejected with a message showing both
spellings. The runtime does no case folding, although GitHub would accept either spelling;
the earlier pipeline compares ignoring case. An empty allow list refuses to start, since it would
otherwise start and then reject every spec.

The config names the env file (decided 2026-10-03): `secrets_file` is a required setting like the
rest, so the file says where its secrets are, and two deployments on one machine can keep separate
secrets. A relative path is relative to the config file. The earlier pipeline fixes the path in code
(a file under `~/.config`); this is a deliberate difference. The format is the earlier pipeline's:
one `KEY=VALUE` per line, no quoting, no `export` prefix.

Secrets have short names (decided 2026-10-03), in the earlier pipeline's style: `DASHBOARD_TOKEN` now,
`CODER_PAT`, `REVIEWER_PAT`, and `NOTIFY_WEBHOOK_URL` when M1 and M2 need them. The file holds nothing
but AgentsAtWork secrets and is never read as environment, so a product prefix would add nothing. A
secret written into `agentsatwork.yaml` (such as `dashboard.access_token`) refuses to start, with a
message naming the line to put in the secrets file.

A repository's build and test commands see only the environment variables the config lists (decided
2026-10-03). Those commands run code an agent wrote, so whatever they can see, agent-written code can
see. `command_env` names the variables that pass through, with the values the runtime was started
with; nothing else of the runtime's environment reaches a command. The list is required and may be
empty. A build that needs a variable not on the list fails until it is added, which is the accepted
cost. The earlier pipeline does the opposite for its agent sessions: the whole environment passes, minus
a fixed list of token names, so a token under any other name leaks through. A listed variable that is
not set where the runtime was started refuses to start and is named; that follows from the
no-fallbacks rule and was not asked separately.

An agent session has a list of its own, `session_env`, under the same rule (decided 2026-10-03):
what the coding-agent program needs to run and to reach its model provider: `PATH`, `HOME`, and for
Claude Code on macOS also `USER`, without which it cannot read its login from the keychain and ends
with "Not logged in" (found in the first real session, 2026-10-04). The two lists are separate because their contents differ: a package registry token belongs
to the build and never to the agent (section 13). The alternative was to fix `PATH` and `HOME` in
each harness adapter with no setting, which hides the list in code and leaves an adopter who needs
one more variable, a proxy or an API key, with no way to add it. The earlier pipeline passes its whole
environment to a session, minus `GH_TOKEN` and `GITHUB_TOKEN`; in the earlier tool the agent sees
everything, since it runs in the developer's own session.

Mode 600 on the secrets file is enforced (decided 2026-09-20). If group or others can read it, the
runtime refuses to start and prints the fix, `chmod 600 <path>`, the way SSH treats a private key.
The earlier pipeline only documents the mode. Reading the config does not fail on a missing secrets
file. Starting the runtime does, since 2026-10-04: even a dry run fetches the repository with the
coder's token, so `agentsatwork start` refuses without `CODER_PAT` and names the file.

```yaml
secrets_file: ~/.config/agentsatwork/env   # KEY=VALUE lines, mode 600; people/<email>/ beside it
runtime_user: agentsatwork  # the account the runtime runs as; setup, doctor, start refuse any other
people:                     # whose issues become jobs, each on their own agent logins (section 13)
  - { email: dana@acme.example, github: dana-acme }
runtime_root: ~/agentsatwork
database: sqlite            # or postgres, with DATABASE_URL in the secrets file (assumption 91)
dry_run: true
max_concurrent_jobs: 2
teampack: ./teampacks/example
repos:                      # allow list; a spec naming a repo outside it is rejected
  - acme/api
  - acme/web
command_env: [PATH, HOME, NPM_TOKEN]   # what a repository's build and test commands may see
session_env: [PATH, HOME, USER]        # what an agent session may see
forge: { kind: github, coder: agentsatwork-bot, reviewer: agentsatwork-reviewer }   # the two accounts' names
tracker: { enabled: true, kind: github }   # issues of the repos above, assigned to the coder
notify:  { enabled: true, format: slack }   # or generic; the webhook URL comes from the env file
dashboard:
  bind: 127.0.0.1:5199      # any address other than this machine requires an access token
  # the token comes from the env file, never from this file
telemetry: { enabled: false }
```

### Starting the runtime

`agentsatwork start` runs the runtime (decided 2026-10-03): the scheduler loop and the dashboard, in
the foreground, until it is interrupted. There is no background mode; a service manager such as
systemd runs the same command, with `--config` naming the file. On start it logs every setting in
use, never a secret. On SIGINT or SIGTERM it finishes the scheduler pass in progress, closes the
dashboard and the database, and exits 0. It exits 1 when it cannot start as configured, with the
reason and the fix, and 2 on wrong usage. Decided by Kristian on 2026-11-28, after a restart on
the trial server cut off a plan session that then parked the job and paid for a triage: an
orderly stop ends the work under way at once instead of waiting for it, applies no event and
settles no effect from then on, and keeps a cut-off session open with the mark `stopped`; the
next start resumes it through `SessionInterrupted` with `restart`, which uses none of the job's
`session_recoveries`, while a crash still does. The service file has `KillMode=mixed`, so systemd
signals the runtime alone. The alternative was counting a restart like a crash, which parks a
healthy job after a few restarts.

As built in M0, the runtime ran dry only, and every effect was logged and marked done without
anything happening; a job moved when an event was injected. Since 2026-10-04 `agentsatwork start`
runs the real effect handlers, and `dry_run: true` means what safety invariant 3 says: the work on
this machine is real (the fetch, the worktree, the agent sessions, the build and tests), and only
what would leave the machine, the push and the pull request, is withheld and written to the ledger.
So even a dry run fetches from the code host and spends money on sessions, and the runtime refuses
to start without `CODER_PAT` in the secrets file. `dry_run: false` starts as well, since the first
real pull request was opened on purpose that same day: the pipeline then pushes the job's branch and
opens its pull request, and the job waits in `AwaitingCi`, since nothing after that is built. The
M0 way of driving a job purely by injected events lives on in the tests. In dry run the dashboard
carries two dev endpoints, `POST /dev/jobs` and `POST /dev/jobs/<id>/events`, which create a job and
inject an event; they remain for the events the poller will report once it is built. Beside
them: `GET /healthz`, `GET /jobs`, `GET /jobs/<id>` (the job and its ledger), and the page at
`/dashboard`. The choices this forced are assumptions 21 to 25 in section 15.

## 13. Adopter setup and the doctor command

What an adopter sets up falls into three groups. The split is the point: the first group is short and
required, the second has working defaults so day one is not a wall, and the third is never theirs.

Required before any job can run

- A coding-agent CLI (Claude Code, Codex, or OpenCode) installed and authenticated, per role if roles
  use different tools.
- Two code host identities, a coder and a reviewer, as different accounts (section 6). On GitHub
  each needs a fine-grained token covering the target repositories: the coder's with Contents and
  Pull requests read and write, the reviewer's with Pull requests read and write and Contents read.
  In an organization that approves fine-grained tokens, an owner approves both.
- The repo allow list in the runtime config, and an `.agentsatwork.yml` in each target repo: stack,
  build and test commands, base branch, protected paths, human-merge paths.
- On the code host: a branch ruleset with required checks, auto-merge enabled, and the auto-merge label.
  The tool cannot create these, and without required checks every job parks by design.
- The stack's toolchain on the machine, and credentials for any private package registry. Registry
  credentials belong to the build environment the stack adapter uses, never to the session
  environment an agent sees.
- Storage needs nothing for SQLite. Postgres needs a connection string, `DATABASE_URL` in the
  secrets file.

Has a working default, improve for quality (the teampack, roughly in order of impact)

1. Standards: the team's coding, testing, and PR rules as Markdown.
2. A golden sample: a reference service or module per stack, kept in the teampack, that agents read as
   the source of truth and greenfield jobs follow (section 15, closed 2026-11-09).
3. Agent definitions: system prompt, allowed tools, read-only flag, harness and model per role.
4. Skills per role.
5. The review rubric: what reviewers check, the severity definitions, how many reviewers run.
6. Spec templates and the interview questions for their domain.
7. Conventions the runtime enforces: PR title format, PR body template, commit author, branch naming.
8. Known-noise lists: flaky checks and transient CI signatures, retried instead of fixed.
9. Tracker mapping, the notification webhook, the phase map and routes, every cap and gate switch.

Never theirs to change: the state machine, the safety invariants, the ledger, session recovery, the
effects mechanism, the adapter interfaces. Needing to edit one of these is a product bug.

### Setup

Decided by Kristian on 2026-11-20, asked how a company that finds the open source repository gets it
configured. The person who sets it up the first time is expected to be technical and at a terminal.

- `docs/getting-started.md` is the one walkthrough from nothing to a first dry-run job and then a
  first real merge. It follows `agentsatwork setup` step for step, so the two never disagree.
- The adopter starts in a playground, to try the pipeline on before their real repositories. Since
  decision 9 below, the playground is a copy of one of their own repositories, not a template.
- `agentsatwork setup` is a terminal walkthrough in plain code, with no agent session and so no model
  spend. It does the mechanical part: prerequisites, where things live, the two accounts and their
  tokens, the playground repository and its settings on the code host, the repository config, a copy
  of the example teampack, the runtime config with `dry_run: true`, and `doctor`. It ends with
  everything checked and the runtime running; the first dry run on the example teampack follows when
  the person files an issue (decision 18). Each step is checked with `doctor`'s own checks before
  the next one starts.
- `onboard` keeps the part that needs judgment: making the teampack the team's own (section 11).

The details were decided one at a time, the nineteen below, and are built (2026-11-26, assumptions
106 to 110; decision 19 on 2026-11-28, assumption 111): `agentsatwork setup`, `agentsatwork people add`, the people and their logins in the
runtime, the daily look at the logins, the People page, and `docs/getting-started.md`.

1. (2026-11-25) `setup` runs on the server that will run the runtime, over SSH, from the first
   step. The person clones the repository there, and the first dry run on the playground happens
   on the machine that will do the real work, so it proves that machine's toolchains, agent logins,
   and disk at once. At the end `setup` offers to write a systemd unit and prints the SSH tunnel
   command for reaching the dashboard. The alternatives were a trial on the person's laptop first,
   moved to the server by a second, shorter `setup` (the server's own problems show only in the
   second round), and a container image with a compose file (it cannot carry every company's
   toolchains; it may come later as an extra without changing `setup`).
2. (2026-11-25) The runtime runs as a dedicated account, `agentsatwork`, that the person makes.
   `setup` checks which account it runs as; on a personal one it prints the one `sudo useradd` line
   and the `sudo -iu agentsatwork` line, and stops. The clone, the agent logins, the secrets file,
   and the systemd unit all belong to that account, which holds nothing else, so in host mode an
   agent reaches nothing of the person's. `setup` never uses sudo itself. How `setup` tells a
   personal account from a dedicated one is decision 12. The alternatives were the person's own
   account (only the deny list between an agent and their keys and other work) and an account
   `setup` makes itself (it would have to run as root).
3. (2026-11-25) Agents use the company's subscriptions, never API keys, in `setup`: each tool the
   teampack's roles use is logged in with the tool's own subscription login, and `setup` walks no API
   key path. Pay-per-token keys cost far more for the volume a pipeline runs. The earlier pipeline does
   the same: each developer's `claude setup-token` subscription token runs their sessions. A key
   listed by hand under `session_env` still works; getting-started does not offer it. The
   alternatives were API keys only, and a choice per tool between the two.
4. (2026-11-25) Claude Code reaches the server as the earlier pipeline's does: each developer runs
   `claude setup-token` on their own machine, which prints a subscription token good for a year,
   and the token is installed on the server, hidden as it is typed, and handed to the sessions of
   that developer's jobs as `CLAUDE_CODE_OAUTH_TOKEN`. Each developer's own subscription runs their
   jobs, so what each person spent can be seen. This takes "running each job on its author's own
   agent account" off the Maybe list in section 14. It needs what the runtime does not have yet: a
   secret from outside the runtime's own environment handed to a session, and a warning before a
   token runs out. Codex and OpenCode are still open. The alternative was `claude auth login` on the
   server as the runtime's account: one shared login, nothing new to build, nothing that runs out.
5. (2026-11-25) A person is known by their email, the one key that means the same person in Jira,
   GitHub, and Linear. Since GitHub shows an email only when its owner made it public and Jira Cloud
   can hide it, the runtime config gains a `people` list: each person's email and their identity in
   each tracker the company uses (for GitHub, the login). A person's token sits in a folder named by
   their email, mode 600. An issue whose author is not on the list, or is listed with no token, is
   refused at intake with a comment that says why; there is no shared default account to fall back
   to. Spend is counted per email. The alternatives were asking the tracker for the email and
   refusing when it is hidden (most GitHub authors would be refused), and an `author:` email in the
   spec (anyone could spend a colleague's subscription).
6. (2026-11-25) An issue the runtime files itself as the coder (a flaky or slow test after a merge,
   a follow-up of an unfixed finding) runs on the account of the person whose merged job it came
   from. The runtime already records which job each filed issue came from, and intake reads it.
   The spend stays with the work it grew out of, and the automatic flow is kept. The alternatives
   were one person named in the config for all runtime-filed work, and leaving such issues until
   a person on the list takes them (which would undo the automatic jobs of section 14 item 6).
7. (2026-11-25) Codex and OpenCode are per person too, from the first version: each person's login
   for each tool sits in a folder named by their email (`CODEX_HOME` for Codex, OpenCode's data
   folder for OpenCode), filled by running the tool's own login on the server once per person, which
   a command walks through. The same rule holds for every tool. The alternatives were per-person
   accounts for Claude Code only, refusing a teampack that uses the other two until they are decided,
   and one shared login of the runtime's account for the other two (spend per person incomplete,
   and the default account decision 5 ruled out).
8. (2026-11-25) A person is added by a command the operator runs on the server,
   `agentsatwork people add <email>`. It asks for the GitHub login, then the Claude token, hidden as
   it is pasted (the developer sends it over a safe channel); for Codex or OpenCode it runs the
   tool's own login, whose link and code the developer approves from their own machine, so they
   never need the server. It checks each login with a one-turn session, as the earlier pipeline's
   account script does, and then writes the person's `people` entry and folder.
   `setup` runs the same command for the first person. Later, Kristian expects self-service on the
   dashboard, where each developer adds their own token and nobody else sees it; that needs a
   sign-in on the dashboard, which it does not have. The alternative was editing `people` and
   placing the files by hand, checked by `doctor`.
9. (2026-11-25) The playground is one of the company's own repositories, chosen by the person:
   `setup` asks which, and advises a copy or a fork so the original is never touched (GitHub does
   not fork into the owner's own organization, and forking private repositories depends on the
   organization's policy, so often it is a new repository with the code pushed into it). It then
   walks through what a copy needs, each step checked with `doctor`: GitHub Actions turned on (off
   by default on a fork) and the secrets its CI uses, the coder's and reviewer's access, a ruleset
   with required checks, auto-merge, and the label, an `.agentsatwork.yml` with the stack detected
   and the build and test commands proposed for the person to confirm. A dry run on their own code proves their toolchain on the server and the agents
   in their kind of code, which a template cannot. No template ships. The alternatives were a
   template kept in this repository (changed in the same commit as any new required key), the
   sample made a GitHub template, a fresh template repository, and offering the person's own
   repository or a template (two paths to keep green; a template can come later if first-day
   failures show the need). Reworded by Kristian on 2026-11-28, after the trial: the person
   chooses any repository, and `setup` recommends a copy rather than asking for one, saying that
   nothing is pushed or opened in it while `dry_run` is on.
10. (2026-11-25) The runtime runs as a systemd system unit. At the end `setup` writes
    `agentsatwork.service` (with `User=agentsatwork` and `agentsatwork start --config <path>`) into
    the account's folder, prints the sudo lines that copy it into `/etc/systemd/system`, enable it,
    and start it, waits, and checks that the service runs; `journalctl -u agentsatwork` shows its
    log. `setup` still never runs sudo itself. The alternatives were a user unit, which `setup`
    could enable itself but which needs `sudo loginctl enable-linger` to outlive a logout and start
    at boot, and no unit at all, with a sample in getting-started.
11. (2026-11-25) `setup` can be stopped anywhere and run again, and it finds its own place: each
    run checks every step from the top with `doctor`'s checks and starts at the first that fails.
    What was entered sits in the files `setup` wrote (the runtime config, the secrets file, the
    `people` folders), so nothing is asked twice, and no record of progress can go stale: a token
    revoked overnight shows as that step failing again. Steps often wait on other people (an
    organization owner approving the tokens, a sudo line, a colleague's token). The alternatives
    were a progress file (it can say done for what broke since) and one sitting, started over when
    stopped.
12. (2026-11-25) The runtime's account is named in the runtime config, `runtime_user`. `setup`'s
    first step asks for the name, suggests `agentsatwork`, and writes it; from then on `setup`,
    `doctor`, and `start` refuse to run as any other user and print the lines to make the named
    account or switch to it, so a run under a personal account is refused even later by mistake.
    A company's naming rule (`svc-agents`) fits. The alternatives were a fixed name, `agentsatwork`,
    and guessing from the account's home folder (SSH keys, a `gh` login, other projects).
13. (2026-11-25) Logins are checked once a day, as the earlier pipeline's
    daily account health job does: `people add` writes the date each token was installed, and the
    runtime checks every person's logins daily, by the token's age and by a one-turn live session
    per tool. It tells the team through the notification webhook, naming the email and the command
    to run, when a Claude token is past 335 days (about a month before its year is up, the number
    from the earlier pipeline) and when a live check fails, telling "no login" from "expired or
    revoked". `doctor` shows the same lines. The cost is one small session per person and tool a
    day. The alternatives were the age alone (a token revoked early is found inside a job) and
    nothing until the pre-job check parks a job.
14. (2026-11-25) Spend per person shows on a "People" page of the dashboard: one row per email
    with jobs, sessions, tokens, and the estimated cost, for today, the last 7 days, and the last
    30 days; each job's page names whose account ran it. It reads the session rows that already
    hold `cost_usd`, `tokens`, and `turns`; the one new fact is the job's email, fixed on the job
    when it is claimed, as the earlier pipeline pins its account, so a later change to `people` never
    moves a running job. On a subscription the cost is the tool's estimate, not a bill; tokens are
    the measure. The alternatives were a terminal command, `agentsatwork people spend`, and a
    weekly summary through the notification webhook.
15. (2026-11-25) A program missing on the server is named with a link to its own install page,
    and `setup` stops there: "`codex` is not installed; the reviewer role uses it. Install it:
    <link>". The step passes once the program is on the `PATH`. getting-started does the same for
    Node 24 and git, which `setup` needs before it can run. The links point at each project's own
    instructions, which stay right as they change, on any Linux. The alternatives were the exact
    install line for the server's distribution, read from `/etc/os-release` (a table of commands
    for a dozen programs across distributions, kept current by us), and a bootstrap script run
    with sudo (against decision 2). Changed by Kristian on 2026-11-28, after the first trial: what
    must be on the server before `setup` can run (Node 24, git, the account) is given in
    getting-started as exact commands for Ubuntu and Debian, with Node 24 from NodeSource, since
    the distribution's own Node is too old, and links for other distributions. `setup`'s own
    messages keep the links.
16. (2026-11-25) `setup` guides the two GitHub accounts and fills in what it can. For each of the
    coder and the reviewer it says what the account is for and that it must be an account of its
    own with its own email, asks for its login, and prints a link that opens GitHub's new
    fine-grained token page with the name, the expiry, the playground's organization, and the
    permissions of section 13 filled in (GitHub's template URLs, since 2025-08-26). The person signs
    in as that account, checks the page, creates the token, and pastes it, hidden as it is typed.
    `setup` checks it with `doctor`'s checks (the right account, push access, not waiting for the
    organization's approval); a token still waiting names the organization's pending requests
    page, and the person runs `setup` again later (decision 11). The alternatives were asking for
    the two tokens only, with getting-started explaining how to make them (the person works out the
    permissions, the error behind the first real approval's HTTP 403), and one account for both
    (GitHub refuses an approval by the pull request's author; section 6).
17. (2026-11-25) `setup` gives the dashboard through the SSH tunnel only (decision 1).
    getting-started shows how to open it to the team behind the company's own HTTPS reverse proxy
    (nginx, Caddy): the dashboard keeps listening on `127.0.0.1`, the proxy forwards to it and holds
    the certificate, and `DASHBOARD_TOKEN` guards it. The token never crosses a network in plain
    HTTP. The alternatives were `setup` offering to listen on the network with a token it makes
    (the token readable on the wire, and the dashboard can resume and cancel jobs) and HTTPS built
    into the runtime (certificates, renewal, and domains, which a company's proxy does better).
18. (2026-11-25) `setup` creates no issues. It ends once everything is checked and the runtime
    runs; afterwards the person goes to GitHub as themselves and creates the first issue in the
    playground, assigned to the coder, in the shape getting-started shows, and that issue's job is
    the first dry run. The issue's author is the person, so decision 5 runs it on their own
    account. `setup` runs as `runtime_user`, which has no personal GitHub login and never gets one
    (decision 2), so it could only file as the coder, and a coder-filed issue that names its author
    would let anything that can post as the coder spend anyone's subscription. The alternatives
    were `setup` printing the issue's text and waiting for its job, a second install on the
    person's laptop to run `submit`, and `setup` filing as the coder with the author in a marker.
19. (2026-11-28, from Kristian's first trial on a fresh server) `setup` asks once which agent tool
    the team uses, claude-code, codex, or opencode, before it checks the programs. It writes that
    tool into every role of the copied teampack, and asks each role's model. For Claude Code it
    suggests the example teampack's own models; for Codex and OpenCode it suggests none and links the
    tool's own list of models, since which models work depends on the team's plan or provider and
    changes often, and a wrong id would only show at the first person's one-turn session, far from
    where it was typed (decided the same day; the alternatives were a suggested Codex model too,
    and one model for all three roles). The program step then checks Node, git, gh, and that tool
    together and lists everything missing in one stop, instead of stopping a second time at the
    agent tools. It reads the teampack as it stands on every run, so a teampack changed later to another
    tool is still checked. A teampack with roles on different tools remains a hand edit of
    `teampack.yaml`. The trial showed the gap: the example teampack hard-codes claude-code for all three
    roles and `setup` never said so, so a team on Codex would be told to install Claude. The
    alternatives were keeping the example teampack as it is with a line at the teampack step naming the
    edit, and asking the tool and the model for each role. Built on 2026-11-28 (assumption 111).
20. (2026-11-28, from the same trial) `setup`'s terminal output is tidied with no new dependency:
    a heading for each step that asks or explains something ("Step 3 of 12 · The teampack"),
    explanations wrapped at the terminal's width on whole words and dimmed, a green check and a
    name column for each step that holds, a choice among a few as a numbered list answered by
    number or name, and a red cross before the reason setup stopped. Colour follows Node's own
    test of the terminal, so it is off when the output is not a terminal or `NO_COLOR` is set. The
    trial showed the agent tool question as one long unwrapped line among plain `ok` lines, hard to
    read on a narrow SSH window. The alternatives were a prompt library such as `@clack/prompts`,
    and a setup page in the browser. Built on 2026-11-28 (assumption 112).
21. (2026-11-28, from the same trial; changes decision 15 for the agent tools) When the agent tool
    the teampack's roles use is missing, `setup` offers to install it there and then: "Install
    claude-code now, with its own installer, as agentsatwork? (y/n) [y]". On yes it runs the
    tool's own install line as the runtime's account, with no sudo, shows its output, checks
    again, and goes on. Node, git, and gh stay as decision 15 has them, since they need sudo and
    getting-started installs them before setup runs. The trial showed the gap: having just chosen
    Claude Code, the person was stopped with a link and nothing happened. The alternatives were
    installing without asking, which runs a script from the internet with no yes, printing the
    exact install line to copy, and keeping the link. Built on 2026-11-28 (assumption 113).
22. (2026-11-28) One runtime has one teampack, and a company with several teams runs one
    AgentsAtWork per team, each with its own teampack, config, people list, secrets, budget, and
    dashboard: they go in pairs. A Java team and a Node team each run their own. Teams stay
    apart: one team's broken teampack, spent budget, or busy week never slows another, each team
    changes its own runtime without asking the others, and the teampack learning job (section 14,
    item 11) learns one teampack from one team's pull requests. The cost is no single dashboard
    and cost view for the company, and a setup per team. The alternative was one runtime with
    several teampacks, each repository naming its teampack: one dashboard and one people list, but
    budgets, caps, the learning job, doctor, and setup per teampack, and one queue and
    `max_concurrent_jobs` shared by every team. If companies later want one overview, a
    read-only company dashboard across runtimes is the smaller step. Two follow-ups, not built:
    (a) two runtimes on one server collide today, since the service is always named
    `agentsatwork` and the dashboard defaults to port 5199, so setup is to ask for the service's
    name (and a free port) instead; (b) the coder and reviewer accounts may be shared by several
    runtimes when each token covers every team's repositories and each runtime watches only its
    own, which keeps the number of machine accounts at two (GitHub's terms allow one person one
    free machine account); that sharing is not yet checked against the runtime's code. Settled
    by Kristian the same day: the way to use AgentsAtWork is one runtime with one teampack, and
    neither scaling one team over several runtimes on one Postgres (built as assumption 91 but
    never run for real) nor a Docker image of the runtime is pursued for now. A Docker image was
    weighed and left for later: every stack's toolchain in the image or the Docker socket handed
    to the runtime, people's logins and state on volumes, and a setup path without systemd.
    A standing rule from Kristian the same day: nothing is designed or built that makes several
    runtimes on one database harder later. Shared state goes in the database, never in a file
    on one machine or in one process's memory; work that must happen once (a weekly run, a
    cleanup) is held by one runtime at a time, as jobs are by their leases; and anything tied to
    one machine (a worktree, the inbox folder) is named as such.
23. (2026-11-28) The folder of agents, standards, prompts, and samples is called a teampack,
    one word, everywhere: in prose, the config key `teampack:`, the file `teampack.yaml`, the
    folder `teampacks/example/`, the folder setup writes (`teampack/` beside the config), and the
    code (`Teampack`, `loadTeampack`). It was called a pack, or a company pack. Since decision 22
    makes it one per team, "company pack" was wrong (a company can have several), and "pack"
    alone said nothing about whose it is. Decided by Kristian. The alternatives were keeping
    "pack", "team pack" as two words with the code left as `pack`, and playbook, handbook, kit,
    or profile; "project pack" was turned down because one teampack covers every repository in
    `repos`, while a project reads as one repository, which `.agentsatwork.yml` already is. The
    old key `pack:` is not read, with no fallback: a config that still has it fails to load,
    naming `pack` as an unknown setting and `teampack` as missing. Renamed on 2026-11-28 while
    the only install was Kristian's trial server.
24. (2026-11-28, from the trial) The agents' commits carry a name and email from the runtime
    account's own git config, which `setup` writes in step 6 once the coder's token holds, and
    `doctor` checks on every run with `git -c user.useConfigOnly=true var GIT_COMMITTER_IDENT`
    in the environment a session gets. Setup offers the coder account and its GitHub private
    address, `<id>+<login>@users.noreply.github.com`, taken with Enter, so GitHub links the commits
    to the account that pushes them and no real address goes into a repository's history. The
    trial showed the gap: the server's account had no git identity, every commit in issue 37's
    sessions failed with "Author identity unknown", and after review and approval the job
    parked at the push with its work staged and uncommitted. Decided by Kristian. The
    alternative was a setting in `agentsatwork.yaml` the runtime passes to every git command and
    session, turned down because the account's git config would still answer for any git command
    the runtime does not start, giving the identity two sources.

### doctor

`agentsatwork doctor` checks the setup and reports what is wrong and how to fix it. It prints one line
per check with a pass or fail, and under each failure the exact remedy. It changes nothing. The idea
comes from the earlier tool's preflight script, which exists because a missing feed allowlist or an expired
token used to surface as a silent hang hours into a run.

Checks, each owned by the component that knows the answer:

| Area | Check | Owner |
|---|---|---|
| Harness | CLI on PATH, version supported, authenticated, which budget levels it reports | harness adapter |
| Identities | Both tokens valid, different accounts, scopes sufficient | forge adapter |
| Code host | Repo reachable, ruleset present with required checks, auto-merge enabled, auto-merge label exists, reviewer approval satisfies the ruleset | forge adapter |
| Repo config | `.agentsatwork.yml` parses, stack detected, protected paths valid | runtime |
| Toolchain | Build and test commands resolve, package manager found, private registry reachable and authorized, Docker up when tests need it | stack adapter |
| Storage | Database opens and migrates; SQLite file is on a local disk | runtime |
| Teampack | `teampack.yaml` valid, every role has an agent file, every mapped role and listed skill exists | runtime |
| Tracker | Each repository has issues turned on, and the coder may comment on issues and change their assignees (not checked yet) | tracker adapter |
| Tools | git on the PATH `command_env` passes on, the name and email git puts on the agents' commits (setup decision 24), gh on the runtime's PATH and new enough | runtime |
| Runtime | Runtime root writable, disk space, STOP file absent, dashboard bind address and token consistent | runtime |
| Notifications | Webhook URL set and accepts a test post (only with `--notify`) | runtime |

Each token must be let into each repository beyond what anyone may read (accepted 2026-11-01, after
the first real approval failed with HTTP 403). A fine-grained token that waits for its
organization's approval still reads whatever is public, and `repos/<repo>` shows the account's role,
not the token's, so a public repository passed every check while no write could succeed. `doctor`
reads the repository's collaborators with each token (`repos/<repo>/collaborators?per_page=1`),
which needs push access even on a public repository, and fails when the code host refuses. The read
shares a line with the coder's "may push" and the reviewer's "write access", so the count of checks
stays the same; it runs for both tokens, since a coder that is not an owner of the organization
waits for approval the same way; and the remedy names the organization's pending requests page,
and otherwise says to check that the token covers the repository. Whether the reviewer's token may
post a review is not checked (decided 2026-11-01): GitHub does not show a token's permissions, and
`doctor` posts nothing to find out, so it lists the permissions the token needs under what it does
not check. A token without them is found at the first approval, which parks the job with the
refusal as the reason.

Two ways it runs (decided 2026-09-19). On demand, the full set. Automatically before every job, a fast
subset scoped to that job: its harness, its repo, its stack's toolchain, both identities, storage. A
failed pre-job check parks the job at once with the doctor line as the reason, so a broken environment
costs seconds and no session spend. The onboarding conversation ends by running the full set.

## 14. Milestones

Visibility (decided 2026-09-19): the repository stays private on GitHub until M1 is met, meaning a
spec goes from the inbox to a real merged PR on the sample repo. It becomes public at that point, not
before, so nobody's first impression is a tool that cannot finish a job.

Sample repository (decided 2026-09-19): a small purpose-built TypeScript API in its own repo, with
real tests, a CI workflow, and a branch ruleset, sized so a job is cheap and fast. It is the target for
the example teampack, the end-to-end test, and an adopter's first run. Private alongside the main repo and
public at the same moment. Never a folder inside the main repo, so the pipeline never opens PRs
against itself. As built (2026-10-03): `agentsatwork-sample`, a task list API over HTTP kept in
memory, with no runtime dependencies. Its source runs as TypeScript on Node 24 with no compile step,
`build` type-checks, the tests use Node's own test runner, and its CI check is named `build`. It is
a local git repository beside this one, and on GitHub as `klind/agentsatwork-sample`. It is public
(decided 2026-10-04), ahead of the main repository, which stays private until M1 is met: on a free
GitHub account a private repository can have no branch ruleset, no required checks, and no
auto-merge, and the sample exists to exercise exactly those. It holds nothing private.

M0 Skeleton. Runtime process, config, SQLite, job table, state machine with the full state list and
a test harness that drives transitions by injected events. Dashboard stub. Dry run only.

M1's two goals were met on 2026-10-04, through `agentsatwork start` with nobody driving: a spec
dropped in the inbox ended as a dry-run pull request on the sample repository, and then, with
`dry_run: false`, as a real one (`klind/agentsatwork-sample` pull request 1, CI green). Of M1's
list, nothing is still open: cancel and resume through the runtime, cost booking, the `doctor`
command, session recovery, and several jobs at once were built on 2026-10-04 (assumptions 59 to
63). The main repository is still private
and local.

M2 was started on 2026-10-04 with what needs no reviewer identity: the `pull_requests` table and the
poller's first part, which completes a job whose pull request was merged, cancels one whose pull
request was closed, and follows the auto-merge label (assumption 65).

M1 Brownfield end to end. The `doctor` command and the pre-job check. GitHub forge adapter, Node stack adapter, Claude Code harness adapter,
example teampack with engineer and reviewer. Spec from inbox to a dry-run PR, then to a real PR on a
sample repository. Worktrees, session recovery, cost booking, caps, cancel and resume.

M2 Review and PR handling. Phase map and path routes, with the test-engineer wired into the tests
pass and coverage top-ups (failing-test repair dropped on 2026-11-06, see section 5). Multi-reviewer loop with the earlier tool's scheduling rule, coverage gate,
CI fix from trimmed logs, human review routing, question answering, conflict resolution, auto-merge label,
merge queue and auto-merge. GitHub Issues intake and status sync. Asking GitHub Copilot for a
review was planned here (decided 2026-10-04) and dropped on 2026-11-07: more reviewers are review
agents in the teampack (section 5).

M3 Greenfield. Scaffold and slice manifest for the Node stack in the example teampack, scoped generation
passes. One PR per job: no splitter and no foundation gate.

M4 Breadth. dotnet and JVM stack adapters, Codex and OpenCode harness adapters including their
`interactive` mode so every conversation runs on them, Postgres dialect and lease-based multi-runner,
the onboard conversation, generated shims, teampack authoring guide, adapter conformance suites in CI.

M5 Later. The opt-in telemetry collector, Linear and Jira trackers, GitLab forge, Python stack, self-improvement and fix-triage loops.

### Taken from the earlier pipeline (compared 2026-11-21)

The earlier pipeline gained 312 commits between 2026-09-19 and 2026-11-17. On 2026-11-21 Kristian took
the comparison below as the backlog and its order: first the code host's flakiness, then parked work
that a person can fix from the code host, then the page per job; the prompt rules at any time. Each
item is decided one at a time before it is built. Read from the commit titles and the README's
sections on parks, the two loops, and post-merge checks; the rest from titles only.

Take, in this order:

1. The code host's flakiness. A rate limit waited out instead of spending the effect's attempts;
   a refusal that a handler now turns straight into a park looked at again; a cancelled CI run not
   taken for a failed one; logs of a run still in progress taken as not ready; auto-merge tried again
   when the base branch moved; conditional reads with ETags and a count of calls to the code host.
   What exists already: every effect is tried five times with a backoff of 2 seconds doubling up to
   5 minutes before it parks the job, and the poller skips a pull request it cannot read until the
   next round. Decided in six questions on 2026-11-21 (sections 5 and 6) and built the same day
   (assumption 93).
2. Parked work published: a job that parks before its pull request pushes its branch, with any
   uncommitted work as one checkpoint commit and no force, so a person can fix it on the code host;
   before the next session the person's commits are brought in, never by a rebase or a reset.
   Decided 2026-11-21: the work is published automatically at every park of a job without a pull
   request, outside dry run, and only then; there is no button to publish again (the earlier pipeline
   has one, Kristian chose not to). A push that fails is tried again at the job's next park.
   Built the same day with item 3 (assumption 94).
3. Answers after a park: the comments people write on the pull request after a park go into the
   next session, and a resume with nothing new since the park is not spent.
   Decided 2026-11-21: before the first session after a resume, the runtime reads what people
   wrote since the park on the pull request and on the issue the job came from, leaving out the
   coder's and the reviewer's accounts and bots, and gives it to that session. Resume is guarded
   on the two parks that only a person's answer can lift: the engineer declining a finding a second
   time (section 5), and the engineer saying a person's change request needs a person. With no new
   comment by a person on the pull request or the issue, no new commit on the job's branch, and no
   edit to the pull request's or the issue's text since that park, Resume refuses and tells the
   person what to answer and where; there is no way past it but to write. Every other park resumes
   as before. The earlier pipeline guards the park its engineer raises itself and offers "Resume
   anyway"; Kristian chose no such button. Both parks become an event of their own instead of a
   `Fault`, so the dashboard and the guard can tell them from a crash. Built the same day
   (assumption 94).
4. Park triage: a short read-only session turns the park reason into steps a person can follow.
   Decided 2026-11-21: the triage runs by itself at every park, except the park after an agent
   tool's usage limit with a known end, which the runtime resumes by itself a minute after the end
   and which nobody needs to act on. The person is told of the park once, after the triage has
   written its explanation, so the one message carries it and arrives a few minutes later than
   today; there is no second message. The earlier pipeline does the same, cap parks included. The
   explanation is shown everywhere the park is told (decided 2026-11-21): the notification, the
   comment on the issue the job came from, and the park on the job's page. On the issue the whole
   team, or on an open repository anyone, reads it; it is written from the spec and the reason the
   issue already shows. The teampack names the agent that writes it (decided 2026-11-21), as it does
   for every other kind of work: a `triage` line in `phases` and a task prompt
   `prompts/phases/triage.md`; a teampack that gives it to a role allowed to change files refuses to
   load. The runtime keeps the list of what a person can do with a parked job and what the
   pipeline does after each action (decided 2026-11-21), beside the code that does it, with a test
   that they agree; the triage prompt must use it, and the agent recommends only actions from it.
   A company may add its own advice in its prompt. The earlier pipeline keeps such a list too. The
   triage may search and fetch the web (decided 2026-11-21), to confirm a cause outside the job,
   such as an outage of the code host or a broken release of a package, as the earlier pipeline's
   does; it is the one exception to the deny list of section 12, and no other session gets it.
   Kristian chose this over a step telling the person to check for themselves. When the triage
   fails (decided 2026-11-21): an answer that cannot be read is asked for once more in the same
   session; when that fails too, or the session failed in any other way (a usage limit, a tool
   not logged in or down, its time limit), the person is told of the park as before, with the raw
   reason and a line "No explanation could be written: <why>", which the job's page shows too. The
   message is never held back to wait for a later try. The triage always runs, whatever is left
   of the job's budget (decided 2026-11-21), since a budget used up is a common reason to park;
   only the teampack's turn and time limits of its role hold it. Its cost is booked to the job like
   any session's and shows in the job's total; it does not touch the fresh budget a resume gives,
   which counts from the resume. The triage names no kind of cause (decided 2026-11-21): only the
   explanation and the steps. The earlier pipeline puts every park into one of five kinds (the spec,
   the repository's setup, outside the job, the agent's limits, a bug in the pipeline) and drafts a
   bug report for the last. Kristian chose no kinds; that the bug report draft goes with them is
   an assumption (section 15). The explanation has a fixed shape (decided 2026-11-21), the one
   the earlier pipeline arrived at: a headline of one line; one to three sentences on what happened;
   numbered steps, each naming where (a real link) and what to click or write, with text ready to
   paste and commands ready to copy; when there are several ways out, one marked recommended; and
   a last step saying what Resume does next and roughly what it costs, from the job's earlier
   sessions. The runtime checks the shape and lays it out the same way in the notification, on the
   issue, and on the job's page. Built the same day (assumption 96).
5. The page per job on the dashboard: the diff with the review's notes, what the review covered of
   the spec, the timeline, the transcript, and the context each turn used. Decided 2026-11-21:
   what the review covered of the spec is built here, not left for item 7. No reviewer reports
   today which parts of the spec it checked (its verdict lists findings only), so the reviews are
   changed first to report it each round and the runtime keeps it, and then the page shows it.
   Item 7 keeps the follow-up issues. The list the reviewer checks (decided 2026-11-21): the
   numbered Requirements of the engineer's `.agent/plan.md`, ticked off item by item so the numbers
   stay the same from round to round, plus whatever the reviewer finds in the spec itself that the
   plan's list left out, so a requirement the engineer overlooked still shows. The earlier pipeline's
   reviewer makes a fresh list from the spec every round instead. A greenfield job runs no plan
   step, so its foundation pass writes the same numbered Requirements to `.agent/plan.md` (decided
   2026-11-21), and both flows follow one rule. The list is checked as soon as the plan step or the
   foundation pass ends (decided 2026-11-21): with no numbered list under Requirements, the same
   session is told what is wrong and resumed once, and the job parks when the list is still not
   there. The reviewer never makes up the list itself in its place. A requirement the reviewer marks
   missing (decided 2026-11-21) must come with a finding of the reviewer's chosen severity, which
   goes through the review loop and `fix_severity` like any other; a verdict that marks an item
   missing without one is refused. The earlier pipeline makes every missing requirement of a spec it
   wrote a blocking finding by itself. The diff and the notes (decided 2026-11-21): a choice of
   "Round 1", "Round 2", and so on, and "Now". A round shows the code as that round saw it (the
   ledger keeps each round's commit), with that round's findings on their lines and the engineer's
   answer to each; "Now" shows the current code, live, with no notes. The page opens on the newest
   round. A finding's line is right only for the commit its round saw, which is why the notes are
   not laid over the current code. The transcript (decided 2026-11-21): one line per step ("Read
   health.ts", "Ran npm test (failed)"), the agent's messages in full, and a click on a step opens
   its whole input and output, so nothing is left out, only folded. The context (decided
   2026-11-21): a small chart per session, one bar per model call showing the context it read,
   the model's limit as a line, and the peak beside it. Claude Code records both per call (seen in
   real transcripts); Codex reports tokens once per run, which is not the context, so a Codex
   session says it does not report it; OpenCode's per-call figures are read from its code, not
   seen. The timeline (decided 2026-11-21): the state changes as the main line, the work each one
   did (sessions, builds, review rounds, pushes) folded under it, a click opening a row's details;
   a session row opens its transcript and a review row that round's diff; parks and failures are
   always shown open with their reason. Nothing new keeps an ended job's round commits (decided
   2026-11-21): a merged job's local branch is deleted, so git prunes its round commits after
   about two weeks, and the page then says the code that round saw is no longer kept. Kristian's
   reasoning: at 25 developers with 10 jobs a day each, nobody goes back weeks later to see what a
   review looked at. The alternatives were a private ref per round in the clone, or a saved diff
   file per round. Credentials in transcripts (decided 2026-11-21): every harness adapter hides
   what looks like a credential before it writes a transcript line, as the OpenCode adapter has
   done since 2026-11-18, so the files and the page are clean alike. Only text shaped like a
   credential is caught (`Bearer` and `token` values, `sk-`, `ghp_` and similar prefixes, `key=`
   and `token=` in addresses); a secret of no known shape still gets through. Built the same day
   (assumption 95).
6. Post-merge checks: flaky tests and test suites growing slower filed as issues for the pipeline to
   take, and the base branch's CI followed after the merge.
   Decided 2026-11-21: all three parts are built, as the earlier pipeline has them. Its checks only
   read the code host after a merge and run no build, test, or agent: a test that failed and then
   passed on a re-run of the same code is filed as a flaky test, its name read from the failed
   log; the CI step that runs the tests, timed on the base branch after the merge, is filed as
   slower when it is over a limit drawn from its earlier runs; and the base branch's CI run that
   contains the merge is followed for a while and shown on the dashboard. The earlier pipeline reads
   only .NET test logs, so here each stack adapter reads its own. A filed issue is assigned to the
   coder account (decided 2026-11-21), so it becomes a job by itself with no person involved, as
   the earlier pipeline's does; a job that a check started is never checked itself, so a fix cannot
   file an issue about itself. Its YAML block says `auto_merge: true` and
   `approval: not_required` (decided 2026-11-21), so the job merges by itself once green and
   approved, as the earlier pipeline's does; protected paths, human-merge paths, and a repository's
   own `approval: required` hold as for any job. When the base branch's CI run that contains the
   merge ends red (decided 2026-11-21), the dashboard shows it with the failed log's link and one
   message goes out through the runtime's notification; nothing else is done, no issue, no job,
   no revert, since that run may hold other people's merges too and a person decides.
   The earlier pipeline only shows it on the dashboard. The flaky test's name is read from the failed
   CI job's log by a reader in each stack adapter (decided 2026-11-21), for the common runners'
   console output: Node with Vitest, Jest, Mocha, and `node --test`; .NET with `dotnet test`; JVM
   with Maven and Gradle. A failure whose log names no test, or more tests than a limit, is taken
   for the runner machine's and files nothing, as in the earlier pipeline. The alternatives were a
   JUnit XML report each repository uploads and names, and an agent session reading the log. The
   slow-suite check times the CI step the repository names in its `.agentsatwork.yml` (decided
   2026-11-21); without that key the check is off for the repository and `doctor` says so, so no
   existing file stops loading. The earlier pipeline times a step named "Test" set once for all its
   repositories, which share one workflow layout. The limits are written in the same block, every
   key required once the block is there (decided 2026-11-21): the ceiling, the trend over the
   median of the earlier runs, the least rise that counts, and how many steps may cross only their
   trend in one merge before none is filed. The earlier pipeline has the same four with one value for
   all repositories (8 minutes, 25%, 45 seconds, 3); a ceiling depends on the repository. With
   the inbox dropped (section 2, decided 2026-11-21), every job comes from a tracker, so a filed
   issue always has an intake to become a job. The filed issue's text is fixed in the runtime
   (decided 2026-11-21), as the earlier pipeline's is, with no agent: the facts (the test or the CI
   step, the runs with their links, the output or the timings) and the general rules (a flaky test
   is not deleted and not given retries, and is shown stable; a suite is made faster without
   dropping tests). A company's own way of fixing such things reaches the job through the teampack's
   standards, as for every job. The alternatives were a template per kind in the teampack, and an
   agent session writing the issue. A check that cannot run (decided 2026-11-21) is shown on the
   merged job's page as failed, with why; there is no button to run it again, as there is none to
   publish again (item 2), since checks run at every merge and a flaky test is caught on a later
   one. The earlier pipeline has a button that runs the failed checks again. Built the same day
   (assumption 98).
7. A finding below `fix_severity` filed as a follow-up issue instead of only a line in the pull
   request. (Each review round kept with the spec items it covered moved to item 5, decided
   2026-11-21.)
   Decided 2026-11-21: a person decides, one finding at a time, on the job's page. Each finding
   left open has a button that files it as one issue; a finding nobody files stays a line in the
   pull request, as now. Nothing is filed by the runtime on its own, as in the earlier pipeline, whose
   job page has a follow-up button per review note. The alternatives were every leftover finding
   filed at the merge, one issue each, and all of a job's leftover findings in one issue. The
   filed issue is assigned to the coder account (decided 2026-11-21), so the click starts a job,
   and the button says so ("File and start as job"); its YAML block says `auto_merge: true` and
   `approval: not_required`, as the issues the checks after a merge file (item 6) do.
   The earlier pipeline files its follow-up story unassigned, to be built once someone assigns it;
   an unassigned issue is what the item is meant to keep from being forgotten. The button is
   there only once the job has merged (decided 2026-11-21): only then is the code the finding
   names on the base branch the follow-up starts from, and the list of findings final. A running
   or parked job's open findings have no button, and a cancelled job's never get one, since its
   change never landed. The button is on every finding whose code was not changed (decided
   2026-11-21): those left open below `fix_severity`, and those the engineer declined for a
   reason the reviewer accepted, whose issue quotes that reason. A declined finding is often
   "right, but outside this change", and may be more severe than any finding left open. Fixed
   findings have no button. The alternatives were findings left open only, and every finding as
   in the earlier pipeline. The issue's text is the runtime's, as for item 6, with the finding's facts
   (severity, title, file and line, the reviewer's text, the engineer's reason when declined, and
   links to the merged pull request and the job's page), and the button has an optional note box
   beside it (decided 2026-11-21): what the person writes goes into the issue under "From the
   person who filed this", after the finding, so a sentence can narrow or redirect the job. The
   alternatives were one click with no note, and editing the whole text before filing, which
   could break the YAML block or drop the facts. The job list shows, for each merged job, how many
   of its unfixed findings nobody has decided on yet, and each such finding has a Dismiss button
   beside the filing one (decided 2026-11-21): filing or dismissing decides the finding and lowers
   the count, and a dismissed finding can be brought back. As in the earlier pipeline, whose overview
   shows the notes not yet decided and has a Dismiss per note. Without the count nobody has a
   reason to open a merged job's page, and the findings are forgotten as before. The alternatives
   were the job's page alone, and also a line in the merged notification. Built the same day
   (assumption 99).
8. Sub-issues of an assigned issue taken in order, respecting "blocked by"; an issue's attachments
   handed to the session.
   Decided 2026-11-22: all three parts are built, as the earlier pipeline has them. An assigned issue
   with sub-issues is a parent: it is never built itself, each open sub-issue is taken as a job of
   its own, and the parent is closed once every sub-issue is. An issue marked as blocked by others
   is taken only once each of those is closed. The files and images dragged into an issue's text
   are downloaded, within limits, to where the session can read them; today the session gets only
   their links, which it cannot open. Sub-issues without "blocked by" would start them in the
   wrong order, and a mockup the agent cannot see leaves a front-end job guessing. A sub-issue's
   YAML block (decided 2026-11-22) is its own when it has one, used whole, and otherwise the
   parent's; with neither, the sub-issue is refused with a comment as any issue is. So the block is
   written once in the common case, and a child that differs, such as one that must not merge by
   itself, says so in its own text. The alternatives were a block in every sub-issue, and the
   parent's block always. Every open sub-issue of an assigned parent is taken, whoever it is
   assigned to (decided 2026-11-22), as the earlier pipeline does, and taking it adds the coder
   account as an assignee. That is how the pipeline is used: a parent handed to the coder is the
   pipeline's to build, and work a person wants to do themselves goes in an issue of its own, not
   under that parent. The alternatives were leaving a sub-issue assigned to a person to that
   person, and taking only sub-issues assigned to the coder one by one. Sub-issues run side by
   side (decided 2026-11-22), and only "blocked by" holds one back, as in the earlier pipeline; the
   parent's list order decides only which is taken first when `max_concurrent_jobs` is full. Two
   children that touch the same files meet at merge as any two jobs do. The alternative was one
   at a time in list order, which makes an order people rarely set on purpose a hard rule. A
   sub-issue's spec (decided 2026-11-22) is its own text first, marked as what to build, then the
   parent's text under a heading saying it is background, then the list of the sibling
   sub-issues, each with its title and whether it is open, being built, or closed; the parent's
   files and images come along as attachments. The parent gives the reason for the work, which the
   reviewer checks against too, and the siblings tell the job what others build, so two jobs do not
   build the same thing. The alternatives were the sub-issue's own text only, and its text with
   the parent's but no siblings. An attachment too large or of a kind not taken refuses the issue
   at intake (decided 2026-11-22), as a bad YAML block does: a comment names the file and why, the
   coder is taken off, and assigning it again after the file is fixed is the retry. A download
   that fails for a passing reason is tried again at the next intake round. Nothing is spent until
   every attachment is in, since a person attached the file because it matters. The earlier pipeline
   goes on without the file and comments once. The alternatives were going on without it, telling
   the session and the issue, and parking the job before its first session. The kinds of file
   taken and their limits are a required `attachments` block of the runtime config (decided
   2026-11-22), so a team that needs more changes one line and restarts; every existing config
   must add it. The earlier pipeline fixes them in code. The alternatives were limits fixed in the
   runtime, and fixed limits with an optional block to replace them, which would have been the
   runtime config's first optional block. Built the same day (assumption 100).
9. The pull request's title and body brought up to date after each round, never over a person's
   edit.
   Decided 2026-11-22: the runtime's part of the description sits between two hidden markers,
   `<!-- agentsatwork -->` and `<!-- /agentsatwork -->`, and only that part is rewritten; what
   people write outside the markers is theirs and is never touched. When a person edits inside the
   markers, or removes them, the runtime stops updating the description. The title is the
   runtime's until a person changes it, and then is left alone. A note added to the description is
   the most common edit, and freezing the description at the first one would leave its review
   section stale, which is what this item is for. The alternatives were stopping at any edit, and
   the earlier pipeline's way of starting each rewrite from the live text and replacing the sections it
   recognises, which can replace words a person wrote inside one. The rewritten description
   (decided 2026-11-22) keeps the Review section current, counting every round and listing the
   findings as they now stand, and gains a section "After the pull request opened" with one line
   per round of work since, in order, each linking to its commit: a CI check that failed and was
   fixed, a person's review answered (how many changes made, how many replied to), a merge conflict
   with the base branch resolved (in which files). A reviewer coming back wants to know what
   changed since they last looked, and all of it comes from the job's own record, so the
   description stays built by code. The alternatives were the Review section alone, and each line
   with a sentence from the engineer's last message, which would bring an agent's words into a text
   built by code. The description is rewritten after each push and after each review round once
   the pull request is open (decided 2026-11-22), and only when the text has changed, so a person
   looking mid-round sees where the job is. The alternatives were once just before each approval,
   which leaves the description a step behind until then, and after each push only, which can
   leave the last review round out before a merge. When the runtime stops updating the description
   (decided 2026-11-22), it comments once on the pull request: its part was edited, its last
   version follows, and putting that text back between the markers has it kept current again. The
   runtime takes up the updates by itself once its part matches what it last wrote; the job's page
   and the ledger say so too. The person who edited sees why the description froze where they
   edited it, and the way back never overwrites anything unasked. The alternatives were the job's
   page and the ledger only, and a comment with no way back. Built the same day (assumption 101).
10. The example teampack's prompts: a bug fix shows its test red before the fix and green after; the
    reviewer rejects tests that only look like proof; scoped test runs while working, the whole
    suite once at the end.
    Decided 2026-11-22: the engineer and the reviewer judge from the spec's text whether a job fixes
    a bug, and a spec carries no label for the kind of work. A capable model tells a bug fix from a
    feature or a change by reading what is asked. The earlier pipeline's specs carry a free `type` label,
    shown only to its plan session and kept in its reports; its prompts name `type: fix` as one sign
    of a bug fix but are never given the value. The alternatives were a label with a `fix` value
    passed to the prompts, which makes a person label every issue for one rule, and some other
    marker of a bug fix. A block that writes `type` is refused like any other key the spec does not
    have (decided 2026-11-22), with the same message. The first migration creates the jobs table
    with no column for it (decided 2026-11-22), and no later migration or check speaks of one: a
    database made before this decision is deleted and made again. Nothing has shipped, so no
    database outside the author's own needs keeping. The alternatives were a migration that drops
    the column where it exists, with or without taking it out of the first migration. The pull
    request's description gains two sections the engineer writes (decided 2026-11-22), a Summary
    of what was done and why, and a Test plan of how it is known to work, kept in a file under
    `.agent/` that the engineer brings up to date in later fix sessions. They sit inside the
    runtime's part, headed as the engineer's account, and each rewrite of item 9 takes the file's
    latest text. Everything else in the description stays built from the runtime's records. For a
    bug fix the Test plan holds the red run and the green run, and the reviewer checks the Test plan
    against the diff and the commits. A person reviewing an agent's pull request wants to know what
    was done and how it was checked, which a description built only from records cannot say; this
    takes back the 2026-10-04 choice that the description never speaks for the engineer.
    The earlier pipeline's coder writes the whole description from the repository's own template. The
    alternatives were keeping the description built from records only, with the proof in the
    commits, and the agent writing the whole description, which undoes most of item 9 and loses
    the facts the runtime vouches for. After the implement session, and after every later session
    that changes code, the runtime checks the engineer's file (decided 2026-11-22): it is there, it
    has both headings, and neither section is empty. When it is not, the same session is resumed
    once with a message naming what is missing, and when it is still not, the job parks with that
    reason, as the plan's Requirements are checked. The pull request never opens or updates with a
    gap in it, and a forgotten file costs one short turn. The alternatives were going on with a line
    in the description saying what the engineer left out, and parking at once with no retry. Red
    before green applies in the sessions that fix the reviewer's findings, a failed CI check, and a
    person's requested changes too (decided 2026-11-22), whenever the fix corrects wrong
    behaviour, as the engineer judges; each such fix adds its red run and its green run to the Test
    plan, and the reviewer checks them the same way. A defect the reviewer finds is as real as one
    a person reports, and the red run is what shows the new test would catch it; names, lint, and
    log lines are not behaviour and stay out of it. The earlier pipeline asks it in its CI-fix and
    address-review prompts only. The alternatives were those two sessions only, and the implement
    session only. Against tests the agent writes that prove nothing, the reviewer's existing check
    that tests check what they claim to gains one sentence (decided 2026-11-22): a test the branch
    adds or changes that proves nothing is a High finding, because a passing suite must mean the
    change works. The teampack lists no patterns; a capable model knows a test that cannot fail when it
    sees one, and a team that wants a list puts it in its own standards. The earlier pipeline's reviewer
    names seven patterns from its company's own testing standard. The alternatives were five of
    those patterns in the teampack's testing standard, and the check left as it was. Whether the
    engineer runs the whole test suite before finishing a session is a required key of each
    repository's `.agentsatwork.yml` (decided 2026-11-22). Either way the engineer runs only the
    tests for what it changed while it works; with the key true it
    also runs the whole suite once before it finishes, and again only if it changed code after that.
    The teampack words both choices, and the runtime gives the engineer's prompts the one the repository
    chose. The build gate runs the whole suite after every session in both cases, as the check that
    does not take the agent's word. A whole run in the session costs the suite's time and few
    tokens; a breakage it would have caught costs a repair session, which starts without the
    change's context, and another gate run. Which is cheaper depends on how fast the suite is,
    which belongs to the repository; the ledger's gate failures after each session are the evidence
    for changing it. The reviewer runs only the tests that back a finding, since the gate passed
    before review. The earlier pipeline asks for scoped runs and one whole run at the end of every
    session. The alternatives were one choice for the whole teampack, and a sentence in the teampack's
    prompts with no setting.
11. The teampack learns from its jobs (taken from the "Maybe" list below on 2026-11-28, after
    Kristian read how the earlier pipeline's weekly loop works: it gathers people's review
    comments, refused commands, repeated commands, and context health since its last run, a
    read-only session proposes at most five changes or none, and they are filed as one spec
    against the pipeline's own repository, merged by a person). Here the change is to the
    company's teampack, not to the runtime. Decided 2026-11-28: the teampack lives in a GitHub
    repository of its own, and the loop opens a pull request there, reviewed and merged by a
    person like any job's; the runtime takes the merged teampack. The alternatives were proposals on
    the dashboard that a person accepts into the teampack folder, and leaving it for later. Decided
    the same day: the runtime opens that pull request itself, in plain code with no agent: a
    branch in the teampack repository, the proposed files written as proposed, and a pull request as
    the coder with the evidence in its description; the only paid session is the read-only one
    that proposes. The alternatives were filing the proposals as a job for the engineer, as the
    earlier pipeline does (sessions, and a full repository setup for the teampack), and letting the
    proposing session write the files (no longer read-only). Decided the same day: the teampack
    folder on the server is a clone of the teampack repository, and before each new job the runtime
    brings it up to date with the repository's default branch and loads it; a job keeps the teampack
    it started with to its end; a teampack that does not load is not taken, the last good one stays,
    and the dashboard and doctor say so. Today the teampack is read once, when the runtime starts.
    The alternatives were a person pulling and restarting the service, and a timer that looks
    for new commits. Decided the same day: it learns from people's review comments only, on the
    pipeline's pull requests, in any review state, leaving out the coder's and the reviewer's
    accounts and bots; every rule it proposes rests on something a person wrote. The teampack's
    rules are what it changes, since the agents' tool permissions are the runtime's code, not
    the teampack's. The alternatives were adding the reviewer agent's findings that recur across
    jobs (a later second source), and all of the earlier pipeline's streams (refused and
    repeated commands, context health), which mostly lead to runtime changes. Named "the teampack
    learning job". Decided the same day: it runs once a week at a time set in the runtime config,
    and from a "Run now" button on the dashboard; a week with no new comments by people runs no
    session and costs nothing. The alternatives were the button alone, and a run once enough new
    comments have gathered. Decided the same day: it changes only the teampack's `standards/`, by new
    files or additions to existing ones; the agent definitions, the phase prompts, and
    `teampack.yaml` are never touched. The alternatives were the agent and phase prompts too, and
    anything in the teampack including models, caps, and budget. Decided the same day: each proposed
    rule must rest on at least two different pull requests, which the runtime checks in code
    and drops a rule that does not; a run proposes at most five rules, each citing its pull
    requests. The alternatives were two pull requests from two different people (which a team
    with one reviewer never meets), and the session's judgment alone, as the earlier pipeline
    has it. Decided the same day: the teampack repository is optional and added later; with no
    `teampack_repo` in the runtime config the teampack stays a plain folder and the teampack learning job is
    off. A team that wants it makes a repository, pushes its teampack there, names it as `teampack_repo`,
    and gives the coder's token access to it; doctor checks that, getting-started says how, and
    setup does not change (it writes nothing to GitHub). The alternatives were setup asking for
    the repository at its teampack step, and the repository being required. Decided the same day: its
    one session runs on the agent login of a person named for it in the runtime config, who must
    be on the people list, and the cost shows under their name; with no person named the job is
    off and doctor says so. The "Run now" button uses the same person. The alternatives were the
    person who wrote the most comments that week, and the first person on the people list.
    Decided the same day: the session runs on a role of its own in `teampack.yaml`, `learner`, with
    its own tool and model, so a team can give it a cheaper or a stronger model; the example teampack
    and docs/teampack-authoring.md gain it. The alternatives were the reviewer role's tool and model,
    and a model fixed in the runtime. Decided the same day: the `learner` role is required only
    when `teampack_repo` is set; without one it may be left out, and with one a teampack without it
    refuses to load at start and doctor names it. The alternatives were the role always required
    like the others, and always optional (a job that silently never runs). Decided the same day:
    when its last pull request is still open at the next run, the run goes ahead and adds its new
    rules to that pull request as another commit on top, never rewriting what is there (a
    person may have edited it); the session is shown the open pull request's rules so it does
    not propose them again. The alternatives were skipping the run while the pull request is
    open, as the earlier pipeline does, and opening a second pull request. Decided the same day:
    once its pull request is merged or closed, the runtime compares what was proposed with what
    reached the teampack's default branch; a rule that did not land is stored as turned down and
    shown to the session in every later run as not wanted, so it is never proposed again, and
    the comments behind every proposed rule are marked as used. Taking a turn-down back is a
    person's deliberate step. The alternatives were marking only the comments as used (a
    refused rule can return from new comments), and remembering nothing. Decided the same day:
    under `dry_run` it pushes and opens nothing, as jobs do; the session runs, its proposed rules
    are shown on the dashboard and written to the log, and nothing is marked as used or turned
    down, so the same comments are read again once `dry_run` is off. The alternatives were
    ignoring `dry_run` (a person still reviews the pull request), and not running in dry run.
    Under the standing rule of setup decision 22 (nothing that makes several runtimes harder):
    the turned-down rules, the comments marked as used, and the time of the last run are kept
    in the database, and each weekly run, or press of "Run now", is held by one runtime at a
    time, so two runtimes on one database never both run it. Decided the same day: a dashboard
    page lists the turned-down rules, each with the pull request it came from and the date, and
    an "Allow again" button removes the turn-down from the database, so the rule may be proposed
    again when new comments back it; a person can always add any rule to the teampack by hand. The
    alternatives were a command on the server, and no way back but writing the rule by hand.
    Decided the same day: each pull request has a branch of its own, named for the day of its
    first run, `agentsatwork/teampack-learning-2026-11-30`, after the jobs' `agentsatwork/` prefix;
    its title is "Teampack rules learned from reviews (from 2026-11-30)" and it carries the label
    `teampack-learning`; a later run adds its commit to that branch, the title stays, and the
    description gains a section per run naming each rule and its pull requests. The open pull
    request's number is kept in the database. The alternatives were one fixed branch reused after
    each merge, and a branch and pull request per rule. Decided the same day: the session is
    given every standards file's name and heading and chooses where each rule goes: at the end
    of the file whose subject it fits, or in a new file named for its subject and starting with
    a heading; the runtime then checks in code that each path is inside `standards/` and ends in
    `.md`, and that an existing file only gains lines at its end with nothing changed or removed,
    and drops a proposal that does not hold. The alternatives were a new file for every rule,
    and every learned rule in one file. Decided the same day: the pull requests that count are
    those the coder account opened in the repositories on the allow list, in any state (open,
    merged, or closed), and the comments read are those written since the last run, whose time
    the database keeps. The alternatives were every pull request in those repositories, people's
    own included, and merged pull requests only. Decided by Kristian the same day, before
    building: (a) a learning run is a row in a table of its own, `learning_runs`, with its own
    lease (`runner_id`, `lease_until`, as jobs have), the person, its state and result, the
    pull request's number, and its session's cost, which the People page adds to that person's
    spend; turned-down rules, used comments, and the last run's time have tables of their own;
    the alternatives were a job row of a new kind, and making `sessions.job_id` optional;
    (b) the settings are always written, like `notify`: setup writes `teampack_repo: none` and
    `teampack_learning: { enabled: false }`, and switching on adds `person` and `weekly`; the
    alternative was leaving them out to mean off, the one exception to every setting being
    written; (c) `weekly` names its time zone, `{ day: monday, time: "06:00", zone:
    Europe/Copenhagen }`, so every runtime on one database agrees; the alternatives were always
    UTC and the server's own zone; (d) a job keeps its teampack by the commit stored on its row:
    each runtime checks that commit out of its teampack clone under
    `state/teampacks/<commit>/` when a job needs it, and removes a checkout once no unfinished
    job uses it; without `teampack_repo` the folder is read once at start, as before; the
    alternatives were a copy in the job's folder (one machine only) and memory only (lost at a
    restart); (e) the first run reads the last 28 days; the alternatives were everything and
    only from the day it is switched on; (f) the learner's instructions are the teampack's
    `prompts/phases/learn.md`, required only with `teampack_repo`, like the `learner` role; the
    alternative was a prompt fixed in the runtime; (g) with `teampack_repo` set, the runtime
    makes and owns the clone in the `teampack:` folder: a missing folder is cloned with the
    coder's token, a folder that is not a clone of `teampack_repo` stops the start with the fix,
    and nobody edits it by hand; the alternative was a person cloning it and the runtime only
    fetching; (h) the last good teampack is kept in the database: the last commit that loaded,
    and the newest that did not with its reason; every runtime gives new jobs that commit, a
    restart starts from it, and the dashboard and doctor read the reason there; the
    alternative was memory only; (i) a job with no commit on its row (one that started while
    the teampack was a plain folder) takes the last good commit at its next step and keeps it
    from then on; the alternative was parking it for a person; (j) a failed run (no working
    login, a rate limit, an answer that cannot be read after one more ask, the code host not
    answering) is stored as failed with its reason and shown on the dashboard and in the log;
    the last run's time and the used comments do not move, and it waits for the next week or
    "Run now"; the alternative was trying again by itself; (k) the runtime creates the
    `teampack-learning` label in the teampack repository when it is missing, right before its
    first pull request, never in dry run; the alternative was a person creating it with doctor
    checking; (l) a comment counts only when its account is the `github` of someone on the
    people list; the others are left out and counted in the log; the alternative was any
    account but the coder, the reviewer, and bots, an open door on a public repository.
    Fully designed on 2026-11-28; not built.

12. The spec review at intake (raised 2026-11-29 by a job on another repository: its spec asked the
    agents to download real filings from two public registers as test fixtures, which no session
    can do, and the engineer and the reviewer disagreed over it for two rounds until the job
    parked). Kristian's rule: proving a job's work must never need anything outside the
    sessions' reach; a spec that needs it is refused, and the person supplies what is missing in
    the spec. Decided 2026-11-29: a short model session reviews each issue at intake, before its job
    is made, and an issue it refuses gets the refusal comment intake already writes for a bad YAML
    block, and the coder is taken off it; assigning the coder again is the retry. The alternatives
    were a way for the engineer's first session to say the spec cannot be done offline, parking the
    job at its start (the job is made and one implement session paid), and refusing only in the
    issue skill, `submit`, and the interview's check (an issue written by hand gets through).
    Decided the same day: it refuses a spec that needs, to build the work or to prove it, the
    internet, an outside service or API, a key or secret, or a step only a person can take. The
    alternative was the internet only, which lets the other three through to stall later the same
    way. Decided the same day: the session runs on a role of its own in `teampack.yaml`,
    `spec-reviewer`, with its own tool, model, and limits, so a team gives it a small model; it must
    be read-only. The alternative was a new phase on an existing read-only role, as triage is.
    Decided the same day: the role is required in every teampack; a teampack without it, or
    without `agents/spec-reviewer.md`, refuses to load and names what is missing. The alternative was
    optional by leaving it out, as `interviewer` is, which takes specs unchecked with nothing said.
    Decided the same day: when the review gives no answer (the session fails or times out, the
    tool has no working login, or its answer cannot be read), the issue is refused with a comment
    saying the review could not run and why; it is never taken unchecked, and nothing is retried by
    itself. The alternative was leaving the issue assigned and trying again at later intake rounds,
    which needs a limit not to pay for a session every minute. Decided the same day: the session
    reads the issue's text, its attachments, and the repository's default branch, read-only, in
    the runtime's clone of it, so it can tell data that is already in the repository from data that
    must come from outside. The alternative was the issue alone, cheaper but blind to what the
    repository holds. Decided the same day: it runs on the agent logins of the issue's person, as
    every session of a job does (setup decision 14); an accepted spec's review is its job's first
    session, in its cost, its budget, and its Sessions tab; a refused spec's review counts in that
    person's spend on the People page, as an interview does. The alternative was the log only, which
    leaves a refused spec's cost out of the dashboard. Decided the same day: the example teampack's
    engineer and reviewer agent files say that sessions have no internet, no outside services, and
    no keys: never fetch anything, never keep a finding open for something only those could give,
    and name what is missing for a person to supply. The alternative was relying on the spec review
    alone, where a spec that passes can still lead to a finding nobody can close. Confirmed by
    Kristian the same day, proposed as assumptions: (a) under `dry_run` the review session runs, as
    all work on the machine does, and its refusal comment and the unassign go to the ledger, not to
    the code host; (b) the example teampack's `spec-reviewer` runs on `claude-code` with
    `claude-haiku-5-5`, read-only, 30 turns, 10 minutes; (c) the session answers in a fixed shape,
    `ok`, or `refuse` with a list of what is missing, each with what it is, why the work needs it,
    and how a person supplies it (attach it to the issue, add it to the repository, or move that part
    to a follow-up issue), and the refusal comment lists them; (d) every issue that would become a
    job is reviewed, sub-issues included; a parent issue with sub-issues never becomes a job and is
    not reviewed; (e) each new text runs a new review (changed by the first decision below; it read
    "each new assignment of the coder"); (f) a step only a person
    can take counts when the work needs it to be built or proved; a step after the merge, such as a
    deploy, is not refused; (g) adding `.xml` and `.xhtml` to the attachment kinds, so XBRL files
    can be attached, is a change to the runtime config, not part of this item. The review runs in
    the background, as an interview's turn does: intake starts it and goes on, and a later round
    acts on its answer, since one intake round reads every repository and a review may take the
    role's whole timeout. Decided the same day, once building it showed six gaps: the answer is
    kept in the database for the issue with a fingerprint of the spec it reviewed (its text and
    attachments), and a later round that finds the same fingerprint uses it and pays for nothing,
    so a refused issue left assigned, as in dry run, is not reviewed every minute; an edited issue
    is reviewed again. The alternative was a review at every assignment, which in dry run pays for
    a session every minute. Decided the same day: a review cut off by a stop of the runtime runs
    again at the next round. The alternative was refusing the issue, which turns every deploy
    during a review into a refusal. Decided the same day: an issue edited while its review runs
    has the answer thrown away, and its new text is reviewed; a job never starts from a text
    nobody reviewed. The alternative was using the answer about the old text. Decided the same
    day: a review is held by one runtime with a lease, as a job is, so two runtimes on one database
    never both run it; when its holder's lease runs out, another runtime runs it again. The
    alternative was leaving it to a later change. Decided the same day: the task prompt is the
    teampack's, a required `prompts/phases/spec_review.md` with the placeholders the runtime
    fills, as every phase prompt is; the runtime still checks the answer's shape. The alternative
    was a prompt fixed in the runtime. Decided the same day: an answer that cannot be read gets
    one more ask in the same session, as the engineer's fix answers do, and a second one that
    cannot be read refuses the issue with that reason. The alternative was refusing at once.
    Built on 2026-11-29. Assumptions the build made, for Kristian to confirm: (h) the fingerprint
    is of the issue's title and text, and its parent's for a sub-issue, not of the attachments'
    bytes: the text links to each upload, so a new file is a new text, and an issue under review
    is not downloaded every minute; the list of sibling sub-issues is left out, so a sibling's job
    starting does not throw away a review; (j) a
    review cut off by the agent tool's rate limit is a review that gave no answer, and refuses
    the issue like any other failed session. Decided the same day by Kristian: a refused text
    stays refused. Assigning the coder again without changing the issue posts the same refusal and
    runs no session, even when the person says they added the missing files to the repository; the
    issue's text has to change, for instance to say where the files now are. The refusal comment
    says so. A text whose review gave no answer is reviewed again when the coder is assigned again.
    The alternative was reviewing the same text again at every assignment after a refusal.

Maybe: a stop switch
in the database for several runtimes; a browser in sessions for front-end checks; reattaching a
running session after a restart instead of resuming it; self-service on the dashboard, where each
developer adds their own agent logins behind a sign-in (running each job on its author's own agent
account was taken into the setup on 2026-11-25, section 13); formal verification of one rule where a bug costs the most, with a model checker such as
TLA+ and the check shown failing on a broken copy first (Lauren Tan's
`create-formal-verification-skill`, raised 2026-11-23), whether as a teampack skill for target
repositories or for the runtime's own effect retries, so a push, a pull request, or a merge never
happens twice for one job.

Not taken, as company-specific: the office wall and its records, avatars and branding, Jira epics
and zip attachments, the cluster of nodes and its deploy scripts, memory caps and swap per node, the
NuGet and MSBuild fixes, Slack messages through a person registry, Hangfire.

## 15. Open questions

- Closed 2026-11-23 (raised the same day, from the comparison with another project on 2026-11-22;
  decided in seven questions below and built, assumption 105): proof that a job's tests prove its
  change. The example teampack asks the engineer to see a bug fix's test fail
  before the fix and pass after, and to write both runs in the Test plan (section 14, item 10),
  but the runtime only checks that the Test plan is there, so the red run rests on the agent's
  word. The other project's review study found that 36% of its bug-fix pull requests claimed in their text
  that the new test fails without the fix, and nothing checked the claim. Its proof script checks
  it: in a throwaway worktree at the branch's head it reverts the change's production hunks, keeps
  its test hunks, runs the changed test files, and reports the change proven when a test fails on an
  assertion, not proven when they still pass, and inconclusive when they fail only because the
  code no longer loads. Decided one question at a time:
  1. (2026-11-23) The runtime sees the red run by undoing the change at the end, as the other project does:
     on the finished branch, in a throwaway copy, it reverts the changes to code, keeps the
     changes to tests, and runs the tests, which must fail; the real branch is never touched, and
     the build gate has already shown that it passes. The engineer still works test-first, as the
     teampack asks. One check on the final branch covers every round, the implement session and every
     later fix of a finding, a CI failure, or a person's request, and does not depend on the order
     in which the agent committed. The other project squashes each pull request to one commit before it
     pushes, so a test-first commit does not survive there; it asks its agents to work test-first
     and checks with its proof script anyway. The alternative was a test-first commit the engineer names,
     at which the runtime runs the tests and expects them to fail: it needs no rule for which files
     are tests, and our branches keep their commits until the merge, but every fix in every round
     would need its own red commit, and the check would rest on the agent keeping that order.
  2. (2026-11-23) Which changed files are tests is written by each repository in its
     `.agentsatwork.yml`, as a required list of path patterns (for example `**/*.test.ts` and
     `test/**`), like the build and test commands; every other changed file counts as code and is
     undone. A layout differs by stack and by repository (a `.test.ts` beside the code, a separate
     .NET test project, Java's `src/test/`), every setting is written with no hidden defaults, and
     `doctor` can check that the patterns match files in the repository. The other project hard-codes its
     one repository's layout in its proof script. The alternatives were patterns built into each stack
     adapter, a hidden default that guesses wrong for an unusual layout with nobody seeing the
     guess, and the engineer listing its test files, which rests on the agent's word again.
  3. (2026-11-23) In the undone copy the runtime runs only the test files the branch changed,
     through a new required command of the repository's with a placeholder for them (for example
     `npx vitest run {files}`); for a stack that runs tests by class rather than by file, as .NET
     and Java do, the repository writes a small script that turns the files into what its runner
     takes. Any failure then comes from the branch's own tests, which is the question asked: do
     the new tests fail without the change; and the run is short. The other project runs only the changed
     test files too. The alternatives were the whole suite through the existing test command,
     keeping only failures in the changed files, which needs the file of each failed test from the
     log, and the log readers do not always have it (Jest prints no file, .NET a class), and runs
     the whole suite again; and the whole suite with any failure counted, which shows only that
     some test notices the change, even when the new test proves nothing.
  4. (2026-11-23) A failure counts as proof only when it passes two checks in the undone copy: the
     repository's build command passes there, and the changed tests then fail with the stack
     adapter's reader of failed tests naming at least one of them. A build that fails, or a run
     that fails while naming no test (a file that cannot load, a runner that crashes), means the
     check cannot tell; tests that pass mean the change is not proven. A new feature's tests
     usually fail because the code they call is gone, which proves nothing about them, and the other project
     tells that apart by asking pytest whether an assertion failed, which cannot be done the same
     way for every stack; the build command and the readers (decided 2026-11-21) already exist.
     The alternatives were the build and the failure with no naming check, which in plain
     JavaScript, with no compile step, counts a missing function as proof, and any failure of the
     changed tests, which makes every new feature look proven.
  5. (2026-11-23) A change that is not proven goes back to the engineer: the runtime starts a
     session that says the new tests pass with the change undone and must fail without it, then
     checks again, within a new cap of the teampack's, `proof_fixes`; when the cap runs out the job
     parks for a person, as at other caps and unlike the coverage gate, which carries on. A proven
     change gets a line in the pull request's description; a check that cannot tell, or a branch
     with nothing to check (no test file changed, or no code changed), is reported on the job's
     page and in the description and blocks nothing. The result is a fact the runtime checked, so
     the runtime acts on it, as on a failed build. The other project's CI fails a bug-fix pull request with
     no valid proof line, after 14 days of warnings. The alternatives were a High finding handed to
     the review loop, counted against `review_rounds`, which puts the runtime's fact through the
     reviewer's judgment, and a report in the description only, which lets a test that proves
     nothing be merged.
  6. (2026-11-23) The check runs just before each push: once before the first push, when review
     has converged, beside the coverage gate, and again before each later push whose round changed
     code or tests (a CI fix, a person's change request, an answer that changed code). It checks
     what people will see, once per round; a proof fix goes through the build gate and review like
     any other change. The alternatives were after every passing build gate, before review, which
     runs once per build repair and review round, mostly on code that still changes, and before
     the first push only, which leaves later rounds unchecked, such as a test added because a
     person asked.
  7. (2026-11-23) Before a later push the runtime undoes only that round's changes, those since
     the last push, and runs only the test files that round changed, so each round proves its own
     change; before the first push the round is everything since the base. The alternative was
     undoing the whole job before every push and running all its test files, which in a later
     round removes the code a new test calls, so the test fails for that reason and looks proven
     even when it does not test the round's change.

- Closed 2026-11-22 (raised the same day, from a comparison with another project; decided in
  seven questions below and built, assumption 104): a base branch that is itself red. When someone
  merges a change that breaks a test on the base branch, every job whose CI runs
  after that fails the same test, through no fault of its own. Today each such job starts a CI fix
  session, which spends money and one of its CI fix attempts, and usually ends with nothing to fix
  and a park. The aim is that jobs wait for the base to be fixed instead of each trying to fix it.
  The other project has two layers: a GitHub workflow that suspects a red main when the same test fails with
  the same first 80 characters of message on 3 pull requests by 3 authors, which only files an
  issue saying main may be red and comments, and a separate issue saying main is red, filed only when main's
  own push run ends red, the one signal there that changes behaviour. Decided one question at a
  time:
  1. (2026-11-22) The runtime learns that the base is red from the base branch's own CI, not from
     agreement across pull requests. When a job's required check goes red, the runtime reads the
     base branch's CI run and counts the base as red when that run failed the same test. This is a
     confirmed fact, not a guess, so no job is held back on a suspicion; it works with a single
     job; and it reuses the reader that already follows the base branch's CI after a merge
     (`postmerge.baseCi`) and each stack adapter's reader of failed tests. A repository whose base
     branch runs no CI on push gets no detection. The alternative was the other project's suspicion: the
     same test failing the same way on several unrelated pull requests, which notices sooner but
     is a guess, and with two jobs at once would need people's pull requests read as well.
  2. (2026-11-22) A job whose red test also failed on the base waits by itself. It starts no CI
     fix session and spends none of its CI fix attempts; the dashboard shows it as waiting
     because the base is red, with the link to the base's failed run. When the base turns green
     again, the runtime brings the fixed base into the job's branch and pushes, so the job's CI
     runs again, with nobody involved. The alternatives were parking the job for a person to
     resume once the base is fixed, which makes work for a person on every job, and running the
     CI fix anyway with a prompt that says the test also fails on the base, as the other project's notice
     does, which still spends a session and an attempt.
  3. (2026-11-22) A job waits only when every test that failed in its red checks also failed on
     the base. When some fail only on the job's branch, the CI fix runs as today, and its prompt
     names the tests that also fail on the base and tells the engineer to leave them alone, so it
     fixes only its own. Tests are matched by name, read from each log by the stack adapter's
     reader. A red check whose log names no test (a compile error, lint) cannot be compared and
     goes to the CI fix as today. The alternative was waiting when any failing test also failed on
     the base, which is simpler but can leave the job's own mistake unfixed for hours.
  4. (2026-11-22) The base's run compared is the one on the exact base commit the job's branch
     contains, the one brought in at its last rebase or merge, so the same base code is compared
     that the job's CI tested. While that run is still going, the job waits for it to finish and
     then compares; when that commit has no CI run, the CI fix runs as today. The alternative was
     the newest finished run on the base branch, which is always there and quicker, but tests
     other code: it may already hold the fix, so the job fixes alone, or a new break, so it waits
     wrongly.
  5. (2026-11-22) The wait ends when the base's check that failed the job's tests passes in a
     newer run of the base branch; the base's other checks do not matter. The runtime then brings
     the base into the job's branch and pushes, and if the job's CI goes red again on a test that
     also fails on the base, it waits again by the same rules. The alternative was waiting for a
     whole green run of the base, which keeps a job waiting behind a problem that never blocked
     it.
  6. (2026-11-22) The time a job spends waiting on a red base does not count against its
     `job_hours` cap, which is clock time since the job was created or last resumed and is checked
     before each session: the waiting periods are taken off, so a job can wait as long as the base
     stays red and keeps the hours it had for its own work. The cap exists to stop a job spinning on
     its own work, and a waiting job spends nothing. The alternatives were counting the wait as
     today, which parks every waiting job after a long red base for a person to resume each one,
     and a wait limit of its own after which the job parks.
  7. (2026-11-22) A person is told once for the base, not once per job: the first time a job
     starts waiting on a red check of the base, one message goes out through the runtime's
     notification, naming the test, the base's failed run, and the jobs waiting; a second goes out
     when the check passes and the jobs go on. Each waiting job's page shows it too. Nothing else is
     done: no issue, no job, no revert, as for a red base after a merge (section 14, item 6), since
     the base's run may hold other people's merges and a person decides. The alternatives were an
     issue on the repository as well, an issue assigned to the coder so a job fixes the base, as
     the other project's agents do, and the dashboard alone.

- Closed 2026-11-22 (raised the same day; decided in five questions below and built, assumption
  103): bringing the base branch into the job's branch before the pull request opens. Until then
  the branch was cut from the base when the worktree was prepared, and nothing brought the base in
  again before the first push, however many rounds the job took; the build gate tested the branch
  on the base as it was at the start. After the pull request opened, the base was merged in only
  when the code host reported a conflict. GitHub Actions tests a pull request merged with the
  current base by default, but other hosts differ (GitLab's default merge request pipeline tests
  the branch alone), so a host-agnostic runtime cannot count on it. Kristian chose the direction the
  same day: the runtime fetches and merges the base once, right before the first push, and the gate
  runs on the result (decisions 1 and 4 below refine this: a rebase, and again after each repair
  or settled conflict). It never chases the base: if the base moves while the gate runs, the pull
  request opens anyway, since in a busy monorepo a branch that must be current would never get
  there; keeping current at merge time is the work of a merge queue or merge train where the host
  has one. Raised at the same time (decision 5 below): the same merge at the start of each CI-fix
  session, so that session sees what CI saw (today it works on the branch without the base merged
  in and cannot reproduce a clash with other people's changes). Decided so far, one question at a
  time:
  1. (2026-11-22) The update right before the first push is a rebase, not a merge: the job's
     commits are replayed on the fetched base. This holds even when the branch was already
     published at a park: the runtime first fetches the branch and takes in any commits a person
     pushed to it, then rebases, then pushes with `--force-with-lease`, so a push is refused, and
     nobody's work is overwritten, if the branch changed after the runtime looked. Once the pull
     request is open, the base is brought in by a merge, as today, so people reviewing it on the
     code host keep "what changed since my review" and their comments on lines stay where they
     were. Since the pull request is squash-merged where the repository allows it, the merge
     commits inside the branch rarely reach the base. A rebase can stop at more than one of the
     job's commits with a conflict, where a merge stops once.
  2. (2026-11-22) When the base moved and the rebase is clean, the rebased code passes the build,
     the whole test suite, and the migration check where the repository has migrations, before it
     is pushed. No review round runs again: the job's own changes are the ones already reviewed,
     and what came in is other people's code, reviewed on their own pull requests; a person's
     approval stands for the same reason. When the base has not moved, the job pushes as before,
     with nothing run again. When the gate fails, a build repair session fixes it; that fix is new
     code from the engineer, so it is reviewed, and approved again where the job needs approval,
     before the push.
  3. (2026-11-22) A conflict during that rebase is settled by the engineer in a conflict session
     (the teampack's `resolve_conflict`), as after the pull request opens: the session settles each
     stop and lets the rebase go on until it is finished. The result then passes the build gate
     and a review round, since the engineer changed the job's code where it met other people's
     changes, and approval is asked again where the job needs it, before the push. It counts
     toward the same `conflict_resolutions` cap, and the job parks when the cap is reached.
     Refined 2026-12-06 (Kristian chose it after a job parked when another pull request merged
     during its conflict session): a rebase the session finished on a base that moved meanwhile is
     settled, not abandoned. The runtime writes the commit it rebases onto to `.agent/rebase-onto`
     when it starts the rebase, and takes the rebase as finished when that commit is under the
     branch, even when the base as fetched now is not. The job goes on to the build gate and the
     review as after any settled conflict, and the push step rebases again on the base as it is
     then (decision 4): a clean rebase there spends nothing, and a new conflict counts toward the
     cap like any other. Only a rebase whose onto commit is not under the branch is abandoned, and
     a missing record parks the job with that said, never a guess. Assumption for Kristian to
     look at: the result on the older base is built and reviewed once before it is rebased again,
     rather than rebased again straight away, so no new state or transition was needed.
  4. (2026-11-22) The update runs every time the job comes to the push step from review (or from
     approval) while no pull request exists, not once per job: after a repair or a settled
     conflict has been reviewed, the base is fetched and the branch rebased again, and when the
     base moved, the gate runs again. A clean update whose gate passes is pushed without fetching
     again, so the base moving while the gate runs still does not hold the pull request back. The
     caps on build repairs and conflict resolutions bound how long a job can follow a busy base.
  5. (2026-11-22) Every `fix_ci` session starts with the base fetched and merged into the branch
     (a merge, since the pull request is open), so the session works on the code as it would be
     merged and can reproduce a failure caused by the base, on every code host. A clean merge is
     committed by the runtime; a conflict goes to the conflict session first, and the CI fix
     follows. When the base has not moved, nothing is merged.
- Closed 2026-11-22 (raised the same day; decided in two questions below and built, assumption
  103): how conflicts are handled. Until then a conflict was found only by polling the code host
  for a pull request that no longer merges (GitHub's `mergeable`); the runtime then fetched and
  merged the base into the branch, never a rebase, committed a merge git could do alone, left one
  it could not to a conflict session, and parked at `conflict_resolutions`. Decided in the
  entry above: a rebase before the first push and a merge once the pull request is open
  (decision 1), and a conflict during the rebase is settled in the same conflict session
  (decision 3). Decided here:
  1. (2026-11-22) Conflicts on an open pull request are still found by asking the code host each
     poll round whether the pull request merges, not by the runtime test-merging the base itself.
     The forge adapter's `mergeable` already keeps the runtime host-agnostic: each host's adapter
     maps its own field. A host that has not yet worked out the answer is asked again on the next
     round, so a conflict may be noticed a round later; that costs nothing worth a fetch of the
     base for every repository every round.
  2. (2026-11-22) The conflict cap stays a plain count per job, set by the teampack's
     `caps.conflict_resolutions` for every repository the runtime serves, and reset by Resume as
     every cap is. Three things count toward it: a conflict during the rebase before the first
     push, a conflict when the base is merged at the start of a CI fix, and a conflict the code
     host reports on the open pull request. A team whose busy repository parks jobs for this
     raises the number in its teampack. Counting only conflicts that come back in the same files, or
     a number per repository in `.agentsatwork.yml`, can come later if real use shows a need.

- Closed 2026-11-09: the greenfield scaffold format. Neither of the two choices this entry named (a
  template folder with placeholders, or a generator the stack adapter runs) but a reference sample,
  the earlier tool's way: a real, working, tested service or module that each company that adopts
  AgentsAtWork sets up itself, to show how it wants things done. The engineer reads it in the
  foundation pass and writes the new service's layout, configuration, and test setup to match it;
  nothing is copied by the machine, and where a prompt and the sample disagree, the sample wins.
  Decided by Kristian: the project is for many companies, and each brings its own sample. A sample
  that builds and has tests cannot go stale unnoticed, as a template can, and it needs no code per
  stack. The cost is a less fixed result and the tokens of reading it. Where it lives, decided by
  Kristian the same day: in the company's teampack, one per stack, at `samples/<stack>/`, shared by
  every repository the company runs jobs on; the runtime copies it into the worktree at
  `.agent/sample/`, as it copies the standards, so it is git-ignored and never pushed. The other
  choices were a folder in each target repository, named in its `.agentsatwork.yml` (the earlier tool's
  way, with the repository's CI keeping it building, but one sample per repository), and a git
  repository of its own named in the teampack (company-wide with its own CI, but a clone and a token per
  job). A teampack has no CI, so nothing yet checks that its sample still builds. Whether the stack
  interface's `greenfield.scaffold` stays is not decided yet.
- Closed 2026-10-03: the reviewer verdict contract. A reviewer ends its session with one JSON
  object, `{"findings": [{file, line, severity, title, detail}]}`, and the pipeline writes the
  findings to `.agent/findings/<role>.json` in the worktree itself, for the engineer to read and for
  a resumed job to find on disk. This is the earlier pipeline's contract: a JSON verdict, found
  tolerantly in the answer, asked for once more in the same session when it cannot be read, and the
  job parks when it cannot be read the second time. It keeps the reviewer truly read-only and works
  on every harness. The earlier tool has its reviewers write finding files; that needs a reviewer that may
  write, at least under `.agent/`, and how to allow "write only there" differs per harness. The
  first draft proposed both at once. As built (`src/runtime/sessions/verdict.ts`, `review.ts`):
  finding the object in the answer is tolerant, its shape is not; `severity` is one of Critical,
  High, Medium, Low, and `line` is a line number or null. Extended 2026-10-12 (section 5): the
  object is `{"earlier": [{id, status, detail}], "findings": [...]}`, where `earlier` speaks to
  every finding the reviewer still had open, and both keys are always written.
- Closed 2026-11-09: where the greenfield slice manifest comes from. Decided by Kristian, the
  earlier tool's way: the engineer writes it at the end of the foundation pass, once it has read the
  reference sample and the spec, as `.agent/manifest.json`, for example
  `{"slices": [{"name": "create-note", "folders": ["src/notes/create", "test/notes/create"], "dependsOn": []}]}`; the runtime
  checks its shape and runs one generation pass per slice in that order. A spec says nothing about
  slices, so an issue or a TRD needs no knowledge of them. The other choices were slices listed in
  the spec up front (fixed, but the spec's author has to think in slices) and no slices at all, one
  pass for every feature after the foundation (no manifest, but a lost session costs the whole
  module). Deriving the manifest from a scaffold, which this entry first named, went with the
  scaffold. With no scaffold and no manifest from the stack, the stack interface's
  `greenfield.scaffold` has nothing left to do and goes (section 6).

### Assumptions not yet turned into decisions

Made while writing this brief, never put to Kristian. Each is currently what the brief assumes. Ask one
at a time, at the milestone shown, and move the answer into the relevant section.

| # | Assumption | Decide before |
|---|---|---|
| 2 | One job changes one repository; no changes spanning several repos | M1 |
| 3 | Greenfield means a new service or module inside an existing repo, not a brand-new repo | M3 |
| 4 | Decided 2026-11-07, see section 6: an issue is opted in by assigning it to the coder's account, not by a label or a board column | done |
| 5 | The example teampack ships one reviewer, not the earlier tool's three | M2 |
| 6 | The runtime polls the code host every minute; no webhooks | M2 |
| 7 | Decided 2026-10-03 by the every-key-must-be-written rule of section 12: `auto_merge` and `approval` must be stated in every spec | done |
| 8 | Decided 2026-10-04, see section 5: which findings are fixed is the teampack's `fix_severity`, and the example teampack says `Low`, every finding | done |
| 9 | Default caps: 10 review rounds, 4 CI fixes, 5 test repairs, 1 session recovery, 2 concurrent jobs, 6 hours and 25 dollars per job | M1 |
| 10 | CI failure logs are fetched only from GitHub Actions; other CI reports pass or fail only | M2 |
| 11 | Decided 2026-10-03, see section 12: no environment overrides, settings come from the file only | done |
| 12 | Decided 2026-09-20, see section 12: the working directory or `--config`, nothing else | done |
| 18 | Decided 2026-10-03, see section 12: no defaults, every setting must be written | done |
| 19 | Decided 2026-10-03, see section 12: optional features are required sections with an `enabled` switch | done |
| 20 | Decided 2026-10-03, see section 12: the base branch is stated only in the repository's `.agentsatwork.yml` | done |
| 27 | `teampack_overrides` is removed from the spec: its shape was never designed, and it would give teampack settings a second source | M1 |
| 28 | `repos` in the runtime config is a plain list (`- acme/api`), not a mapping with an empty `{}` per repo, now that nothing per-repo is configured there | M1 |
| 29 | Intake takes only files named `*.md` directly in the inbox and leaves everything else alone, so a writer can put a file under another name and rename it in when complete. There is no check for a half-written `.md` file; one would be rejected as invalid. Gone 2026-11-21 with the inbox (section 2, assumption 97) | M1 |
| 30 | A rejected spec moves to `inbox/rejected/` with the reason in `<name>.reason.txt` beside it. An accepted one is kept as `jobs/<spec id>/spec.md`. A second drop of an id whose job is still running is rejected; the same id is accepted again once that job has ended, and its `spec.md` is overwritten until archiving exists. Replaced 2026-10-17 (section 4): a spec has no id, an accepted one is kept as `jobs/<job name>/spec.md`, and an exact copy is refused while its job runs. Gone 2026-11-21 with the inbox (section 2, assumption 97); an issue's spec is still kept as `jobs/<job name>/spec.md` | M1 |
| 13 | Decided 2026-10-03, see section 12: secrets come only from the env file, and the required `secrets_file` setting names it | done |
| 14 | Decided 2026-10-03, see section 12: a relative path is relative to the config file's folder | done |
| 15 | Decided 2026-10-03, see section 12: repo names in the allow list match by exact case | done |
| 16 | Decided 2026-10-03, see section 12: secrets have short names, the dashboard token is `DASHBOARD_TOKEN` | done |
| 21 | The scheduler makes a pass every second. The interval is fixed in code, not a setting | M1 |
| 22 | While the `STOP` file is present the scheduler does nothing at all. Section 8 says it pauses intake and new sessions only; M0 has neither, so the narrower rule waits for M1 | M1 |
| 23 | The dev endpoints exist whenever `dry_run` is true. The earlier pipeline maps its dev endpoints only in the Development environment | M1 |
| 24 | The dashboard token is sent as an `Authorization: Bearer` header. A browser cannot send that by itself, so how a person opens a token-protected dashboard is not designed yet | M1 |
| 25 | Decided 2026-10-03, see section 7: `teampack.yaml` must state every cap and map every phase. Until the teampack loader is wired in, the runtime still uses the numbers in `src/runtime/machine/policy.ts` | done |
| 26 | Decided 2026-10-03, see section 7: `read_only` is written in the agent file only, and there is no `tools` list in v1 | done |
| 31 | Decided 2026-10-03, see section 6: the migration step is its own section in `.agentsatwork.yml`, `migrations: { enabled: false }`, or `enabled: true` with `check` and `add` | done |
| 32 | Decided 2026-10-03, see section 6: `required_checks` states its source, `{ source: ruleset }` or `{ source: list, names: [...] }` | done |
| 33 | The label key in `.agentsatwork.yml` is named `auto_merge_label`. `stack` is any non-empty text; whether an adapter by that name exists is checked where adapters are known. (The other half was decided 2026-10-03, see section 6: a command is one line of text and runs through a shell) | M1 |
| 34 | Decided 2026-10-03, see section 6: `.agentsatwork.yml` is read from the repository's default branch | done |
| 35 | Decided 2026-10-03, see section 12: a build or test command sees only the variables listed under `command_env` in the runtime config. The `Executor` gives a process exactly the environment its caller hands it | done |
| 36 | A timeout or an abort ends the process and everything it started at once, with SIGKILL to its process group, no grace period. Transcripts are streamed to disk, so a killed session leaves a complete prefix. A non-zero exit, a timeout, and an abort are results; only a process that cannot start is an error | M1 |
| 37 | A job's branch is named `agentsatwork/<spec id>`, fixed in code. Section 13 lists branch naming among the conventions a teampack sets, with no shape designed. The earlier pipeline names the branch from the spec's id and its title; a spec's title is information only here, so it cannot be part of the name. Replaced 2026-10-17 (section 4): `agentsatwork/<job name>-<title in a few words>`, the title being required since 2026-10-04; still fixed in code, not set by the teampack | M1 |
| 38 | A job's worktree is `worktrees/<spec id>`, as in the earlier pipeline and as `jobs/<spec id>` already is. Section 8 says `worktrees/<job>` without saying which id. Replaced 2026-10-17: `worktrees/<job name>` | M1 |
| 39 | Decided 2026-10-03, see section 8: preparing a worktree the job already has keeps it, with the work in it | done |
| 40 | The local clone is a bare repository (no checkout of its own). The runtime's own git commands ignore the user's and the system's git config. A git command gets 10 minutes, fixed in code | M1 |
| 41 | The stack interface as built (`src/adapters/stack/stack.ts`) is smaller than section 6's illustrative one. `build` and `test` take no `targets`, since the repository writes whole command lines. The coverage option waits for the coverage gate (M2) and `greenfield` for M3. `build`, `test`, and `migrate` are the same code for every stack (`commands.ts`); what is a stack's own is `detect` and `trimLog`. The Node `trimLog` is the earlier pipeline's trimmer with Node's error signatures: the first error block, up to 100 lines, then the last 400 lines | M1 |
| 42 | The migration check means "nothing is missing" when it exits 0, and "a migration must be added" on any other exit. A check that is itself broken cannot be told apart from one that found changes; the `migrations` cap parks that job, as section 5 says | M1 |
| 43 | Decided 2026-10-03, see section 6: the repository writes `timeout_min` under `commands` in `.agentsatwork.yml` | done |
| 44 | Decided 2026-10-03, see section 9: an agent may run any command except those on a fixed deny list | done |
| 45 | A Claude Code session loads the target repository's own Claude settings and nothing of the operator's: `--setting-sources project`, `--strict-mcp-config`. So the hooks, plugins, and allow rules of whoever runs the runtime stay out of a job. Verified by the first real session (2026-10-04): the operator's hooks and `~/.claude/CLAUDE.md` did not reach it, and no MCP server was loaded. Two things it does leave behind in the operator's home, under `~/.claude/projects/`: the saved session, which resuming needs, and an auto-memory folder for the repository. Whether that memory folder should be switched off is not settled | M1 |
| 46 | Claude Code 2.1.288 lists no `--max-turns` flag in its help, though section 6 names it as the second line behind the runtime's own count. The adapter passes no such flag and enforces the cap itself: it counts the session's own tool calls in the stream and kills the session past the cap. That count follows Claude Code's own `num_turns`, as the first real session showed (2026-10-04): one turn per tool call plus one for the final answer, so the live count runs one behind the final number. The same session confirmed the flags are accepted and the stream has the shape the parser reads, and showed a `rate_limit_event` that carries the end of the rate limit window, which the adapter now uses as the reset time when a rate-limited failure names none. Not yet seen for real: a session that hits a rate limit, the turn cap, or the timeout | M1 |
| 47 | The harness interface as built (`src/adapters/harness/harness.ts`) leaves out section 6's `materialize` and `interactive`. Permissions go on the command line as `--settings`, so nothing is written into the worktree and there is nothing to materialize; `interactive` belongs to the conversations (M4). A session that ends without a result is returned as an error result, not thrown | M1 |
| 48 | The forge interface as built (`src/adapters/forge/forge.ts`) holds what M1 needs: the fetch and push address, push, open a pull request, read its status, read the required checks. Reviews, check logs, auto-merge, the merge queue, and closing wait for M2, and so does the reviewer identity, which only they use. Opening a pull request that already exists for the branch returns the existing one, as in the earlier pipeline. A push the code host refuses because the branch moved is an error; the earlier pipeline re-syncs and retries once. Reading the required checks fails loudly when `gh` fails; the earlier pipeline answers "none" there, which parks the job later with a less direct reason | M1 |
| 49 | Task prompts. The teampack loader requires the prompts the runtime runs so far, under `prompts/phases/`: `plan.md`, `implement.md`, `build_repair.md`, `review.md`, `fix_findings.md`; the list grows as phases are wired. A prompt is filled through `{{placeholder}}` marks, and one the runtime has no value for refuses to load, so a typo never reaches an agent. What each prompt is given is listed in `src/runtime/teampack/prompts.ts`. A session's system prompt is the role's prompt alone for now: guardrails, fragments, and the standards index of section 7 are not added yet. The example teampack's prompts are first drafts, not reviewed | M1 |
| 53 | The local review loop as built for M1 (`src/runtime/sessions/review.ts`, `handlers.ts`). Every reviewer role reviews at the same time, each round at full scope; the earlier tool's scoping of later rounds to changed files and files with open findings comes with M2. A failed gate leaves what the command printed in `.agent/build-failure.log` for the repair session. The engineer is told to commit; nothing checks that it did until the pull request step, which parks a job with uncommitted work. Before that, uncommitted work is missing from the reviewer's `git diff` against the base (the earlier pipeline has a retry for a session that made no commits) | M1 |
| 50 | A job runs under the repo config as it was when its worktree was prepared. The text is kept as `jobs/<spec id>/repo-config.yml`, and the build, the migration check, and later steps read that copy, so a change to the repository's file in the middle of a job does not change the job. Preparing the worktree again (a resume) reads the file again. The earlier pipeline pins the required checks on the job in the same spirit | M1 |
| 51 | How a failed implement session moves the job (`src/runtime/effects/handlers.ts`). A rate limit with a known reset time parks through `RateLimited`. Everything else parks as a fault with the reason: a rate limit whose reset time the tool did not say, the turn cap, the timeout, any other error. The earlier pipeline treats the turn cap as resumable and sends the job into session recovery, and falls back to a configured wait when a rate limit names no time. Since 2026-10-04 the turn cap goes to session recovery (see 62); the timeout still parks | M1 |
| 52 | The effect worker as built: an effect kind with no handler yet is recorded as not built and sends no event, so a job that needs one waits (`NOT_BUILT` in `handlers.ts` lists them). An adapter the teampack or a repo config names that this runtime does not have parks the job naming it, which also settles the check half of assumption 33. Since 2026-10-04 a handler does no work for a job that is parked or has ended (see 59) | M1 |
| 54 | The Claude Code deny list also names built-in tools that reach beyond the job: `CronCreate`, `CronDelete`, `RemoteTrigger`, `ScheduleWakeup`, `PushNotification`, `SendMessage`, `EnterWorktree`, `ExitWorktree`, `DesignSync`, `Workflow`. The first real review session (2026-10-04) was offered all of them. Added in the spirit of the deny list decided on 2026-10-03 (nothing that reaches outside the job), without asking first; sub-agents (`Task`) and the repository's own skills stay allowed. That session also showed what a deny list cannot do: it names what exists today, and a later Claude Code version can add a tool nobody listed. Claude Code has a `--tools` flag that names the built-in tools a session gets at all; whether to use it is not settled | M1 |
| 55 | Nobody commits a migration the pipeline adds. The repository's `migrations.add` line writes a file into the worktree, and the job then goes back to the build gate with that file uncommitted; the step that opens the pull request refuses a worktree with uncommitted changes, so such a job parks there. Who commits it is not designed: the add line itself, the pipeline, or an engineer session. The pipeline's own git leaves out the operator's git config on purpose, so it has no author to commit as. Found 2026-10-04 while building the pull request step. Settled 2026-11-18 by 84: a migrate session commits it | M1 |
| 56 | What the pull request step leaves for later: the pull request's number and address are kept only in the ledger (the `pull_requests` table is not built); the auto-merge label is put on the pull request when the job owns the merge, but nothing creates the label in the repository (the earlier pipeline creates it before its first pull request); protected paths are not yet checked before the push (safety invariant 5; built since, see 80) | M1 |
| 57 | Section 13 lists "a branch ruleset with required checks, auto-merge enabled" as required setup on the code host. On GitHub those do not exist for a private repository on a free account: the ruleset API answers 403, "Upgrade to GitHub Pro or make this repository public" (found 2026-10-04 with the private sample under `klind`). An adopter in that position can use `required_checks: { source: list }`, which the pipeline checks by itself, but GitHub then enforces nothing and auto-merge is not available. The brief and `doctor` should say this plainly. The sample avoids it by being public (decided 2026-10-04, see section 14) | M1 |
| 58 | The runtime as switched to the real handlers (2026-10-04). The pre-job check is in its first form: it only looks whether the programs a job starts (`git`, and each harness's program) are on the PATH that `command_env` and `session_env` pass on; the scoped checks of section 13 (login, tokens, toolchain) are not built. Since 2026-10-04 the pre-job check also asks each agent tool whether it is logged in (see 61), and several jobs run at once (see 63). Stopping the runtime waits for the work under way, which can be sessions of many minutes. The earlier line of section 12, "a missing secrets file is not an error, since a first dry run needs no secrets", no longer holds: a dry run needs `CODER_PAT` | M1 |
| 59 | Cancel and resume as built (2026-10-04). The dashboard has `POST /jobs/:id/cancel` and `POST /jobs/:id/resume`, in and out of dry run, behind the same access token as every other request; they apply `CancelRequested` and `ResumeRequested` with `by: dashboard`, and answer 409 with the machine's reason when the event does not apply. The page has a Resume button on a parked job and a Cancel button on every job that has not ended. A cancel first changes the job's state, then kills the session running for that job, so the session's result arrives at a job that is already `Cancelled` and changes nothing (safety invariant 10). Only sessions are killed: a build, a test run, or a migration command in progress runs to its end, bounded by `timeout_min`. Work queued for a job that is parked or has ended is skipped and recorded as skipped. Not designed: who pressed the button (the ledger says `dashboard`, no person), a cancel from the command line, and what a cancel cleans up; the worktree, the branch, and an open pull request are all left as they are, since cleanup is not built (built 2026-10-17, section 8) | M1 |
| 60 | Cost booking as built (2026-10-04). (a) Claude Code reports cost for the whole session: a run that resumes a session reports what the earlier runs cost too (seen in the real transcripts: the implement pass's `total_cost_usd` and `modelUsage` include the plan pass). So spend counts the largest figure per session id and never adds a session's runs up; this is what invariant 8's "combined by max" comes to. The earlier pipeline adds every transcript up. If a later Claude Code version reports per run, spend is undercounted. (b) Tokens are everything the provider processed: input, output, cache reads, and cache writes, summed over models. Cache reads are most of it (the two real jobs: about 250,000 tokens each, for under a dollar), so `job_tokens: 8000000` is reached far sooner than `job_cost_usd: 25` on a long job. Whether cache reads should count is not settled. Settled 2026-12-08 (Kristian chose it after job `0976c2c6` parked at 42.3 million tokens of a 16 million budget with $15.36 of $25 spent): cache reads are left out, so tokens are input, output, and cache writes (`figuresOf` in `src/runtime/sessions/spend.ts`). Its implement session read 41.8 million tokens back from the cache over 162 turns and did 0.6 million of new work. The one figure is used everywhere, so the dashboard's token counts mean the same. Assumptions for Kristian to look at: (1) rows booked before the change keep the old meaning, and a session resumed across it counts its larger, older figure, since a session's figure is the largest of its runs; (2) the teampacks' `job_tokens` levels (8 million in the example, 16 million on the server) were not changed, though without cache reads they are reached far later. (c) The budget is checked before every session and every review round, not during one and not before a build or the pull request: the session that crosses a level runs to its end, and a job whose paid work is done is not parked. The earlier pipeline checks its cost cap at the same point. (d) The fresh budget on resume is decided (2026-10-04, section 5). Still open under it: the resume that follows a rate limit by itself, with nobody pressing anything, gives a fresh budget too. (e) `job_hours` is wall clock since the job was created or last resumed, waiting included, and is checked only before a session; the poller's check on waiting jobs comes with M2. (f) A run that was killed leaves no result in its transcript, so its cost is not booked at all; only its turns are. (g) Spend is kept in the `sessions` table alone and added up when asked; the `jobs` row has no cost columns, and there is no total per phase yet, though each row names its phase | M1 |
| 61 | `doctor` as built (2026-10-04, `src/runtime/doctor/`). It checks: the runtime root is writable and has no STOP file; the database opens (read-only) and which migrations `start` would apply; the teampack loads and every role's harness exists in this runtime; `command_env` and `session_env` are all set; `git` and `gh` are found; each agent tool the teampack uses is there and logged in, asked through the tool itself in the session's environment (`claude auth status`, which costs nothing); the coder's token is valid and whose it is; and per repository of the allow list: reachable, the coder may push, `.agentsatwork.yml` on the default branch is valid and names a stack this runtime has, the required checks (from the ruleset or the list), auto-merge allowed, the auto-merge label exists. Choices made without asking: (a) "it changes nothing" is taken strictly, so it creates no folder, opens the database read-only where the brief says "opens and migrates", and reads the repo config through the code host's API instead of fetching a clone; (b) exit code 0 when every check passes, 1 when any fails; (c) no minimum version of an agent tool is defined, so the version is printed and never fails; (d) a check that cannot run because an earlier one failed is left out, not printed as failed; (e) the command lists what it does not check yet: the reviewer's token, each repository's toolchain, the tracker, notifications, disk space, token scopes beyond "may push". The pre-job check now runs the agent tool's own check (program there, logged in) and `git`, nothing of the repository or the identities yet | M1 |
| 62 | Session recovery as built (2026-10-04). At startup, before any effect runs, a run in the `sessions` table that was started and never closed is taken as cut off by the runtime's death; its job gets `SessionInterrupted`, and the queued work it was running for is settled as interrupted so it does not run beside its recovery. The `recover-session` handler then, within the cap, resumes the old session when it left a commit, a plan file, or a transcript of 20,000 bytes or more (the earlier pipeline's number, a constant here, not a setting), and otherwise starts the phase again; past the cap it starts one fresh session that is given the plan, the commits, and the changed files so far. Both use a new required teampack prompt, `prompts/phases/recover.md`, which wraps the prompt of the phase that was cut off. Choices made without asking: (a) a session that runs into its turn cap goes to recovery too, as in the earlier pipeline and as assumption 51 foresaw; a timeout still parks; (b) which phase was cut off is told from the job's state (`Implementing`, `BuildGate`, `Fixing`, `Reviewing`); in any other session state the job parks saying recovery there is not built; (c) a review round that was cut off simply runs again, every reviewer, since reviewers leave nothing to carry on from, and a reviewer at its turn cap still parks; (d) an implement step cut off before its plan file was written plans again in a new session, even when its transcript is long; (e) the session id is in the `sessions` table before the tool starts, not on the job row as the brief says. Not seen for real: Claude Code resuming a session that was killed in the middle of a turn | M1 |
| 63 | Several jobs at once, as built (2026-10-04, `createScheduler` in `src/runtime/effects/worker.ts`). `max_concurrent_jobs` is the number of jobs that may have work under way at the same moment: a session, a build, a fetch. A job that only waits, for CI, for a person, or for a rate limit to lift, holds no place, so any number of jobs can be open. One job never has two effects running, so its steps stay in order. Due effects are started oldest first; a job that finds no room waits for the next pass, a second later, with no priority among jobs. Section 8 says the loop "claims runnable jobs up to `max_concurrent_jobs`", which could also be read as a cap on open jobs; that reading was not taken. The effect ledger records `runner_id` and leases nowhere yet: there is one process. Not seen for real: two real sessions at once, which also share one Claude account's rate limit | M1 |
| 64 | An agent outlives the runtime (found 2026-10-04 in a real run). A session's process runs in its own process group, so that a timeout or a cancel can end everything it started. The other side of that: when the runtime is killed hard, the agent is not, and it goes on working in the worktree with nobody reading its output. In the run it finished its task and committed about twenty seconds later; its transcript stops where the runtime died. Session recovery at the next start does not know of it: had the runtime come back sooner, the resumed session and the leftover one would have worked in the same worktree at once. What the leftover one spent after the kill is in no transcript; it is booked only because the resumed run reports the whole session. Closed the same day (decided by Kristian 2026-10-04): each run's process id and start time are kept on its `sessions` row (`Executor.onStarted`, `JobStore.sessionProcess`), and the next start ends what is left of an open run, with everything it started, before recovery resumes anything (`Executor.endLeftover`). A process is ended only when its number and its start time both match, since the system hands a number out again. Tested with real processes at the executor, not yet with a real agent. Left open: a process the agent started that outlives the agent itself is not found; a leftover is killed outright, so what it had not committed stays in the worktree for the resumed session to sort out; builds and test commands are not covered, only sessions. The earlier pipeline was not checked for this | M1 |
| 65 | The poller, first part (2026-10-04, `src/runtime/pull-request/poller.ts`). The `pull_requests` table holds one row per job, written when the pull request is opened for real; a dry-run pull request has no row and is never asked about. Every 30 seconds (a constant, not a setting) the runtime reads the status of each pull request whose job has not ended, in dry run too since it only reads, and reports: `PullRequestMerged`, `PullRequestClosed`, and a label event when the auto-merge label on the pull request disagrees with the job's flag. The label's name comes from the repo config kept for the job. A pull request that cannot be read is logged and asked again next round. Added the same day: the required checks are fixed on the `pull_requests` row when the pull request opens, from the repo config's list or the base branch's ruleset, as the earlier pipeline pins them on the job; a pull request with none is reported as `NoRequiredChecks`, which parks the job. Checks are looked at only while the pipeline itself waits on them (`AwaitingCi`, `ReadyToMerge`, `Merging`). A job whose ruleset names no check still opens its pull request and parks after. Not reported yet, on purpose: failed checks, green and approved, changes requested, questions, conflicts. Each moves the job into a state whose work is not built, so it waits until that work exists. The poll runs inside the scheduler pass, so a slow code host delays the start of due work by the length of the calls. This also closes the first half of assumption 56: the pull request's number and address are in the table | M2 |
| 66 | The CI fix as built (2026-10-04). The poller reports `ChecksFailed` with the names of every red required check; red means `FAILURE`, `ERROR`, `CANCELLED`, or `TIMED_OUT`, the earlier pipeline's list, and names match exactly. The `fix_ci` session handler reads the pull request again, fetches each red check's failed-step log through the forge adapter (`gh run view --log-failed`; a check with no workflow run is named with its link), cuts each down with the stack adapter, and leaves them in `.agent/ci-failure.log`; the new required teampack prompt `fix_ci.md` points the engineer at it. Then the build gate, and the `push` effect, now built. Choices made without asking: (a) a fix session that committed nothing parks the job at the push ("there is nothing to push"), so a failure the code cannot fix ends with a person, after one session; (b) while a push is queued and not out, the poller does not judge the checks, since they are still the old commit's; this trusts the code host to show the new commit's checks as soon as the push returns; (c) in dry run the checks are not acted on at all, since a fix could never be pushed; (d) protected paths are still not checked before a push (safety invariant 5, see 56); (e) nothing tells a flaky check from a real failure. Not seen for real: no pull request of the pipeline has had a red check | M2 |
| 67 | Declined findings as built (2026-10-12; the four decisions are in section 5). Findings live in a new `findings` table, one row per finding, with its id, status (`open` or `resolved`), the engineer's latest answer and reason, how often it was declined, and the reviewer's last reply. A review round and its findings, and a fix session's answers and what they lead to, are each written in one transaction with the event. Choices made without asking: (a) the second decline parks the job through `Fault`, with the finding's id, its title, the engineer's reason, and the reviewer's reply as the reason; there is no new event, state, or cap; (b) a reviewer has two words for an earlier finding, `resolved` and `still_open`, so a decline it accepts is `resolved`, and the pull request description tells the two apart by the engineer's answer and lists accepted declines with their reasons; (c) a finding that stays open keeps its first severity, file, and title, and the reviewer's later word on it is kept as its reply; (d) a finding below the teampack's `fix_severity` stays open, is shown to the reviewer each round as not sent, and the engineer does not answer it; (e) the count of declines is over the job's whole life, so a resume does not reset it: a job resumed after a second decline parks again when the engineer declines once more; (f) a person has no way to drop a finding, or to side with the engineer, short of changing the code and resuming; (g) the round in an id counts the job's review rounds over its whole life, not the `review_rounds` counter, which a resume resets; (h) a teampack whose review prompt lacks `{{earlier_findings}}`, or whose fix prompt lacks `{{answer_ids}}`, refuses to load, the first placeholders a prompt is required to use; (i) the findings files in the worktree are written from the table before every fix session, and carry `your_last_answer`, `your_reason`, and `reviewer_reply` for a finding that came back; (j) nothing stops a reviewer from marking a declined finding `resolved` and raising it again as a new one, which starts its count again; the prompt forbids it and the `review_rounds` cap is what ends it; (k) the dashboard does not show findings yet. A job from before the table that waits in `Fixing` has no finding on record and parks when it is started. Tested against a stand-in agent only | M2 |
| 69 | The stale head after a push as built (2026-10-17; decided in section 5). A new column `replaced_head` on `pull_requests` keeps the commit the `push` effect replaced (`status.headSha` read just before the push), set after the push returns. Each round, when the head the code host names is that commit, the poller reports neither a conflict nor red checks; merged, closed, and the label still count. Every conflict reported is logged with the head the code host named and its `mergeable`. Choices made without asking: (a) the decision said to keep the commit pushed and ignore any other head; what is kept is the commit replaced instead, since in `HumanDriven` a person may push to the branch, and a head that is not the pipeline's commit would then hide a real conflict for good; (b) a pull request with no push after it opened has nothing replaced and is judged as before, since the code host has had no push to catch up with; (c) the case where the code host names the new head and still says `CONFLICTING` is not handled, and parks as before; the log line shows whether it happens. Tested against a stand-in code host only | M2 |
| 72 | No gh login in a session, as built (2026-10-24; decided in section 9). `sessionEnvironment` in `src/runtime/executor/listed-env.ts` adds `GH_CONFIG_DIR` to the listed variables. Choices made without asking: (a) the folder is `<runtime root>/no-gh-login`, removed and made again at every start, so whatever a session wrote there is not handed on; (b) `session_env` may not list `GH_CONFIG_DIR`, `GH_TOKEN`, `GITHUB_TOKEN`, `GH_ENTERPRISE_TOKEN`, or `GITHUB_ENTERPRISE_TOKEN`, refused as a config problem; `command_env` may, since a build may need a registry token; (c) the deny rule `Bash(gh:*)` stays as well; (d) `doctor` does not report it; (e) for git, decided the same day in section 9, the session also gets `GIT_CONFIG_NOSYSTEM=1` and `GIT_TERMINAL_PROMPT=0`, and, chosen without asking as the same intent, `GIT_SSH_COMMAND=false`; the refused list adds `GIT_CONFIG_NOSYSTEM`, `GIT_CONFIG_SYSTEM`, `GIT_CONFIG_COUNT`, `GIT_TERMINAL_PROMPT`, `GIT_ASKPASS`, `SSH_ASKPASS`, `GIT_SSH`, `GIT_SSH_COMMAND`, and `SSH_AUTH_SOCK`; `GIT_CONFIG_GLOBAL` is allowed, since it carries the operator's name; (f) git is tested against real git with a stand-in system config whose helper hands out a made-up password, never against the operator's keychain; gh only by unit tests. No session has run with any of it yet | M2 |
| 73 | Approval on green as built (2026-11-01; decided in section 5). A new state `Approving` after `AwaitingCi`: the poller reports `ChecksPassed` when every required check has passed, the `approve` effect posts the approval through a second forge adapter made with `REVIEWER_PAT` (`gh api repos/<repo>/pulls/<n>/reviews` with `event=APPROVE` and the reviewed `commit_id`), or reports `ReviewNeeded`, and a review round with nothing fixable on a published job goes back to `Approving`. Migration `0009_reviewed_head` keeps on the job the commit each review round saw. Choices made without asking: (a) "nothing committed since the review" means the worktree's HEAD is the commit the last round saw; a job from before this change has none on record, so its first approval runs one full review; (b) `SUCCESS`, `NEUTRAL`, and `SKIPPED` count as passed, as GitHub counts them; a required check that ran more than once must have passed every time; (c) a person's commits are taken in only at approval, not before every session as in the earlier pipeline, so a CI fix or a conflict session works on the branch as the pipeline left it, and a push of its own that the code host refuses parks the job as before; the worktree is brought up with `git merge --ff-only`, and a reviewed head that the code host no longer names parks the job too; (d) the review prompt gets a new required placeholder `changes`, which says what to review and how to see it; the example teampack's prompt uses it, and its sentence about the pull request no longer says the pull request does not exist yet; (e) the approval's text is the pull request description's account of the review, plus the commit it covers; (f) `ChecksPassed` is reported only in `AwaitingCi`; (g) a review round after the pull request opened counts against `review_rounds` like any other, so a job whose CI fixes keep drawing findings parks at that cap; (h) the runtime refuses to start without `REVIEWER_PAT`, as without `CODER_PAT`; (i) in dry run the approval is only logged, though the poller reports no checks in dry run, so a job never gets there. Run for real on 2026-11-01 (job `d62496f1`, pull request 10): a scoped review after the CI fix, then the approval of the reviewed commit, once the organization had approved the reviewer's token (section 13) | M2 |
| 75 | Handing the merge over, as built (2026-11-01; decided in section 5). `check-merge-preconditions` in `ReadyToMerge` and `enable-auto-merge` in `Merging` are built; the forge gains `mergeWay`, `changedFiles`, `comment`, `enableAutoMerge`, `enqueue`, and `inMergeQueue`; matching paths is `underPaths` in `src/runtime/repo/paths.ts`; migration `0010_merge_queue_evictions`. Choices made without asking: (a) the last look checks only the label and the human-merge paths; the earlier pipeline also waits for an unanswered question; decided by Kristian on 2026-11-01: the last look also reads the reviews, outside dry run, and a person's change request or question the poller has not seen yet is acted on first, as the poller would; after an answer the job goes back to `ReadyToMerge` and the last look runs again, the one exception to a question repeating none of its state's work; a question that arrives once the merge is handed over is turned away with a comment, see assumption 76 (n); whether the checks are still green is left to the code host, whose auto-merge and queue wait for the required checks; (b) a label found removed at the last look is reported as `AutoMergeLabelRemoved`, the poller's own event; (c) the poller tells a pull request that came back without knowing which way it was handed over: open, not set to merge by itself, and in no merge queue; it does not ask while the hand-over is still queued, nor in dry run; one reason text covers both ways; (d) accepted as rewritten on 2026-11-01, now that reviews are read: a pull request that comes back to `ReadyToMerge` has its reviews read and acted on as in any waiting state, while a review that arrived in `Merging` got the comment that the merge was handed over and stays handled, see assumption 76 (n); (e) a refused hand-over reads the pull request again: merged, closed, or conflicting become those events; otherwise it fails like any code host call, is tried again, and parks, and the reason says when the code host had not yet worked out whether the pull request conflicts; (f) the coder's token hands the merge over and writes the human-merge comment; in dry run neither happens, and the job stays in `Merging`; (g) `gh pr merge --auto` merges at once a pull request that can already be merged, so on a repository whose rules need nothing more the job may go straight from `Merging` to `Merged`; (h) every teampack must now state `merge_queue_evictions` among its caps, or it refuses to load, which an adopter's own teampack must add; (i) the first migration now lists its counters itself, since the machine's list grows; (j) `doctor` reads how the base branch takes a merge and asks for auto-merge to be allowed only when there is no merge queue, and names the method; it does not check that a repository's workflow also runs on the merge queue's events. Tested against a stand-in code host. Auto-merge run for real on 2026-11-01 (job `eea4ecfe`, pull request 11): read as squash, merged at once by `gh pr merge --auto`, and seen merged by the poller seconds later. The merge queue run for real the same day (job `02984d84`, pull request 13): enqueued through GraphQL, merged by the queue, no false eviction while it waited. A pull request coming back has not happened for real | M2 |
| 76 | Reading and answering a person's reviews, as built (2026-11-01; decided in section 5). The poller reads the reviews in `AwaitingCi`, `ReadyToMerge`, `Merging`, and `HumanDriven`, and reports `ChangesRequested` or `QuestionAsked` with the review's number; the `address_review` and `answer_question` sessions are built, and so are the comment past the question cap, the comment on a review that came after the hand-over, and a new state, `AwaitingReviewer`, where a fixed change request waits until no person's change request stands (`ReviewersApproved`); the forge gains `reviews` and `replyToReviewComment`; picking the review is `nextReview`, and finding the change requests that still stand `requestingChanges`, in `src/runtime/pull-request/reviews.ts`; migration `0011_handled_reviews` keeps on the pull request the newest change request and the newest question acted on, `0012_awaiting_reviewer` kept on the job whose approval it waited for, and `0013_awaiting_reviewers` replaces that with a flag that the job waits for reviewers. Choices made without asking: (a) a review counts as acted on when the machine takes its event, in the same transaction; one the machine does not take is reported again later; past the question cap a question is still taken, by the rule that changes nothing, so it is not reported every round; (b) decided, see section 5: every waiting review of one kind in one session; the engineer is told a later review wins over an earlier one where they differ; the note and the answer comment mention everyone who wrote them; the job then waits for everyone whose change request stands, see section 5; (c) reviews are read only when the job has no work queued at all: a question sends the job back to its state without that state's work, so work still queued there, such as the last look before a merge, would be skipped and never come again; such a review waits a round; (d) reviews are not read in dry run, since nothing could be answered or pushed; (e) decided by Kristian: the pipeline's two accounts are named in the runtime config, `forge.coder` and `forge.reviewer`, both required and different, and never asked of the code host at run time; `doctor` fails a token of another account than the config names; names are compared without regard to case; a review whose account is gone is skipped; (f) the review is left in the worktree at `.agent/person-review.json`, with its text, its line comments, and the commit the worktree was at, and the new required teampack prompts `address_review.md` and `answer_question.md` point the engineer at it; a session started again after it was cut off works from that file, so both phases now have session recovery; (g) both sessions end with one JSON object, as the fix session does: `{"outcome": "changed", "note": ...}` or `{"outcome": "needs_person", "reason": ...}`, and `{"replies": [{"comment_id": ..., "answer": ...}], "summary": ...}`; an answer that cannot be read is asked for once more in the same session, then the job parks; the earlier pipeline reads files the engineer writes instead; (h) "needs a person" parks the job through `Fault` with the engineer's reason; (i) the note waits in `.agent/review-note.json` and is posted by the push that carries the fix; a note the code host refuses is logged and not tried again, since trying the push again would push nothing and park the job; a job that parks before the push never posts it; (j) the note names the person, asks them to review again, and says who merges once they approve: the pipeline when the label is on, a person when it is not; (k) an answer to a line comment goes into the thread of that comment, replying to the thread's first comment; a question in a thread reply is therefore a review of its own, and is answered too; (l) the answering session may not commit or leave changes: one that did parks the job, and the changes stay in the worktree for a person; (m) a summary comment the code host refuses parks the job, since trying again would run the session again and post the threads' answers twice; (n) decided by Kristian, see section 5: in `Merging` a review is not acted on and gets a comment instead; decided by Kristian: a change request and a question are treated alike; each round's batch of reviews gets one comment naming their authors, read from the code host when the comment is posted, and none once the pull request is merged or closed; decided by Kristian: the reviews count as handled, so they are not taken up even when the queue throws the pull request out and the job goes back to `ReadyToMerge`, and the comment stays true; in `ReadyToMerge`, before the hand-over, reviews are still acted on; (n2) the reviews are read again every round while the job waits; a person's newest review that approves or requests changes counts, by name without regard to case; comment-only reviews change nothing; the pipeline's accounts are skipped; anyone's approval releases only their own change request; a resume keeps the job waiting for reviewers, so the job waits for them again once green; `AwaitingReviewer` takes red checks, conflicts, label changes, and new reviews as the other waiting states do; (o) the last look and the hand-over do nothing when the job has moved on before they run, as after a change request; (p) the comment past the question cap says the limit and that change requests are still acted on; (q) the coder's token reads the reviews, replies, and comments. Tested against a stand-in code host and a stand-in agent. Run for real on 2026-11-01 (job `47ee4e13`, pull request 14, reviews by a third account, `klpcrap`), before the change to waiting for the person's approval: a question answered in its thread for 0.10 dollars; a change request that contradicted the spec refused as needing a person, and the job parked; after a resume, a change request that fit the spec fixed, built, pushed, and announced, then CI, a review of the new commit only, and approval. After the change, on the same pull request: a third change request fixed, the job in `AwaitingReviewer`, the label added by a person while it waited, and on `klpcrap`'s approval merged through the merge queue within a minute. The comment on a review after the hand-over has not run for real | M2 |
| 77 | The coverage gate as built (2026-11-06; decided in section 5). The `coverage` effect runs the repository's coverage command in the worktree, reads the report, and compares the changed lines' coverage with the teampack's `coverage_target`; `src/runtime/coverage/coverage.ts` reads both formats and the changed lines; the `coverage_topup` session is built, with a new required teampack prompt `coverage_topup.md` whose `gaps_file` placeholder is required; migration `0014_no_test_repairs` drops the counter. Choices made without asking: (a) the changed lines are the new side of `git diff --unified=0` against the base branch as last fetched, three dots, so lines the base gained meanwhile do not count; (b) a changed line the report does not list, such as a comment or a Markdown line, counts neither way, and a job with no listed changed line at all passes the gate, which the description says; (c) the share is rounded down to one decimal, so 74.96 never shows as reaching 75; (d) a line listed twice, by two runs or two classes of one file, counts as run when either ran it; (e) paths in the report are taken relative to the worktree; a Cobertura path is taken from the report's first `<source>`, or the worktree when it has none; a report with several sources whose files sit under the second is read wrong; (f) the report is deleted before the command runs, so an old one is never read, and after it is read, so it is not left as an uncommitted change; anything else the command writes is the repository's to ignore; (g) whether test files count is the command's business: Node's runner lists the test files too unless told `--test-coverage-exclude`, and then the new tests' own lines raise the share; (h) a top-up session's lines no test ran go to `.agent/coverage-gaps.json` with the measured share and the target; the session ends like an implement session, with no final word, and goes to the build gate; one that commits nothing is measured again and spends a top-up; (i) the gate passes without measuring when the repository says it cannot, with a ledger row saying so, and no section in the description; (j) the description gets a "Coverage" section from the last measurement, kept in the job's folder as `coverage.json`: the share, the count, the target, the top-ups spent, and on a shortfall every changed line no test runs; the approval's text does not repeat it; (k) a failed command leaves its trimmed output in `.agent/coverage-failure.log` and the reason points there; (l) a top-up cut off by a crash is recovered like any other session, from the gaps file; (m) the gate runs once, before the pull request, and never again after it opens, as the state machine had it; (n) the example teampack's test-engineer no longer mentions repairing tests. Tested against a stand-in agent and real git, and run for real on 2026-11-07 (job `95f491e1`, sample pull request 19): 55.5 percent, one top-up, then 100 percent, merged | M2 |
| 78 | GitHub Issues intake as built (2026-11-07; decided in section 6). `src/adapters/tracker/` holds the adapter, through `gh issue` with the coder's token; `src/runtime/intake/issues.ts` turns issues into jobs and tells each issue about its job; migration `0015_issues` adds `jobs.issue_number` and `jobs.issue_synced`. Choices made without asking: (a) the issues are read every minute, as assumption 6 has it, with the same pass then telling each issue about its job; (b) the block must be the first thing in the issue, fenced as ```` ```yaml ```` or ```` ```yml ````; a problem in the block is named by its key, without a line number, since the line would be of the spec the runtime builds, not of the issue; (c) the spec built from the issue is filed under the job as `spec.md`, the same as one from the inbox, and the issue's text is not read again; (d) an issue is left alone while its newest job has not ended, or has ended and the issue has not heard how; after that, an issue still open and assigned is taken again, which is how assigning it again after a cancel starts over; (e) the job's first comment is posted on the first look after the job was made, not at once, so a failed comment is tried again; each later comment is posted once, for the state the job is in when the issue is looked at, so a job that parks and is resumed between two looks says nothing; (f) a merged job's issue is closed by the runtime if `Closes #n` did not close it, for a base branch that is not the default; (g) a closed issue does not cancel a job whose pull request merged, since the merge closed it; (h) in dry run nothing is written to an issue, which is logged instead, so a refused issue is refused again every minute; (i) a repository whose issues cannot be read, and an issue that cannot be written, are logged and tried again next minute, and never hold up a job; (j) the config's `tracker` keeps only `enabled` and `kind`, and `doctor` does not check issues yet; (k) the status label is set on the runtime's next pass after the state changes, about a second, while reading the issues and asking whether an issue is closed stay at once a minute; labels of the team's own are left alone; (l) a label is made, or its color and description brought back, the first time it is needed after each start of the runtime; (m) the job's first comment now says it works from the issue "as it was when taken", since it may be posted a minute later. Tested against a stand-in tracker, and run for real on 2026-11-07 (sample issue 20, job `c262ee0c`, pull request 21): taken, commented on once the coder's token had Issues: Read and write, merged, and closed by GitHub through `Closes #20` | M2 |
| 79 | Greenfield generation as built (2026-11-09; decided in sections 2, 6, and 15). `src/runtime/sessions/generate.ts` runs the passes in one `generate` effect, as `runImplement` runs plan and implement, and reports `GenerationPassCompleted` for each pass and `GenerationCompleted` at the end; the example teampack gains the prompts `foundation`, `slice`, `tests`, and `finalize`, and a Node sample at `samples/node/`, a `greetings` module in a small HTTP service in the sample repository's style, which builds and passes its 9 tests. Choices made without asking: (a) a teampack with no `samples/<stack>/` for the repository's stack parks the job when generation starts, with the folder named, instead of refusing the spec at intake as first planned: the stack is known only once the worktree is prepared; (b) the sample is copied afresh into `.agent/sample/` each time the `generate` effect starts; (c) which passes are done is kept in `.agent/generation.json`, and a pass that was cut off runs again in a fresh session, so session recovery in `Generating` always restarts the effect; (d) a slice is judged by the files changed since the commit it started from, committed or not and new files included, less the files already changed when it started, which an earlier pass left uncommitted; (e) the manifest's names are lowercase letters, digits, and dashes, its folders are tidied (`./src/a/` is `src/a`) and must lie inside the repository and outside `.agent/`, and `dependsOn` may name only slices listed before; (f) the manifest is checked once the foundation ends, and read again by each later run of the effect; (g) the foundation, the slices, and finalize run as the role the teampack maps to `generate`, the tests pass as the one it maps to `tests`; (h) the prompts `foundation` and `slice` must use `sample_dir` and `manifest_file`, and `slice` and `folders`; (i) nothing checks that a pass committed: uncommitted work is caught where it always is, at the pull request. Tested against a stand-in agent and real git, and run for real on 2026-11-15 (sample issue 32, job `732b73d8`, pull request 33): a notes module in three slices, no slice outside its folders, a clean review, 100 percent coverage, merged in about 12 minutes for 4.10 dollars. Not seen for real: a manifest sent back, a slice sent back for its folders, a pass recovered after a crash | M3 |
| 80 | Protected paths as built (2026-11-18, safety invariant 5; built without asking, under Kristian's instruction of that day to finish the pipeline without questions). The branch's changed files against the base branch as last fetched, three dots, plus every uncommitted or new file, are matched against `protected_paths` by the human-merge rule: a prefix, ignoring case. Choices made without asking: (a) checked at three places, before each review round, before the pull request opens, and before every push after it, since a fix after the pull request opens is pushed without a review; (b) a match parks the job, naming up to five files, and no session is asked to undo it, since a person decides whether the change may stand; (c) nothing is checked during a session, so an agent can still write the file; it only never leaves the machine | M3 |
| 81 | Standards and skills reach the agent as built (2026-11-18; decided in section 7; built without asking, as 80). `src/runtime/sessions/context.ts` runs before every session. The teampack's `standards/` is copied afresh into `.agent/standards/` with a generated `INDEX.md` that lists each Markdown file by its first heading, and the skills of the role about to run, and only those, are copied afresh into `.agent/skills/`, with an index of name, description, and file path added to the end of the role's prompt. The example teampack gains `standards/code.md` and `standards/testing.md`. Choices made without asking: (a) the skills always go to `.agent/skills/` with the index in the prompt, the form section 7 gives for a harness without native skills, Claude Code included for now: a native Claude Code skills folder would sit in the repository's own `.claude/`, which the agent could commit and which a repository may already hold, so it waits until it is shown to be needed; (b) a skill file is now checked when the teampack loads: front matter with `name`, which must be its folder's, and a non-empty `description`, then instructions; (c) a teampack with no `standards/` folder is allowed and leaves none, since the prompts already say to read the index only if it exists; (d) files other than Markdown in `standards/` are copied but not indexed; (e) copying happens before every session rather than once per worktree, so a role never sees another role's skills and a resumed job sees the teampack the runtime started with | M3 |
| 82 | Notifications as built (2026-11-18; decided in section 11; built without asking, as 80). `src/runtime/notify/notify.ts` posts one JSON body to `NOTIFY_WEBHOOK_URL` for each `notify` effect the state machine already queues: parked, approval needed, handed to a person to merge, merged, cancelled. The generic format is the event itself (`source`, `about`, the job's id, name, repository, state, and reason, the pull request link, the dashboard link); the Slack format is one `text` message of the same. Choices made without asking: (a) `notify.enabled: true` without `NOTIFY_WEBHOOK_URL`, or with one that is not an http or https address, refuses to start, and a `webhook_url` written in the config is refused, as the dashboard token is; (b) nothing is posted in dry run, since the webhook is outside the machine; (c) one try with a ten-second limit, no retry, and a failure is logged and recorded in the ledger without touching the job; (d) an error never contains the webhook address; (e) the dashboard link is the dashboard's front page, since it has no page per job; (f) `doctor` shows whether notifications are on, and posts a test only with `--notify`, since doctor otherwise changes nothing. Tested against a stand-in webhook; not run against a real one | M3 |
| 83 | The automatic resume after a rate limit as built (2026-11-18; decided in section 5; built without asking, as 80). The `schedule-resume` effect that `RateLimited` already queues is now due one minute after the reset time instead of at once, and when it comes due it applies `ResumeRequested` by "rate limit lifted", the same event as the dashboard's resume button. Choices made without asking: (a) the minute's margin, so the limit has surely lifted; (b) the resume happens only while the job is still parked with the reason `rate limited until <that time>`: a job a person resumed or cancelled meanwhile, or one parked again for anything else, is left alone and the ledger says so; (c) the automatic resume gives a fresh budget, as every resume does, which settles 60(d) that way; (d) a waiting resume is no pending work for the poller, so a job a person resumed early reads its reviews as usual; (e) a job that hits the limit again parks again with a new time and a new scheduled resume, with no cap on how often, since each round waits for the account's window. Not seen for real: a session that hits a rate limit | M3 |
| 84 | The migrate session as built (2026-11-18; decided in section 6; built without asking, as 80). When the repository's migration check reports a missing migration, the stack runs the add command as before; a session of the `migrate` phase then takes over in two cases: the add command failed, or it passed and left files uncommitted. The session is told which with the new `migrate` prompt's `{{situation}}`, which the teampack must use, and finds what the command printed in `.agent/migration.log`. When it ends well the job reports `MigrationCompleted`, so the build runs again and the check is asked again, within the `migrations` cap. Choices made without asking: (a) the uncommitted case settles 55: the engineer reads what the tool wrote, looks for data loss, and commits it, so the pipeline's own git still never commits; an add line that commits its own output needs no session; (b) "uncommitted" is any change `git status` shows, untracked files included, after the add command; (c) the budget is checked before the session, as before every other; (d) a session cut off in `Migrating` is recovered by running the step again from the check, since the check knows whether the migration got there; (e) the example teampack's prompt sends the engineer to its `write-migration` skill. Tested against a stand-in agent; not run for real, since the sample repository has no database | M3 |
| 85 | The reference samples are checked (2026-11-18; built without asking, as 80). `doctor` now lists each folder under the teampack's `samples/`: it fails a folder named after a stack this runtime has no adapter for, and one the stack adapter's `detect` does not recognize, and says, without failing, when a teampack has no samples, since brownfield jobs need none. Doctor does not build a sample: it changes nothing, and a build needs an install; the list of what it does not check says so. This repository's own test suite builds and tests the example teampack's Node sample with its own TypeScript (`test/teampack/samples.test.ts`), and a first CI workflow (`.github/workflows/ci.yml`) runs the type check, the build, and the tests on every push and pull request. The workflow has not run yet: the repository is not on GitHub | M3 |
| 86 | Container isolation as built (2026-11-18; decided in section 9; built without asking, as 80). `src/runtime/executor/container.ts` is the second `Executor`: each process of a job whose repository says `isolation: container` runs in a fresh `docker run --rm --init` of the repository's image, sees only the job's worktree and the job's own home folder (`<runtime_root>/jobs/<name>/home`), each mounted at its own path, and runs as the runtime's user. Agent sessions and the repository's commands (build, test, migration, coverage) go through it; the runtime's own git, the pre-job check, and the merge it makes as the operator stay on the machine. Choices made without asking: (a) the repository names the image in a new key, `container_image`, required with `isolation: container` and refused with `host`, since every key must be written and the stack adapter supplies no default; the image must hold the toolchain and the agent tools; (b) folders are mounted at the same path inside, so every path in a prompt, a Claude Code setting, or a log means the same; (c) the environment is handed over in a file of mode 600 that is deleted after the run, never on the command line; `HOME` is the job's home folder, so a resumed session finds its earlier one; `PATH`, `TMPDIR`, and `SHELL` are left to the image; (d) the agent tool's credential must reach the container through `session_env`, such as `CLAUDE_CODE_OAUTH_TOKEN`: a keychain login on the machine does not; (e) a timeout or abort kills the container by name, since killing the CLI leaves it running; every container carries the label `agentsatwork.root=<runtime_root>`, and a start that finds interrupted sessions kills every running container with its label; (f) the container CLI runs with the runtime's own `PATH`, `HOME`, and `DOCKER_` variables, as gh does; (g) `doctor` checks, for a repository with containers, that the Docker daemon answers; (h) the pre-job check still asks the agent tool on the machine, which a container-only setup does not need; (i) no network rule: the container has Docker's default network, since the agent must reach its model provider. Tested against a stand-in Docker CLI that runs the process on the machine; not run with real Docker, whose daemon was not running here | M4 |
| 87 | The conversations as built (2026-11-18; decided in section 11; built without asking, as 80). The five scripts are under `conversations/`, written fresh from the shape of the earlier tool's interviewer, validator, and change planner with every company detail left out; `draft` and `onboard` are new. `src/conversations/` runs them: `agentsatwork draft`, `interview`, `validate`, `plan`, and `onboard` open the person's own tool through the new `interactive` method of the harness adapter, with the script as the system prompt and a first message that names the files to read and write; `agentsatwork submit <file>` checks a spec and puts it in the inbox; `agentsatwork shims <folder> --harness <id>` writes the shims. Choices made without asking: (a) every file a conversation needs is named on the command line (`--prd`, `--trd`, `--repo`, `--repo-dir`, `--out`), and one left out is named back, as is a file to write that is there already, so nothing is guessed or overwritten; (b) the tool is named with `--harness` on every conversation, since the runtime config does not name one and a conversation may run before any config exists; (c) the TRD and the change plan carry the spec's front matter, so the file the conversation writes is the spec, and the interview and the planner ask the two questions it needs, auto-merge and approval, defaulting to no and no; (d) chaining is in the CLI: `interview` runs `validate` and then offers to submit, `plan` offers to submit, `draft` offers to go on into `interview` or `plan` and asks for the paths those need; nothing is submitted without the person typing yes; (e) submitting reads the runtime config only then, and refuses a file that is not a valid spec or names a repository outside the allow list, and one whose name is already waiting in the inbox; (f) the Claude Code adapter runs `claude --append-system-prompt <script> <first message>` in the person's terminal with the person's environment and settings, so their tool asks before it writes; (g) shims are not kept in the repository: `agentsatwork shims` writes them, pointing at the scripts of the installation by their full path, as a Claude Code skill folder, a Codex prompt, or an OpenCode command; each tells the agent to take the files from its arguments and ask for the rest; (h) the scripts must never name a tool, which a test checks. Tested against a stand-in harness; not run in a real terminal, which needs a person at the keyboard | M4 |
| 88 | The .NET and JVM stack adapters as built (2026-11-18; decided in section 6; built without asking, as 80). `dotnet` recognizes a repository by a `global.json` or a solution or project file at its root; `jvm` by a `pom.xml` or a Gradle build or settings file. Both run the repository's own command lines, as every stack does, and differ from `node` only in the error lines their log trimmer looks for: compiler, MSBuild, NuGet, and `dotnet test` failures for .NET; Maven, Gradle, javac, kotlinc, and test-run failures for the JVM. The trimmer itself moved to `src/adapters/stack/trim.ts`, shared by all three, and every stack is registered once in `src/adapters/stack/stacks.ts`. A conformance suite (`test/adapters/stack/conformance.test.ts`) runs the same checks against every registered stack, each with a recorded failure line of its tools, and fails when a stack is added without its fixture. Choices made without asking: (a) one `jvm` adapter for Maven and Gradle, Java and Kotlin, since the commands are the repository's and only the log signatures differ; (b) coverage stays `lcov` or `cobertura`: coverlet writes Cobertura for .NET, and a JVM repository converts JaCoCo's report or uses a Cobertura plugin, since a JaCoCo reader is not built; (c) the example teampack still has only a Node reference sample, so a greenfield job on `dotnet` or `jvm` parks until a teampack adds one. Not run against a real .NET or JVM repository | M4 |
| 89 | The Codex harness adapter as built (2026-11-18; decided in section 6; built without asking, as 80, and checked against Codex CLI 0.160 with five short real sessions on a ChatGPT login). `src/adapters/harness/codex/` runs `codex exec --json` with the prompt on standard input and the worktree as the working folder, and resumes with `codex exec resume <thread id>`; every adapter is registered once in `src/adapters/harness/harnesses.ts`. The thread id is Codex's own: the adapter passes it on from the first event through a new `onSessionId` callback, and the runtime writes it to the session's row at once, as section 5 says, so a run the runtime dies under can be resumed. Choices made without asking: (a) the role prompt goes in as `developer_instructions` on the command line, which a real session followed, instead of a composed `AGENTS.md` (section 6 said so before): nothing is written into the worktree, and the repository's own `AGENTS.md` is read as usual; (b) the person's own Codex config and rules are ignored (`--ignore-user-config`, `--ignore-rules`), as Claude Code's settings are, and the features that reach beyond the job are turned off by name (browsers, the computer, apps, plugins, image generation, sub-agents, worktrees, hooks), with web search disabled and approvals never asked; (c) permissions are a Codex permission profile defined on the command line instead of a sandbox mode: everything may be read except the secret files, `~/.ssh`, `~/.config/gh`, and Codex's own `auth.json`, the temporary folders may be written, and a writing role also writes its worktree and the git folders a commit writes, its own folder under `.git/worktrees` and the shared `objects`, `refs`, and `logs`, since Codex keeps the root of any `.git` folder read-only and a commit failed without them; the network is off for every command, as the sandbox does by default, which is stricter than the Claude Code deny list; (d) turns are counted as each command or file change the stream shows plus each message the agent writes, since commands Codex runs through its own scripting ("code mode") reach the stream as no item at all; a session is counted a little high, never uncounted; (e) usage comes from `turn.completed`, whose `input_tokens` include the cached part; it covers the whole thread, a resumed run included, which matches how cost and tokens are booked; no cost is reported, so the `job_cost_usd` cap does not count Codex sessions and `job_tokens` is what holds them; (f) a usage limit is read from the failure's text, with "try again in" counted from the runtime's clock and "try again at" read as a local time; (g) conversations open `codex -c developer_instructions=<script> <opener>` with the person's own config. The recorded sessions are the fixtures of the tests. A real usage limit has not been seen | M4 |
| 90 | The OpenCode harness adapter and the harness conformance suite as built (2026-11-18; decided in section 6; built without asking, as 80). `src/adapters/harness/opencode/` runs `opencode run --format json --agent agentsatwork -m <provider/model>` with the prompt on standard input, and resumes with `--session <id>`. The event shape was read from the run command in the OpenCode 1.2.15 binary, since no real session could be recorded (the free models' quota was used up; see the known gaps): every line carries the session id, `step_start` and `step_finish` bracket each model call and the finish carries that call's cost and tokens, `tool_use` ends a tool call, `text` ends a text part, `error` is a session error, and a permission that would be asked is refused. OpenCode accepted the adapter's config (`opencode debug agent`), with the adapter's rules after its own defaults. Choices made without asking: (a) the agent is defined in `OPENCODE_CONFIG_CONTENT`, which wins over every config file, with the role prompt as its prompt and every permission OpenCode has set, so none is left at "ask"; reads are allowed but for the secret files, `~/.ssh`, `~/.config/gh`, and OpenCode's own `auth.json`; tools may not leave the worktree but for the temporary folders; edits are denied to a read-only role; the same shell commands are denied as for Claude Code; sub-agents, web fetch, and search are off; (b) the person's own global OpenCode config is still read, since OpenCode has no switch to ignore it and moving `XDG_CONFIG_HOME` would move other tools' config too; `.claude` folders, updates, and language-server downloads are switched off; (c) turns are model calls, counted as each starts; (d) cost and tokens of the whole session come from `opencode export <id>` after each run, since a run's stream has only its own calls; when the export fails, the run's own calls are reported, which only undercounts a resumed session; (e) OpenCode retries a usage limit without end and prints nothing on standard output meanwhile, as a real session did, so the adapter asks for error logs on standard error and ends the session at the first one that names a rate or usage limit; it parks with no reset time; (f) OpenCode put a provider key into an error text on this machine, so every line the adapter keeps or passes on, the transcript included, has what looks like a credential hidden first; (g) conversations open `opencode --agent agentsatwork-conversation --prompt <opener>` with the script as that agent's prompt. A conformance suite (`test/adapters/harness/conformance.test.ts`) runs the same checks against every registered harness: its id, that it can resume, a finished session with its answer and transcript, the same from disk, the turn cap, the timeout, the session id handed back when the tool assigns it, and the spend its capabilities promise. Not verified: a real OpenCode session's event lines, and whether its read rules match the absolute paths given | M4 |
| 91 | Postgres and several runtimes on one database, as built (2026-11-19; decided in section 8; built without asking, as 80). `database: postgres` opens Postgres through the `pg` driver, a pure JavaScript package and the one runtime dependency added, behind Kysely's own Postgres dialect; the migrations are the same, except that a numbered column is `serial` on Postgres, since Kysely writes MySQL's `auto_increment` for it, which Postgres refuses; SQLite's tables are unchanged. The tests of the store, the effects, the intake, and the poller run on both databases: `npm run test:postgres` runs them on PGlite, Postgres compiled to WebAssembly in the test process, and CI runs both. `doctor` reads a Postgres database's migrations without changing anything, and names only its host and database. Leases: every runtime has a runner id, its machine's host name and its runtime root, the same across restarts so a restarted runtime finds its jobs still its own; a job is held by the runtime that made it from the start; every scheduler pass renews the runtime's leases once half of the five minutes has run and takes any job nobody holds, or whose holder's lease ran out more than two minutes ago, in one statement, so two runtimes never both take a job; a runtime runs only the effects, polls only the pull requests and issues, recovers only the cut-off sessions, and cleans up only the ended jobs of jobs it holds. Choices made without asking: (a) the connection string is a secret, `DATABASE_URL` in the env file, and one written in the config is refused, as the webhook is; (b) leases are kept on SQLite too, where there is only ever one runtime, so both databases run the same code; no setting was added, since a new required key would make every existing config refuse; (c) a job taken over from a runtime that let its lease run out has its open sessions marked cut off and goes to session recovery on the new holder, without ending their processes, which are on the other machine; its worktree is on the other machine too, so the recovery fails and the job parks with that reason, for a person to resume once the worktree is there, or to cancel; (d) a new job is held by whichever runtime makes it: the inbox is each machine's own folder, and an issue goes to the first runtime that reads it, the unique index on the spec's hash keeping two runtimes from making two jobs of one issue; no balancing of jobs between runtimes; (e) the dashboard of any runtime shows every job and may resume or cancel any; the holder runs what follows; (f) a runtime paused by the STOP file renews its own leases and takes nothing else, so a pause longer than a lease does not hand its jobs to another runtime (found 2026-11-19 while writing the operations guide: the pause skipped the renewal). Not run against a real Postgres server: none is installed here and Docker is off; the `pg` driver itself is exercised only by the test of a database that does not answer. Two runtimes on two machines have not been run | M4 |
| 92 | Approve and decline as built (2026-11-19; decided in section 5; built without asking, as 80). Found while writing the operations guide: an attended job reached `AwaitingApproval` and nothing outside the dry-run dev endpoints could apply `Approved` or `Declined`, so outside dry run it could only be cancelled. The dashboard gains `POST /jobs/:id/approve` and `POST /jobs/:id/decline`, behind the same access token as every request, which apply the events with `by: dashboard` and answer 409 with the machine's reason when the job is not waiting; the page shows Approve and Decline on a waiting job, and asks before a decline. Choices made without asking: (a) the page does not show the diff and the planned pull request as section 5 says, since it has no page per job yet; the person looks at the branch in the worktree; (b) who pressed the button is not recorded, as for cancel and resume (59) | M4 |
| 93 | The code host's flakiness as built (2026-11-21; the six decisions of the first backlog item, in sections 5 and 6). Every call of the GitHub adapter and of the issue tracker goes through one place, `ghCommand`, and the push through the adapter's `push`; `src/adapters/forge/github/calls.ts` holds each account's `AccountCalls` (its rate limit and its count), shared by the coder's forge and tracker and kept apart for the reviewer's forge; `RateLimited`, a `ForgeError`, carries the end of the limit; the store defers an effect that meets one to that time with a ledger entry `EffectDeferred` and no attempt spent; the scheduler pass skips intake and the poller while the coder's account waits, and a round that meets the limit stops; the poller reports `ChecksFailed` only once every required check has ended; CI logs are read per job. Choices made without asking: (a) the hourly limit ends at the latest reset among the account's limits that `gh api rate_limit` shows used up, a read that costs nothing; the secondary limit names no end, so it is a minute, and so is an hourly limit whose `rate_limit` cannot be read: the account then looks again in a minute; (b) the push is held during a rate limit too and counted as a call, though git is not under the API's limit, so that "the account waits" means one thing; (c) the three calls made after paid work (the note on a fixed change request, the answers in threads, the answer's summary comment) wait out a rate limit inside their effect, which keeps its place among `max_concurrent_jobs` while it waits; every other effect gives its place back and is made again when due; (d) the dashboard's `GET /jobs` gains `waiting`, one entry per account with its limit and end, and the page says it in its status line; the log says when a wait starts and ends; (e) the count is logged every ten minutes per account, by part (`poller`, `intake`, `effect <kind>`, `counting`, and `other` for anything outside them), with what is left of the `core` and `graphql` limits; `ForgeAdapter.rateLimits` is optional, and the log says "not read" without it; (f) the passing failures are the patterns in `calls.ts`: HTTP 500, 502, 503, 504 and their names, stream errors, connection resets and refusals, a broken pipe, an unexpected or early EOF, a remote end that hung up, I/O and TLS timeouts, "Could not resolve host", git's "RPC failed", GraphQL's "something went wrong", and a push refused as "failed" or "internal server error"; the pauses are 1, 3, and 6 seconds; (g) a check counts as ended unless it says `PENDING`, `EXPECTED`, `QUEUED`, `IN_PROGRESS`, `WAITING`, or `REQUESTED`; a required check that never reports holds the fix back as it holds the approval; (h) a check that links to a job in a workflow run has that job's log read (`gh run view --job <id>`), which the code host hands out once the job has ended, while the run's other jobs may go on; a link to the run alone reads the run as before; a cancelled check's whole job log is read, since none of its steps failed; (i) the cancelled check's section of `ci-failure.log` begins with three sentences: it was cancelled, not failed; a run past its time limit may mean a hanging test, which is the fix; nothing in the log pointing at the code means there is nothing to fix for it. Tested against a stand-in `gh` and a stand-in code host; no real rate limit, server error, or cancelled check has been met | M4 |
| 94 | Parked work and answers after a park as built (2026-11-21; the three decisions of backlog items 2 and 3, in section 14). Three effect kinds: `publish-work`, which the machine adds to every entry into `NeedsHuman` of a job with no pull request, before anything else the park asks for; `remember-park`, asked for by `PersonNeeded`, the new event the fix step and the change-request step report in place of a `Fault` for the two parks only a person's answer can lift; and `take-in`, which the machine puts first on every resume. The resume guard is `resumeRefusal` in `src/runtime/park/park.ts`, which the dashboard's resume endpoint asks before it applies `ResumeRequested`; a scheduled resume after a rate limit is not guarded. Choices made without asking: (a) the checkpoint commit is made as the operator, with the session environment's git identity, as a merge commit already is, with the message "Checkpoint: unfinished work of parked job <name>" and a trailer `AgentsAtWork-Checkpoint: <job id>`; `.agent/` stays out by the clone's exclude file, nothing is forced in, and the repository's commit hooks are skipped; (b) a parked job whose change touches a protected path publishes nothing (safety invariant 5), and neither does one in the middle of a merge, on another branch, or with no commit its base lacks; each is recorded in the ledger with the reason, and none changes the job; (c) a refused or failed push is recorded and not tried again until the next park; there is no button to publish again, as decided; (d) the take-in runs only for a job whose last park published its work and that still has no pull request; a job with a pull request takes in a person's commits at the approval step, as before; a branch gone from the code host, uncommitted changes in the worktree, or a conflict park the job again with the reason and change nothing, the merge undone; (e) "what people wrote" is every comment, review text, and line comment on the pull request and every comment on the issue made after the park, less the coder's and the reviewer's accounts, accounts GitHub marks as bots, and logins ending in `[bot]`; it is put before the prompt of every fresh session of the first paid step after the resume, the reviewers included, and dropped once that step has run; a session that continues another is not given it again; (f) the guard tells a change by a person's new writing, a new commit on the job's branch as `git ls-remote` shows it, and a changed fingerprint (SHA-256) of the pull request's or the issue's title and text, kept by `remember-park`; a park whose snapshot was never taken is not guarded; when the code host cannot be read, the resume goes on and the log says why, as the earlier pipeline does, rather than locking a job behind an outage; (g) the refusal reads "nothing has changed since the job stopped, so it would stop again the same way", the park's reason, and "Write who is right" (a disagreement) or "Write what to do" (a change request) "on the pull request or on the issue, then resume the job"; (h) the issue hears of a park only once the publication has run, and its comment gains the branch's link, that whatever people write on the issue or the pull request goes to the job when it resumes, and, for the guarded parks, that it can be resumed only once someone has written; the park's notification gains the branch's link; (i) a cancelled job's published branch is kept, as a cancelled job's pull request branch already is. Tested against a stand-in code host and a real git remote on disk; no real park has published to GitHub yet | M4 |
| 95 | The page per job and the requirements in reviews as built (2026-11-21; the eleven decisions of backlog item 5, in section 14). `src/runtime/sessions/requirements.ts` reads the numbered list under the plan's Requirements heading and is asked right after the plan pass (`plan-requirements`) and after the foundation pass (`foundation-requirements`); the review reads the list again before each round and gives it to every reviewer as `{{requirements}}`, which the review prompt must use; the verdict's `requirements` is checked in `verdict.ts`. The page is `/dashboard/jobs/<id>`, served from `job-page.ts`, over `GET /jobs/<id>` (now with the rounds, the findings, and the pull request), `GET /jobs/<id>/diff?round=<n>|now`, and `GET /jobs/<id>/sessions/<n>/transcript`; each harness adapter gains `view`, which turns its transcript into steps and the context of each call, and every adapter writes its transcript through `redactLine`. Choices made without asking: (a) every reviewer, not only the first, reports on every requirement, so with several reviewers each says its own word and the page shows them side by side; (b) the reviewer's own items are numbered `S1`, `S2`, and so on and need the spec's words as their text; (c) the statuses are `done`, `missing`, and `deferred`, which is a requirement the spec itself puts off, and needs a note saying where; (d) each round's list and every reviewer's word on it are kept in the review's ledger entry (`plan` and `requirements`), not in a table of their own; (e) a job already past its plan step before this was built, whose plan has no readable list, parks at its next review with the reason, since the reviewer never makes up the list; (f) "Now" shows the files the agent made and has not committed by name only, since `git diff` does not show their content; (g) a diff is cut at 2 MB, and the page says so; (h) the base branch the diff is taken against is read from the repo config pinned in the job's folder, archived or not, and only its `base_branch`, because a config pinned long ago fails today's full check; (i) when the model's limit is more than four times the session's peak, the chart is scaled to the peak and says the limit is far above it, since a 1,000,000-token limit flattens every bar; (j) credentials are hidden in every string of a transcript line read as JSON, and a line with nothing to hide is written byte for byte as it came; (k) sessions are numbered from 1 in the transcript address, in the order the job ran them; (l) the page asks for the job again every 3 seconds while it is open (the job list, which reads less, every 2). OpenCode's steps are read from its code, as its context is, and not from a real session; Codex has no context per call, and the page says so. Tested against stand-in harnesses and git repositories on disk, and looked at in a browser over a copy of the runtime's database with two real jobs | M4 |
| 96 | The park triage as built (2026-11-21; the nine decisions of backlog item 4, in section 14). A new effect kind, `triage`, which the machine puts before the park's notification on every entry into `NeedsHuman` that does not schedule its own resume; `src/runtime/park/triage.ts` runs the session, checks the answer's shape, and lays it out as Markdown or Slack text; `src/runtime/park/actions.ts` is the runtime's list of what a person can do with a parked job, given to the prompt as `{{person_actions}}`, with a test that holds it to `transition()`; `src/runtime/park/told.ts` reads the last park's explanation from the ledger for the notification, the issue's comment, and the job's page. Each harness gains `SessionRequest.web`, which only the triage sets: Claude Code allows `WebFetch` and `WebSearch`, Codex sets `web_search="live"`, and OpenCode allows `webfetch` and `websearch`. Choices made without asking: (a) the bug report draft goes away with the kinds; (b) the triage runs in the job's worktree, or in `jobs/<name>/triage` when there is none, with the job's transcripts (every file in its `logs` folder) copied to `.agent/transcripts` and removed afterwards; (c) the prompt is given the last 80 ledger entries, one line each, and each earlier session's cost, tokens, turns, and transcript name, with the final words of the last two, all cut at 4,000 characters; (d) the headline is at most 160 characters on one line, the summary at most 1,200, and there are at most 12 steps; a single option is refused, since an option needs another to be one; commands are one line each, and links must be http or https; (e) the job's page shows links only when they are https; (f) the issue's address is built as `https://github.com/<repo>/issues/<n>`, as the only tracker is GitHub's; (g) the worker is always given the dashboard's address, so the steps can link the job's page; (h) a triage whose job is no longer parked when it starts is skipped, and so is the park's notification, so a person who resumed or cancelled in the meantime is not told of a park that is over; (i) a usage limit met by the triage itself is a failed triage, told with the raw reason, and does not park the job again; (j) a route that names `triage` is refused, since the triage explains a park and not a change; (k) the triage runs in dry run, as every session does, while the notification and the issue comment are still skipped there, so in dry run it shows only on the job's page; (l) the example teampack gives the triage to its reviewer role. Not verified: whether a real Codex accepts `web_search="live"`, and whether Codex can fetch a page at all, since its config names search only. Tested against stand-in harnesses; no real park has been explained by a real agent yet | M4 |
| 97 | The inbox dropped as built (2026-11-21; the three decisions in section 2). `src/runtime/intake/inbox.ts` is gone, the runtime makes no `inbox/` folder, and `tracker: { kind: github }` is required in the runtime config. `submit` and the conversations' offer to submit file the spec as an issue through `submitSpec` in `src/conversations/conversations.ts`. Choices made without asking: (a) `tracker.enabled` is refused with a sentence saying why and what to write, rather than accepted when true, so a config says nothing that has no effect; every existing config, Kristian's included, must change that line; (b) `submit` reads only `repos` and `forge.coder` from the runtime config, found as `start` finds it, and never the env file, so a person's machine needs a copy of the config file and no secrets; (c) the issue is filed with `gh issue create --repo <repo> --title <title> --assignee <coder> --body-file -` in the person's own environment; its text is a ```yaml block with `flow`, `auto_merge`, and `approval`, a blank line, and the spec's text, which intake reads back as the same spec (a test holds it); (d) a spec file that writes `author` or `tracker_ref` is refused, since intake refuses a block that writes them; (e) `submit` files outside and inside dry run alike, since it is the person's own act and not the runtime's; (f) an `inbox/` folder left from before is not removed; the runtime logs at each start the specs still in it, to be filed with `submit`; (g) jobs made from the inbox before stay as they are, with no issue, and every part of the runtime still handles a job without one; (h) a test runtime with no coder token and no stand-in tracker reads no issues, as before. Not run against GitHub: no issue has been filed by `submit` for real | M4 |
| 98 | The checks after a merge as built (2026-11-21; the ten decisions of backlog item 6, in section 14). Three effect kinds the machine adds on entry into `Merged`, after the cleanup and the merged notification: `follow-base-ci`, `flaky-tests`, and `slow-tests`, none of them work kinds, so they run on the ended job and never change it. The reasoning is in `src/runtime/postmerge/postmerge.ts`, the reads in the optional `ForgeAdapter.ci`, the filing in the optional `TrackerAdapter.createIssue`, the test names in each stack adapter's `failedTests` over the readers in `src/adapters/stack/failed-tests.ts`, and the filed issues in the table `filed_issues`. A check that must wait throws `NotYet`, which defers its effect without spending an attempt. Choices made without asking: (a) the numbers: the base branch's CI is followed for two hours after the merge and looked at again every minute; the CI run that contains the merge is looked for among the base branch's push runs from 30 minutes before the merge on, and with none within 15 minutes there is nothing to follow, as in the earlier pipeline; the slow check waits for the push runs of the merge commit itself, and with no run at all 30 minutes after the merge the base branch runs no CI on a push; merge queue runs are looked for over the last 7 days; a log naming more than 5 tests is the runner machine's, as in the earlier pipeline; a step's usual time is the median of at most 10 earlier timings from at most 40 runs of the same workflow and job name on the base branch and in the merge queue, newest first, with fewer than 3 meaning the ceiling alone; (b) the base branch's CI settles at the first commit that contains the merge, once every push run of that commit has ended: red when any of its CI jobs failed, cancelled when every run was, green otherwise; later runs are not followed; (c) a flaky test is a CI job that failed in one attempt and passed in a later one of the same run, or failed in one merge queue run of the pull request and passed in a later one with no commit of the pull request made between; re-runs after the merge are not seen, and the flaky check never waits, since the pull request's CI ended before the merge; (d) the readers' patterns are those in `failed-tests.ts`, each test kept once with what the runner printed after it, up to the next failed test or 80 lines; a failed log that cannot be read is listed in the outcome and the check goes on; (e) a filed issue's scope is the test's name, or `<workflow> / <job>` for a slow step; the same check and scope with its earlier issue still open gets a comment there instead of a new issue, and one closed gets a new issue; (f) the coder's account is the first of the pipeline's two logins, as `forge.coder` names it; (g) in dry run nothing is filed and nobody is told of a red base branch; the ledger says what would have been; (h) the ledger gets one entry when a check ends, and none per wait; (i) two jobs merged at the same moment that find the same flaky test may each file it, since nothing locks the filing across jobs; (j) the job list has no column for the checks; the job's page shows each check's outcome as a row under the merge, with links to the CI jobs and the issues, and a check that could not run or gave up is shown as failed; (k) the checks are timed by the store's clock, which stamped the merge time the effect carries; (l) a code host without `ci` or a tracker without `createIssue` makes the checks say they skipped; (m) the repo config pinned in the job's folder, archived by then, is read in full, and one that no longer reads fails the check with the reason; (n) `doctor` says, as a passing line, whether the slow-suite check is on and which step it times; (o) the issue's title names the test or the step, its body begins with the fixed YAML block and holds the facts and the rules inside a fence longer than any backticks in them. Tested against a stand-in CI and a stand-in tracker; no real CI run has been read, and no issue filed, on GitHub | M4 |
| 99 | Follow-ups of unfixed findings as built (2026-11-21; the six decisions of backlog item 7, in section 14). The `findings` table gains `follow_up` (`filing`, `filed`, or `dismissed`), its time, and the issue's number and address (migration `0017_finding_follow_ups`); the dashboard's endpoints `POST /jobs/<id>/findings/<finding>/file`, `/dismiss`, and `/undismiss` take the decisions, `GET /jobs` counts what waits per merged job, and the job's page lists the findings with their buttons; the issue's text is `followUpIssue` in `src/runtime/followup/followup.ts`, filed through the tracker's `createIssue` with the coder as assignee. Choices made without asking: (a) "unfixed" is a finding still open, or one the engineer declined, whatever its status, so a finding the reviewer resolved without an answer counts as fixed; (b) the issue is filed by the dashboard's request itself, with the coder's token, not through an effect, since the job has ended and the person waits for the answer; it is not written to the job's ledger, only to the finding's row and the log; (c) two clicks file one issue: the decision is taken in the database before the issue is filed, and a filing a stopped runtime left over counts as undecided again after ten minutes; a refused issue undoes the decision and answers 502 with GitHub's reason; (d) in dry run filing is refused with the reason, while dismissing works; (e) the note is at most 4,000 characters, and goes into the issue as written, after the finding; the finding's text and the engineer's reason are fenced; (f) the issue's title is "Follow up: " and the finding's title, and its text tells the engineer to check first that the problem is still there, since the line may have moved, and to change nothing when it is gone; (g) a filed finding stays filed whatever becomes of its issue, and cannot be dismissed; (h) the count is in the job list's Reason column, which a merged job does not otherwise use, and includes merged jobs from before this was built; (i) the file button asks the browser to confirm, saying a job starts and spends money; a refusal is left on the page with the note; (j) the section is drawn again only when a decision changes, so the refresh every three seconds does not wipe a note being written; (k) the follow-up job is a job like any other, and its own unfixed findings get buttons in turn. Tested against a stand-in tracker, and looked at in a browser over a throwaway dashboard with a merged job; no issue has been filed on GitHub | M4 |
| 100 | Sub-issues, "blocked by", and attachments as built (2026-11-22; the seven decisions of backlog item 8, in section 14). Intake in `src/runtime/intake/issues.ts` asks each assigned issue without a job for its sub-issues; the tracker gains `subIssues`, `blockedBy`, `assign`, `attachments`, and `download`; the GitHub adapter reads the REST API's `sub_issues` and `dependencies/blocked_by` lists, and downloads in `src/adapters/tracker/github/attachments.ts`; the runtime config gains the required `attachments` block (`max_files`, `max_total_mb`, `kinds`); refused sub-issues are kept in the table `refused_issues` (migration `0018_refused_issues`). Choices made without asking: (a) a sub-issue of an assigned parent is taken only through the parent, never alone, even when it is assigned to the coder itself; a sub-issue assigned to the coder whose parent is not is taken as an issue of its own, without the parent's text; (b) a sub-issue in another repository than the parent's, and one with sub-issues of its own, is not taken, and the log says so once per runtime; repositories are matched without regard to case; (c) the parent is closed only when every sub-issue is closed, those in other repositories included, so an open one elsewhere keeps it open; in dry run the close is logged every round; (d) a refused sub-issue is remembered until it becomes a job, and is taken again only once the coder is assigned to it, as is one whose job ended with the sub-issue still open, such as a cancel; the coder is taken off a refused sub-issue only when it was on it; in dry run a refusal is not remembered, so it is logged every round, as an issue of its own is; (e) "blocked by" holds back every issue, not only sub-issues, and counts blockers wherever they live; the wait is logged once per set of open blockers; (f) the attachments are the links in the issue's text to `github.com/user-attachments/files/` (named as uploaded) and `github.com/user-attachments/assets/` (an image, named by its id and the extension of its rendered address, else of the type GitHub serves it as), each once, in the order they appear; other links and comments are not read; (g) a file is fetched with the coder's token, sent to github.com only, redirects followed one by one, at most five, https only, two minutes at most; an image is fetched without the token from the `src` of its `<img>` in GitHub's rendering of the issue (`body_html`), which in a private repository is a signed address on private-user-images.githubusercontent.com holding the image's id, read again once when that address answers 403; an image the rendering does not show, and an answer 404 or 410, refuse the issue as gone; any other failure may pass, so the issue is left for the next round and the log says so each round; (h) the limits hold for everything the job takes along, a sub-issue's and its parent's attachments together: the count is checked before any download, a kind not listed is refused before downloading when the name shows it, a size as the bytes arrive, and the total in the order the files were found; (i) a file is kept under a name without folders, control or reserved characters, or leading dots, at most 120 characters, two names alike but for case told apart by " (2)"; the files are kept in `jobs/<name>/attachments/` before the spec is filed, copied fresh into the worktree's `.agent/attachments/` before every session but the park's triage, and listed in an "Attachments" section at the end of the spec, which says their content has the same standing as the issue's text; (j) a sibling is "being built" while its newest job has not ended, and one in another repository shows only whether it is open; (k) the example config takes png, jpg, jpeg, gif, webp, md, txt, csv, json, yaml, yml, xml, html, log, and sql up to 10 MB each, pdf up to 20 MB, at most 10 files and 50 MB together; (l) each intake round makes one call per assigned issue without a job for its sub-issues, one per sub-issue not yet taken to see whether it has its own, one per issue about to be taken for its blockers, one for the attachment list, and one more per image downloaded. Tested against a stand-in tracker and stand-in downloads; no sub-issue, blocker, or attachment has been read from GitHub, and that a signed image address holds the image's id is from GitHub's pages, not a real issue | M4 |
| 101 | The pull request's description kept current as built (2026-11-22; the four decisions of backlog item 9, in section 14). A new effect, `describe-pull-request`, follows the push of every round after the pull request opened and every review round once it is open; `pullRequestText` in `src/runtime/pull-request/text.ts` wraps the runtime's part in the markers and adds "After the pull request opened" from `workAfterOpening` in `after-opening.ts`, which reads the ledger; the forge gains `editPullRequest`; `pull_requests` keeps the title and part last written and when the updates stopped (migration `0019_description_written`). Choices made without asking: (a) a round is listed once its push is out, a person's questions once they are answered; a round still under way, or one that ended with no push, is not listed, and rounds before the opening never are; (b) a change request's line says the changes were made, without counting them, since the engineer's answer gives a note and no count; questions give the number of replies posted; (c) people are named without an @, so a rewrite does not notify them again; (d) parts are compared with line ends made `\n` and the ends trimmed, since GitHub's editor saves a description with `\r\n` when only the text around the part was edited; (e) the title is compared as it is, and is rewritten only while it is still what the runtime last wrote; the spec's title never changes, so in practice the title is never rewritten; (f) a pull request opened before this was built has no markers and nothing kept to compare with, so its description is left as it is, with no comment; (g) the stop's comment gives the last version, markers included, in a fence longer than any backticks in it; it is said once, and again only after the updates took up and stopped once more; (h) a refusal of the code host is logged and the round is not tried again, since the next round rewrites anyway; a rate limit defers the effect as for any other; (i) in dry run nothing is read or written, since no pull request exists; (j) the effect is a work kind, skipped for a parked or ended job; (k) the job's page shows each rewrite as a row, a stop or a refusal open and marked as failed. Tested against a stand-in code host; no description has been edited on GitHub | M4 |
| 102 | The example teampack's prompts on tests as built (2026-11-22; the eight decisions of backlog item 10, in section 14). The spec has no `type`: `parseSpec` requires `title`, `repo`, `flow`, `auto_merge`, and `approval`, and the first migration has no `type` column. The engineer writes its account to `.agent/pull-request.md`, read by `src/runtime/pull-request/engineer.ts`; `.agentsatwork.yml` gains the required `commands.whole_suite_in_session`; the teampack gains `prompts/test_runs/scoped.md` and `prompts/test_runs/whole_suite.md`, and the new `{{test_runs}}` placeholder fills the chosen one into the engineer's prompts. Choices made without asking: (a) the file is `.agent/pull-request.md`, kept out of the commits like the rest of `.agent/`, and its headings `Summary` and `Test plan` may be at any level and in any case; a section runs to the next heading of the same or a higher level; (b) the file is checked at the start of the build gate, since the gate follows every session that changes code, greenfield and recovery included; when it cannot be read, the last stored session is resumed once under the label `<label>-account`; a fault, not a park for a person, follows when that session is not the engineer's, has no session id, cannot be resumed, fails (a usage limit included), or leaves the file unreadable again; (c) the description's sections are headed "The engineer's summary" and "The engineer's test plan" and come after "What was asked"; a description built while the file cannot be read parks the job as stuck with the reason; (d) the two test-run texts may hold no placeholder; (e) `{{test_runs}}` is required in implement, build_repair, fix_findings, fix_ci, resolve_conflict, and address_review; greenfield's passes and the test engineer's prompts are not given it, and greenfield's finalize prompt writes the account; (f) both texts tell the engineer never to start two test or build runs at once; (g) the reviewer checks the account against the diff and the commits, runs only the scoped tests that back a finding, and a bug fix's missing red run is a High finding; (h) the sample repository sets `whole_suite_in_session: true`, since its suite takes seconds; (i) existing databases are deleted and made again, as decided, so no migration and no check for an old `type` column exist. Tested against stand-in sessions; no real engineer has written the account yet | M4 |
| 103 | The branch kept up to date with the base as built (2026-11-22; the five decisions on bringing the base in and the two on conflicts, in section 15). The `open-pull-request` step fetches and, when the base moved, rebases the branch on it before pushing (`updateBeforePush` in `src/runtime/effects/handlers.ts`, `rebaseOnto` and its helpers in `src/runtime/worktree/merge.ts`); a clean rebase reports the new event `BaseRebased` and sets the job's new `rebased` mark (migration `0020_rebased`), under which a passing gate and migration check lead from `Migrating` back to `OpeningPullRequest`, which then pushes without fetching; every `fix_ci` session starts with the base merged in (`mergedForFix`); the forge's `push` takes an optional lease (`--force-with-lease`), and safety invariant 4 names that one exception. Choices made without asking: (a) one conflict session settles every stop of the rebase, running `git rebase --continue` itself as the new required teampack prompt `resolve_rebase_conflict.md` tells it, and counts once toward the cap; a stop with nothing left to resolve is carried on with by the pipeline; a session that leaves a conflict or abandons the rebase parks the job with no second try, as for a merge; (b) the push step undoes a rebase that stopped and reports `ConflictDetected`; the conflict step fetches again and starts the rebase over, so it can be restarted from what is on disk; (c) a clean rebase, and a clean merge before a CI fix, carry the review over: the reviewed commit moves to the new head only when it was at the old one (`baseTakenIn` in the job store), so the review after the pull request opens sees only the engineer's later commits; (d) the coverage gate does not run again after a clean rebase; a build repair or a migration written after a rebase clears the mark, so review runs; (e) the lease is held to where the job's branch stood on the code host when the rebase was made, as `BaseRebased` records it, never the clone's view of it at push time, which another job's fetch may have moved; with no branch there, the lease says it must not exist; (f) commits a person pushed to the published branch are taken in at the update by a fast forward or a merge, reported as the new event `BranchTakenIn`, then built and reviewed, and the update runs again; a conflict there parks the job; (g) in dry run the fetch, the take-in, and the rebase run locally as in a real run, and nothing is pushed; (h) the rebase makes the commits again as the operator, authors kept, with no editor, and flattens merge commits on the branch such as a checkpoint's take-in; (i) the merge before a CI fix runs before the CI log is collected; when it conflicts, the CI fix already counted, the conflict is settled, built, and pushed, and the checks run again, so a fix follows only if they are still red; the teampack's `fix_ci.md` tells the engineer the base was merged in; (j) a parked job publishes nothing while a rebase is under way. Tested against stand-in sessions and a real git remote on disk; no real job has rebased yet | M4 |
| 104 | A base branch that is itself red, as built (2026-11-22; the seven decisions in section 15). A red required check now moves the job from the open pull request's states to the new state `CheckingBase`, with no attempt spent, where the new effect `check-base` reads the base's CI and reports `BaseRed` or `BaseNotRed`; `BaseNotRed` starts the CI fix as before and counts against `ci_fixes`; `BaseRed` moves to the new state `WaitingOnBase`, where the effect `watch-base` looks each minute and reports `BaseFixed`, which moves back to `AwaitingCi` with the effect `take-in-base`. The reading and judging is in `src/runtime/pull-request/red-base.ts`; the table `red_bases` (migration `0021_red_bases`) keeps one open record per red CI job of a base branch; the notification gains `base-red` and `base-fixed`; the teampack's `fix_ci.md` gains the required placeholder `also_on_base` and the value `base_branch`. Choices made without asking: (a) the base commit the branch contains is the merge base of the pull request's head and the base branch in the clone, after a fetch; GitHub runs a pull request's checks on its merge with the newest base, so the base compared may be older than the one CI tested; a miss costs at most one CI fix, since that fix merges the base in first and the next red round compares again; a head the clone does not have after the fetch goes to the CI fix; (b) the base's runs are its push runs of that commit; while any of them is still going the job looks again each minute with no attempt spent; a run that succeeded or was cancelled is passed over, and in the rest each job that failed or timed out is read; (c) tests are matched by the exact name the stack adapter's reader gives; a red check with no log, or whose log names no test, prevents any comparison; a cancelled check is compared like a failed one; (d) the base counts as fixed when, for each of its CI jobs that failed the job's tests, the newest ended push run of that workflow on a commit after the red one, by the code host's ancestry, has a job of the same name that succeeded; a cancelled run is passed over, a run again of the red commit is never a fix, and only the base's 50 newest push runs are read; (e) a code host that cannot be read while the job waits is waited out like the base, each minute, so a long wait uses no attempts; a rate limit defers as for any effect; there is no limit on the wait; (f) one record is open per repository, base branch, workflow, and CI job name; the first job to wait on it opens it and tells the team, later jobs are added to it, and the first job whose look finds it passed closes it and tells the team, naming every job that waited; a job that finds it already closed goes on without telling; nothing is told in dry run or when notifications are off, and a failed notification is logged and changes nothing; (g) the job's reason says what it waits on, with the base's failed CI job and its link, and shows on the dashboard; it is cleared when the job goes on, and a park while waiting sets its own; (h) while the job waits, the poller reads no reviews and no conflicts, since the watch is a pending effect; they are read once it is back in `AwaitingCi`; a merge or close of the pull request still ends the job, and the auto-merge label is still tracked; (i) the fixed base is merged in, never rebased since the pull request is open, committed as the operator and pushed; a conflict goes to the conflict session and counts toward `conflict_resolutions`; when the base was already in, nothing is pushed; the description lists it as the base merged in; (j) the time taken off the hours is the time in `CheckingBase` and `WaitingOnBase` since the budget start, from the ledger, so the wait for the base's run to end counts as waiting too; (k) `ci-failure.log` gains a second line listing the tests that fail on the base too, which the prompt reads back; with none, the prompt says "(none)"; (l) a code host without CI reads goes to the CI fix as before. Tested against a stand-in CI and a real git remote on disk; no real base branch has been red under a job yet | M4 |
| 105 | The proof that a job's tests prove its change, as built (2026-11-23; the seven decisions in section 15). The new state `ProvingTests` follows review and the coverage gate before the first push (`afterReview` now leads there, and `afterProof` to approval or the pull request), and a passing build gate once the pull request is open; its entry effect `prove` reports `ProofSettled` (proven, cannot tell, or nothing to check), which goes on to the first push or pushes the round, or `NotProven`, which starts a `fix_proof` session within the new cap `proof_fixes` and parks once it is spent; the session's `ProofFixCompleted` goes to the build gate. The parts with no git are in `src/runtime/proof/proof.ts`, the handler is `prove` in `src/runtime/effects/handlers.ts`; `.agentsatwork.yml` gains the required `commands.test_files`, which must hold `{files}`, and the required `test_paths`, a non-empty list of patterns; the teampack gains the required phase `fix_proof`, its prompt `prompts/phases/fix_proof.md` with the required placeholders `test_files` and `test_runs`, and the cap; migration `0022_proved_head` adds the job's `proved_head` and the counter. Choices made without asking: (a) the setting names are `test_files` under `commands`, beside the other commands, and `test_paths` at the top level, beside the other path lists; a pattern is matched by Node's `path.matchesGlob` against the path from the repository root; (b) before the first push the round starts at the merge base of the base branch and the head, so it is everything since the base; after, it starts at `proved_head`, which is set at the first push and every later push (`roundPushed`, also in dry run) and moved over a clean merge of the base by `baseTakenIn`, as the reviewed commit is; a pull request opened before migration 0022, a head that no longer builds on `proved_head`, and a base that came in by a merge whose conflict was settled by hand, or by any path that does not move `proved_head`, all give "cannot tell"; a person's commits in a round count as the round's change; (c) the round's changes are `git diff --name-status --no-renames` from its start to the head; a deleted test is not run; a round with no test left to run, or with no code changed, has nothing to check; (d) the copy is a detached `git worktree` of the job's head in the job's folder, `jobs/<name>/proof`, removed after every proof and before the next, whatever an earlier one left; in it an added code file is deleted and every other is checked out as it was at the round's start; with `isolation: container` the copy is mounted in place of the worktree; (e) the build runs in the copy with the repository's build command, and the tests with `test_files`, the files quoted one shell word each; the failed tests are named by the stack adapter's reader, so Node's own runner, which names a file that fails to load as its test, can count a file that cannot load as proof when the build passed; (f) a round that is not proven leaves `.agent/proof-failure.log`, whose first two lines list the tests and the code as JSON and the rest is the trimmed output, which the prompt reads back; a session that commits nothing is proved again and spends a fix; (g) each settled round is kept in `jobs/<name>/proof.json`: before the first push the latest replaces the others, since the work up to the push is one round, and after it each round is added; the description gains a "Proof" section after "Coverage", one line per round, naming at most five failed tests; a round that is not proven never reaches it, since it goes back to the engineer first; (h) after the pull request opens, a `fix_proof` session's commits are built and proved again, and reviewed before approval as any commit since the last review is; (i) a base merged in after the base was fixed (`take-in-base`) is pushed with no proof, since it holds only the base, and `proved_head` moves to it; (j) a flaky test can read as proof or as not proven, and nothing tells it apart; (k) `doctor` does not check that the patterns match files, though decision 2 said it could: it reads the repository through the code host's file reads and does not list the files, and a new repository may have no tests yet; this is open for Kristian to decide; (l) a fix_proof session cut off by a crash is recovered like any other session, from the failure file. Tested against stand-in sessions, shell-script tests, and a real git remote on disk; no real job has been proved yet | M4 |
| 106 | People and their logins in the runtime, as built (2026-11-26; setup decisions 4 to 7 and 12, in section 13). The runtime config gains the required `runtime_user` and `people` (each entry `email` and `github`); a person's logins sit in `<folder of secrets_file>/people/<email in lower case>/<harness id>/`, folders mode 700 and files 600, and `installed.json` there says when each was installed. Each harness adapter gains `login`: a `token` login (Claude Code: the file `token`, handed to sessions as `CLAUDE_CODE_OAUTH_TOKEN`, renewed after 335 days) or a `tool` login (Codex: `codex login --device-auth` with `CODEX_HOME` as the folder; OpenCode: `opencode auth login` with `XDG_DATA_HOME` as the folder). Jobs gain `person`, the email in lower case, fixed when intake takes the issue (migration `0023_job_person`); every session of the job runs on that person's login to its tool (`personsSessionEnv` in `src/runtime/people/people.ts`). Choices made without asking: (a) the people folder sits beside the secrets file, so the two secrets of the runtime live together, and both are on every session's deny list, its own person's folder included; Claude Code and OpenCode deny the folder and everything under it, Codex its profile's paths; (b) `runtime_user` must be a Linux account name, at most 32 characters; `start`, `doctor`, and `people` refuse another account and print `sudo -iu <name>` and the `useradd` line; (c) an email and a GitHub login are each listed once, compared without regard to case, and neither pipeline account may be a person; (d) `session_env` may not list `CLAUDE_CODE_OAUTH_TOKEN`, `CODEX_HOME`, or `XDG_DATA_HOME`, which would hand everyone the same login; (e) `start` refuses an empty people list, since every issue would be refused; (f) intake finds the person by the issue author's GitHub login; an issue by an author not listed, or by a person with no login to a tool the teampack uses, is refused with a comment that names neither an email nor a folder; (g) an issue the coder filed runs on the person of the job it came from, found in `filed_issues`, then in the findings' follow-up issues; an issue with no such record waits, logged once, and one whose person is no longer listed is refused; (h) a job without a person (made before this, or by hand) and a person whose login has gone both park the job at its next session with the reason and the command to run, as a stuck job parks; (i) with `isolation: container` the person's own folder, and no other, is mounted into the container. Tested against stand-in harnesses and trackers | M4 |
| 107 | `agentsatwork people add` as built (2026-11-26; setup decision 8). `src/runtime/people/add.ts` asks for a new person's GitHub login, then installs a login to each tool the teampack's roles use, tries each with a session of one turn (`tryLogin`), and only then writes the person's line into `people`. Choices made without asking: (a) the session of one turn asks for the word "ready", read-only, in an empty folder of its own, with the model of the first role that uses the tool and three minutes at most; it sees `session_env` and no gh or git login, as a job's session does; any answer that is not an error counts as working, since Claude Code says it is logged in with any token at all (tried with claude 2.1.325); (b) a new login is made in a folder beside the old one (`<tool>.new`), tried there, and only then put in its place, so a failed renewal leaves the person's jobs running on the old one; (c) for a listed person, each installed login is tried first and kept unless the operator says to replace it; the question defaults to replacing a login that fails and keeping one that works; (d) the token is read without being shown, from a terminal only; a Codex or OpenCode login runs the tool's own command in the operator's terminal, whose link and code the operator sends to the person; (e) the line is written as a flow map into the list, comments of the file kept, and an empty `people: []` becomes a block list; (f) the command runs as `runtime_user` only. Tested against stand-in harnesses; no real token has been installed by it | M4 |
| 108 | The daily look at the logins as built (2026-11-26; setup decision 13). `src/runtime/people/health.ts` tells three findings apart: no login in the person's folder ("missing"), a login a session of one turn fails on ("failed", most likely expired or revoked), and a token past its tool's `renewAfterDays` ("ageing"); `doctor` and the runtime use the same lines. The notifier gains a second kind of notification, `logins`, with one line per finding, its email, and the command to run. Choices made without asking: (a) the runtime looks every ten minutes whether a day has passed since the last round, kept with its findings in `people/checked.json` (mode 600), so a restart does not look again and the dashboard can show the findings; (b) the round runs in the background of the scheduler, one at a time, and a stop waits for it; it is skipped while the STOP file is there, and in a runtime handed stand-in effects (tests); (c) one notification a day lists every finding, sent again each day until it is done, as the earlier pipeline does; nothing is posted when nothing needs doing; in dry run nothing is posted at all, as for a job's notifications, and the log says what was found; (d) the age is counted from the install date `people add` records; a token placed by hand has no date and no age line; a tool's own login renews itself and has none either; (e) `doctor` runs the session of one turn itself for each person and tool whose tool does not already refuse the login, so it spends one small session per person and tool on their own subscription, and records nothing; (f) a failed session's own words follow the finding, since an outage of the tool's service fails the same way as a revoked login. Tested against stand-in harnesses and a stand-in webhook | M4 |
| 109 | The People page as built (2026-11-26; setup decision 14). `GET /people` and the page `/dashboard/people` show one row per person on the list, then anyone whose jobs ran and who is no longer listed, then the jobs that name nobody; each window (today, the last 7 days, the last 30) gives the jobs and sessions with a run started in it, their tokens, turns, and estimated cost, from `JobStore.spendByPerson`; the job page names whose logins run the job. Choices made without asking: (a) today starts at midnight on the runtime's clock, not the reader's; (b) a session begun before a window counts only for its part inside it, as a job's budget counts after a resume (`spendSince`); (c) each listed person's row shows what the last daily look found for each tool, problems in red; (d) the main page links the People page above the job list; the page reads `/people` every ten seconds. Tested against the store and the endpoint; the page was not looked at in a browser | M4 |
| 110 | `agentsatwork setup` and `docs/getting-started.md` as built (2026-11-26; setup decisions 1 to 18). `src/runtime/setup/setup.ts` runs thirteen steps from the top on every run: the account, the programs, the places and the settings with a working value, the teampack, the agent tools, the playground, the coder, the reviewer, the repository config, the playground's settings on GitHub, the first person, every check of doctor, and the service; then it prints the SSH tunnel and how to open the first issue. Its state is the files it writes, read loosely while settings are missing and through the strict reader once all are written. Choices made without asking: (a) the config is the one `start` would read, `agentsatwork.yaml` in the working folder or `--config`; setup writes the settings that have a working value without asking (secrets file `env` and runtime root `state` beside the config, SQLite, dry run on, one job at a time, `PATH` and `HOME` for builds and sessions, the dashboard on `127.0.0.1:5199`, notifications and telemetry off, the attachment kinds of images, PDF, and text); (b) on another account than the one named, setup prints the lines and writes nothing; (c) the teampack is a copy of the example teampack in `teampack/` beside the config; (d) the playground is the first repository on the allow list; (e) the token link asks for 366 days, the longest GitHub allows, the playground's owner, and the permissions of docs/operations.md (coder: contents, pull requests, and issues write; actions, checks, and statuses read; reviewer: contents read, pull requests write); GitHub's link cannot choose the repositories, so setup says to choose the playground; whether GitHub's page takes `checks` from a link is not verified; (f) a token of the wrong account, a refused token, or one without access asks for a new one at once; a token waiting for an organization's approval stops setup, since only the owner can let it in; (g) setup writes nothing to GitHub: a missing `.agentsatwork.yml` is proposed from a shallow clone, with the stack each adapter detects and the build and test commands for the person to confirm (a Node project's test runner read from its package.json; .NET and JVM have no file runner to propose), written to `proposed.agentsatwork.yml` beside the config, asked once, for the person to commit; the proposal requires approval before each first push, protects `.github/workflows/`, uses the label `auto-merge`, and has migrations and coverage off; (h) the install pages are a table in setup, each checked to answer on 2026-11-26; (i) the service file is written to the account's home folder with the absolute paths of Node and the command's script, `PATH` and `HOME` of setup's own environment, a restart on failure, and fifteen minutes to stop, since a stop waits for the sessions under way; setup asks the person to press Enter once the sudo lines ran, then checks `systemctl is-active` and the dashboard's health check for thirty seconds; a machine with no systemd stops setup there; (j) getting-started puts the command in `~/.local/bin` with a user npm prefix, since the account cannot write the system's npm folder. Tested against a stand-in code host, harness, and systemd, with a real git clone on disk; not run on a real server. Since 2026-11-28 the steps are twelve, in a new order (assumption 111) | M4 |
| 111 | Setup decision 19 as built (2026-11-28), after Kristian's first trial on a Hetzner server (Ubuntu 26.04). The steps are now twelve, in this order: the account, the places, the teampack, the programs, then the playground and the rest as before; the teampack comes before the programs so the program check knows the team's agent tool, and the places come before both since the tool check uses `session_env`. Choices made without asking: (a) the separate agent tool step is folded into the program step, which checks Node, git, gh, and every tool the teampack's roles use, reading the teampack as it stands on every run, and names every missing one in one stop; decision 19's "the step that checks the agent tools stays" is met by that recheck on every run; (b) the tool question offers the harness adapters this version has, suggests the example teampack's own tool, and asks again on an answer that is not one of them; (c) each role's model is asked in the example teampack's order; for a tool the example teampack does not use, an empty answer asks again, and the tool's list of models is linked once, OpenCode's with the `provider/model` form; (d) the answers are asked before anything is written; the example teampack is copied (a copy left by a run stopped halfway is reused), the tool and models are written into its `teampack.yaml` through the YAML document so its comments stay, and `teampack` is set in the config last, so a run stopped before that asks again; a config that already names a teampack is asked nothing; (e) the model pages are `learn.chatgpt.com/docs/models` for Codex (where OpenAI's `developers.openai.com/codex/models` leads) and `opencode.ai/docs/models/`, each checked to answer on 2026-11-28; (f) getting-started's commands for Ubuntu and Debian are the ones the trial ran on the server (`apt install git gh`, NodeSource's `setup_24.x`, `useradd`), with `curl` added for a system that lacks it; the agent tool's install is a link, since its install line was not run on the server; `sudo -iu` stands on its own line, since lines pasted with it ran only after its shell ended in the trial; the clone is the public repository's URL. Tested against stand-ins; the retrial on a fresh server is to come | M4 |
| 112 | Setup decision 20 as built (2026-11-28) in `src/runtime/setup/screen.ts`, with `node:util`'s `styleText` for colour. Choices made without asking: (a) text is wrapped to the terminal's width but never wider than 100 columns, and is not wrapped when the width is unknown; a line that starts with a space (a command, a link set apart) is kept as written, and a word longer than a line stands on its own line; (b) a step prints its heading only when it asks, explains, or fails, so a rerun over steps that hold shows only check lines; (c) the name column of the check lines is 17 wide, the width of "repository config"; (d) the agent tool question is the only numbered choice, its suggested answer taken on Enter, and an answer that is neither a listed number nor a listed name asks again; (e) the terminal's line reader runs with `terminal: false`, since in terminal mode it erased the line before each prompt, which cut off any text printed on the same line just before; the terminal itself still echoes what is typed, and hidden answers keep their own reader; Ctrl-C is now the terminal's own interrupt, which ends the command without the stack trace the trial showed, and the input ending (Ctrl-D) before an answer ends it with exit 1 and a line saying to run it again; (f) colour is on when `process.stdout.hasColors()` says so. Checked in a pseudo-terminal 80 columns wide; seen on the server on 2026-11-28 | M4 |
| 113 | Setup decision 21 as built (2026-11-28). Choices made without asking: (a) the install lines are Claude Code's native installer, `curl -fsSL https://claude.ai/install.sh \| bash`, which puts `claude` in `~/.local/bin` as its page says, and `npm install -g @openai/codex` for Codex, whose package needs no install script and lands in `~/.local/bin` under the npm prefix getting-started sets; Codex's own curl installer is not used, since its page does not say where it puts the program; both lines as the tools' pages showed them on 2026-11-28; (b) OpenCode is not offered: the adapter was built against OpenCode 1.2.15, whose npm package `opencode-ai` installs its program in an install script that newer npm may refuse, OpenCode's page now leads to version 2 (`@opencode/cli`), which the adapter is not checked against, and its curl installer puts the program outside `~/.local/bin`; it keeps its link; (c) the line runs through `bash -c` in setup's own terminal, from the account's home folder, with the environment `session_env` passes on; (d) Enter is yes, an answer other than y, yes, n, or no is asked again, and a no names the tool in the one stop with its link, as before; (e) an installer that fails stops with its exit code and the link; one that ends well with the program still not found says it went to `~/.local/bin` and to log in again, since Ubuntu's profile adds that folder to the PATH only at a login after it exists. Tested against stand-ins; not yet run on the server | M4 |
| 114 | The teampack as a clone, part A of section 14 item 11, as built (2026-11-28); the learning job itself (part B) is not built. Built: the settings `teampack_repo` and `teampack_learning` (always written; setup writes `none` and `enabled: false`); a `learner` role and `prompts/phases/learn.md`, required only with `teampack_repo` and checked whenever there; the runtime's own clone in the `teampack` folder; `jobs.teampack_commit` and the one-row table `teampack_state` (migration `0024_teampack_commit`); one source of a job's teampack for the plain folder and the repository alike, which the effect handlers and the state machine's caps read. Choices made without asking: (a) "before each new job" is a job's first step: a job with no commit brings the repository up to date and takes the last good commit then, the same path decision (i) gives a job from the plain folder's days; jobs starting together share one fetch; (b) the newest commit is asked with `git ls-remote --symref` against the default branch, fetched only when the clone lacks it, and a commit already known as failed is not tried again; (c) a commit is checked out as a git worktree of the clone under `<runtime_root>/teampacks/<commit>/`, and the clone's own folder is moved to the last good commit, so doctor, `people add`, and setup, which read the folder, see what new jobs get; (d) the clone is made with the coder's token in the address for that call only, and `origin` keeps the address without it; a folder whose `origin` is the repository in any casing, with or without `.git`, is taken as the clone; (e) the state machine reads a job's caps synchronously inside a transaction, so every commit a job may name is loaded beforehand: at start, the last good commit and those of every unfinished job; when another runtime's job is taken over, its commit; a job's commit missing from the clone is fetched, and one the repository does not have stops it; (f) at start, a code host that does not answer is logged and the last good commit used; with no commit that ever loaded the start is refused with the reason; (g) checkouts no unfinished job runs under, other than the last good one, are removed every ten minutes, each runtime its own; (h) doctor checks the clone (missing is fine, start makes it), the coder's token reading the repository, and the newest failure, read from a SQLite database only; a Postgres one is not read for it; (i) the learner's model in the example teampack is `claude-sonnet-5-5` with 30 turns and 15 minutes; setup asks its model like the other roles'. Also built here, asked by Kristian the same day after the server's intake failed with "unknown flag: --slurp": setup's programs step and doctor read `gh --version` and stop below gh 2.48.0, the version that brought `gh api --paginate --slurp`, which the forge and tracker adapters read every list with, naming GitHub's own apt repository as the fix; getting-started installs gh from that repository instead of the distribution's package. Tested against a repository on the machine standing in for the code host; not yet run on the server | M4 |
| 115 | The dashboard rebuilt in `dashboard/` with Vite, React, Tailwind, and shadcn/ui, as built (2026-11-28), in the layout of shadcn's dashboard block that Kristian pointed at on tweakcn: an inset sidebar, stat cards, data tables, outline badges. It does everything the three embedded pages did, which are removed. Choices made without asking: (a) `dashboard/` is an npm workspace of the root package, so the install and update steps stay `npm ci && npm run build` with one lockfile, and `npm run build` and `npm run typecheck` take in the dashboard; its packages stay in its own `package.json`, out of the runtime's; (b) the runtime serves `dashboard/dist`, found from its own module, at the three addresses notifications and issues already link to, and the hashed files under `/dashboard/assets/` only by a plain file name of a known type, after the access token check; a missing build answers 503 with the command to run, and nothing falls back to an older page; (c) the vite dev server needs `AGENTSATWORK_URL` and refuses without it, since the runtime's address has no default; (d) state badges are an outline with a dot in the status color, as in the last mock-up, after which Kristian said to build it; section 10's look describes tinted badges instead, and which stands is his to decide; a park's explanation card has a thin red border; (e) Cancel and Decline are outline buttons and ask first in a dialog whose confirm button is red; Approve, Resume, and File are solid blue; section 10 says every action button is solid blue, and Kristian chose this for Cancel (2026-11-28), so the button that throws work away stays quiet and the warning comes in the dialog; (f) yellow marks `AwaitingApproval`, `AwaitingReviewer`, `WaitingOnBase`, and `HumanDriven`, as waiting on someone outside the runtime; (g) the sidebar has Jobs and People only, since nothing else has a page; (h) shadcn components were added one by one, not the whole dashboard block, which brings charts, drag and drop, and a table library; shadcn's own `cn` package replaces `clsx` and `tailwind-merge`; (i) JetBrains Mono's ligatures are off, so a diff shows `=>` as written; (j) the raw ledger entry under each piece of work is folded behind "The ledger entry as kept"; (k) the tests of the ported page logic live beside it in `dashboard/src/lib`, and vitest runs them. Looked at with a stand-in for the API; not yet run against a runtime | M4 |
| 116 | A job shown by its issue's title (2026-11-28; Kristian asked for something about the job in place of its id). Choices made without asking: (a) the spec's title is kept in a new column `jobs.title` (migration `0025_job_title`), written when the job is made, rather than read from the spec file on each request, since the file is in one runtime's folder and another runtime on the same database could not read it; (b) a job made before has no title, and shows its name, as before, with no attempt to recover the title from its spec file; (c) the list and the job page show the title as the main line and the issue number, flow, and job name under it; the breadcrumb keeps the short name. Tested with the intake test and the build; looked at only through the list's code | M4 |
| 117 | The stage bar on the job page (2026-11-28; Kristian asked for each stage as a dot on a line that turns blue as the job progresses). Choices made without asking, for Kristian to look at: (a) eleven stages, each grouping the machine's states that belong to it, so a loop stays within one stage: Received; Worktree (PreparingWorktree); Implement (Generating, Implementing); Build (BuildGate, Migrating); Review (Reviewing, Fixing); Tests (CoverageGate, ProvingTests); Approval (AwaitingApproval), shown only on a job that asks for approval; Pull request (OpeningPullRequest); CI and review (AwaitingCi, CheckingBase, WaitingOnBase, FixingCi, AddressingReview, AnsweringQuestion, ResolvingConflict, AwaitingReviewer, Approving); Merge (ReadyToMerge, Merging, HumanDriven); Merged; (b) a parked or cancelled job sits at the stage of the state it left, read from the ledger's last transition into NeedsHuman or Cancelled, its dot red or gray; (c) the current dot carries a ring and pulses while the job works there (the pulse asked for by Kristian, 2026-11-29), and the bar sits on the page background, not in a card; (d) on a phone only the current stage is labelled; (e) a dry-run job at its end shows at CI and review, like any job in AwaitingCi; (f) decided by Kristian, 2026-11-29: the bar stays blue up to the furthest stage the job has reached, read from every transition in the ledger, so a loop back (Fixing to BuildGate, a coverage or proof fix, a base move) does not grey out stages, and the ringed, pulsing dot marks the stage it is at now. Looked at against the stand-in API (a job reviewing, one parked) | M4 |
| 118 | The Settings page (2026-11-29; Kristian asked for a Settings item under People that shows every setting in `agentsatwork.yaml`). Choices made without asking, for Kristian to look at: (a) read only; nothing on the page changes the file; (b) `GET /settings` reads the file from disk on each call, behind the access token, and answers its path and its parsed contents; the runtime itself still reads the file once at start (assumption 17), so the page says a change takes effect after a restart; (c) the file is shown as written, not the config the runtime built from it, so defaults the file leaves out are not listed; (d) nothing is hidden: the file holds no secrets by design, since they live in the env file `secrets_file` names and a connection string in the file is refused; (e) a file the runtime cannot read answers 500 with the reason, and the page shows it; (f) the plain settings come first in a General card, then one card per section, each row the setting's path within it, a list's items numbered from 1, a list of plain values on one line; a section that is a list of entries, such as `people`, is a table instead (asked for by Kristian, 2026-11-29), a column per setting any entry has and a row per entry | M4 |
| 119 | The TeamPack page (2026-11-29; Kristian asked for a TeamPack item under Settings that shows what the teampack holds). Choices made without asking, for Kristian to look at: (a) read only; (b) `GET /teampack` reads the folder the config's `teampack` names from disk on each call, behind the access token: `teampack.yaml` parsed, and every file with its path, size, and text; with a `teampack_repo` that is the checkout the runtime brings up to date before each job, so a job already running may use an older commit than the page shows; (c) hidden files and folders, `.git` among them, are left out, and a file over 256 KB shows its size without its text; (d) a teampack whose `teampack.yaml` cannot be read answers 500 with the reason; (e) the settings use the Settings page's cards, and a map whose every value is an entry, such as `roles`, is a table with the name as its first column (this applies to the Settings page too); (f) the files are listed by the folder at the top of the teampack, and one opens in a panel beside the page; (g) the menu says "TeamPack", as Kristian wrote it, while the docs and config write "teampack". Decided by Kristian afterwards (2026-12-05): a Markdown file opens formatted, with a Raw tab that shows the text as written, which is what an agent is given; the formatted view joins the files' hard line breaks into paragraphs, and the raw view no longer wraps them a second time. Choices made without asking, for Kristian to look at: (h) the formatted view uses `react-markdown` with `remark-gfm`, loaded only when a file is first shown formatted, since it is about a third of the dashboard's size; (i) HTML in a file, such as a `<!-- Fill in: ... -->` note, is left out of the formatted view and shown in the raw one; (j) the panel is wide enough for the 100-character lines the files keep to, and a longer line scrolls sideways; (k) every other file shows as raw text, with no tabs; (l) the choice of Formatted or Raw is kept from one file to the next | M4 |
| 120 | The Architecture page (2026-11-29; Kristian asked for an interactive, animated diagram of how a job flows, under TeamPack, in place of keeping the Excalidraw drawing up to date, and chose to draw it from the state machine itself). As built: `GET /machine` (`src/runtime/machine/graph.ts`) serves every state with whether it is terminal, may run a session, or may have a pull request, and the kinds of its entry work, and every rule of the transition table with its event, target (`resume` and `back` for the two pseudo-targets), guard names, counter, and whether it is bound to a group of states; `SPECIFIC` in `table.ts` is exported for that. Redrawn the same day: Kristian found the first version, with curved arrows laid out by code, hard to read, pointed at an animation he had built in another project as the style to follow (straight runs routed by hand, title and sub text in each box, several dots at once, marching arrows, play, pause, double speed, restart), and asked that lines not cross. The machine's core cannot be drawn without a crossing (BuildGate meets every state of the cycle Migrating, Reviewing, CoverageGate, ProvingTests, AwaitingCi, OpeningPullRequest, and that cycle's chords Reviewing to AwaitingCi, by way of Approving, and ProvingTests to OpeningPullRequest must cross), so the drawing has exactly one: the line between Reviewing and Approving passes over the line into OpeningPullRequest, with a gap. `crossings()` checks that no other two routes touch (routes into the same state or out of the same one may merge), that no route runs through a box, and that no boxes overlap; a test runs it. Choices made without asking, for Kristian to look at: (a) the position of each box, the route of each arrow as `M`, `H`, and `V` runs, a sentence per state, the map from work to the parts of the system, and the five sample jobs are written by hand in `dashboard/src/lib/architecture.ts`; tests fail when a state has no place or words, an arrow has no route, a route is left over, a hop of a sample job is no longer a transition, or lines cross; the page draws an unplaced state along the bottom and names an unrouted transition in a warning rather than dropping either silently; (b) after Kristian found the second version still hard to follow at first sight and showed a section of the Excalidraw drawing as the way to go, the states sit in three bands read like lines of text, left to right and then the next band down (build and check, the pull request is open, approve and merge), each under a heading; a fork leaves the right side of a box and splits in the gap before the next column, and a join meets again before the next box; side trips sit in a lane above or below their band's main lane; every way back to BuildGate shares one dashed line between the first two bands, BuildGate to ProvingTests travelling it the other way, and the move from the end of band 1 to OpeningPullRequest wraps round the outside to the start of band 2; boxes are colored by phase: blue while building and checking before anything is pushed, violet while the pull request is open, green to approve and merge, gray and red for Cancelled and NeedsHuman; (c) an arrow back to a state earlier in the machine's order, or a capped session loop on one state, is drawn dashed amber; staying put without a capped session is not drawn; (d) parks and cancels, rules bound to groups of states (a merge or close on the code host), and a move repeated from a later state on the same event as from an earlier one are not drawn, except where a sample job takes them; NeedsHuman and Cancelled stand apart with a line saying any state can land there, and the panel a click opens lists every rule that leaves a state; (e) a move that exists both ways between two states shares one line with an arrowhead at each end; (f) five sample jobs play at once, each with its own colored dot: straight through; a review fix and a red check; greenfield, approved first, merged by a person; build repairs, a conflict, and a red base; a person reviews; a dot moves at 380 pixels a second (faster on a long line, at most 2.6 seconds an arrow), rests 1.3 seconds on a state that may run a session and 0.55 seconds on others, and a job starts again 5 to 9 seconds after it ends; the engine moves the dots outside React, as the reference did; (g) nothing plays by itself when the person's system asks for reduced motion; (h) the code host is labelled "Code host (forge)", since Kristian asked why the config says forge; (i) on a phone the drawing keeps its size and scrolls sideways; (j) the Excalidraw drawing in `docs/` and the local copies were deleted (Kristian, 2026-11-29); this page is the architecture drawing now | M4 |
| 121 | The brand theme (2026-11-29; Kristian asked for the colors of the Pet Parent Connect admin dashboard, kept shadcn, and wants the theme reusable in other dashboards). Decided by Kristian: dark plus a light mode on `#cfcfcf`; the system font stack and Tailwind's default mono, with the three bundled `@fontsource` packages removed; status colors red-400, amber-400, green-500, gray-400 in dark mode and red-600, amber-600, green-700, gray-500 in light mode; charts on blue-400 to 800 in dark and blue-500 to 900 in light; tokens only, shadcn's 0.375rem radius kept. As built: `dashboard/src/theme.css` holds the tokens, the `@theme inline` map, and the base rules, and `index.css` imports it and keeps only this dashboard's own styles: the stage bar's animation, the no-ligature rule, and the Architecture page's drawing, whose phase and job colors stay on that page rather than in the theme (Kristian). Every color is a Tailwind palette variable, which Tailwind 4.3.5 defines exactly as Pet Parent Connect's 4.3.3 does. Choices made without asking, for Kristian to look at: (a) the theme's custom shadows are dropped, so Tailwind's default shadows apply, as in Pet Parent Connect; (b) text in dark mode is gray-50 (Pet Parent Connect's body text is the hex `#f9fafb`); (c) accent, the hover of ghost buttons and menus, is gray-700 in dark mode, while the sidebar's hover is gray-800 as in Pet Parent Connect; (d) shadcn's sidebar uses one token for hover and for the current page, so the current page is gray-800 there, not blue-600 as in Pet Parent Connect; (e) inputs have a gray-600 border in dark mode and gray-200 in light mode. Added the same day, decided by Kristian: a `link` token for blue text (links, card headings, the working spinner), blue-400 in dark as in Pet Parent Connect and blue-600 in light mode, because blue-600 text read too dark on gray-800 cards; buttons stay on `primary`, and the `link` variants of shadcn's button and badge use `link` too. The favicon's blue is `primary`'s blue-600 written out as a hex color, since a favicon cannot read the page's tokens. The Architecture page's blue text (card headings, a lit state's name, a travelled arrow's label, the first band's heading) moved to `link` when its rework was committed; its blue shapes stay on `primary`. The page title bar has no bottom border and no line between the sidebar toggle and the page name (Kristian) | M4 |
| 122 | The interview on the dashboard (2026-11-29; designed, then built the same day, see "As built" at the end). Kristian asked for a section of the dashboard where a person uploads a PRD as a Markdown file and is interviewed on it, the result being a GitHub issue and the written spec; `agentsatwork interview` stays in the terminal for technical people. Neither the earlier tool nor this runtime has had an upload: the earlier tool's interviewer took the PRD's path in Claude Code. Decided by Kristian so far: (a) the PRD stays as uploaded and the interview writes a TRD, for something new and for a change to existing code alike; for a change, the TRD also says what changes where in the repository; the issue holds the TRD (see (g) for the PRD); (b) the person picks their name from the list of people when they start, since the dashboard has one shared access token and cannot tell people apart; the interview and the job it leads to run on that person's agent logins, the issue being filed as the coder with a record of whom it is for, as follow-up issues already are; signing in with GitHub can replace the name picker later; (c) a new `interviewer` role in the teampack runs the interview, with its own agent tool, model, and limits like every other role, its instructions taken from `conversations/interview.md`; every teampack gets the new role entry, since no key has a default (replaced by (aa): the role is optional); (d) the person reads the finished TRD on the page and asks for any change in the chat; the interviewer updates the TRD and `validate` runs again; the TRD is not edited by hand on the page, and a "File the issue" button files it; (e) the interview is kept in the runtime's database (who it is for, the repository, the PRD, every question and answer, the current TRD, and whether it was filed), and its agent session is continued on the machine that started it, held by that runtime with a lease as a job is, since the agent tool keeps the session on that machine's disk; when that machine is gone for good, the interview cannot continue and the person starts again; (f) the repository (from the config's list) and whether the work is something new (`greenfield`) or a change to existing code (`brownfield`) are chosen at the start, since the interview needs them; `auto_merge` and `approval` are chosen next to the "File the issue" button at the end; (g) the issue holds only the TRD, not the PRD, so the agents have one source of truth and never weigh the TRD against an older PRD it has settled or narrowed; the PRD stays with the interview in the database and can be read on the dashboard's interview page; the issue ends with one short line saying it came from a dashboard interview and naming the person (this replaces "with the PRD attached" in (a), which also could not be done, since GitHub's API cannot upload a file attachment); (h) a new "Interviews" page sits second in the sidebar, right after Jobs; it lists every interview with whom it is for, the repository, whether it is in progress or filed, and a link to the issue once filed, and its "New interview" button opens the upload and the choices in (f); (i) next to the "File the issue" button, `auto_merge` starts off and `approval` starts as not required, the same defaults as section 11 of `conversations/interview.md`, so both routes behave alike; a person still merges unless they turn auto-merge on, and a repository whose `.agentsatwork.yml` says `approval: required` still waits, since the job waits when either says so; on the dashboard the interviewer skips section 11, since the button takes its place; (j) anyone with the dashboard's token can see and continue any interview, as anyone can already act on any job; the list and the interview page show plainly whom each interview is for, since continuing one spends that person's agent logins; real limits come with signing in with GitHub, as in (b); (k) an interview that is not wanted is deleted with a "Delete" button, which removes it from the database completely, the PRD and the conversation with it, and releases its lease; nothing is kept to look back at, except its spend numbers, as (n) says. Decided by Kristian afterwards: the button asks for confirmation first, as Cancel and Decline on a job do; (l) only an interview not yet filed can be deleted; once its issue is filed, the interview stays as the record of where the TRD came from, since (g) keeps the PRD and the conversation only there, and its page has no Delete button; (m) an uploaded PRD may be at most 256 KB, the same as the TeamPack page's text limit, many times a normal PRD while leaving the interviewer room in its context; a larger file is refused with a plain message giving the limit and the file's size; (n) an interview's tokens and cost show on its page and in the Interviews list, and the People page counts them in each person's spend, with a count of interviews beside the jobs and sessions, since an interview uses the same agent logins as that person's jobs; deleting an interview keeps only its spend numbers (tokens, cost, person, and date), so the People page's totals stay true; (o) only the Markdown file is uploaded; the interviewer names every image the PRD links to that it cannot reach (a file beside the PRD on the person's computer, say) and asks the person in the chat what it shows, and the answers go into the TRD as text, since images uploaded to the runtime could not reach the job anyway; (p) for a change to existing code, `conversations/plan.md` runs instead of `interview.md` (which is for something new only and reads no repository), on a read-only checkout of the repository's base branch that the runtime makes from its clone under `repos/` in the interview's own folder and removes when the interview is filed or deleted; something new keeps `interview.md`, with no checkout; this narrows (c), whose instructions are `interview.md` or `plan.md` by the flow chosen in (f); (q) the check against the PRD is a separate, fresh session on the interviewer role running `conversations/validate.md`, after the TRD is first written and again after each change, for both flows; its questions appear in the same chat on the page, marked as the check, so the person sees one conversation, and it reads the TRD without the interview's reasoning, as the job will; (r) the role has an agent file, `agents/interviewer.md`, with `read_only: false` and a short body for the team's own guidance; a session's system prompt is that body followed by the script of its step (`interview.md`, `plan.md`, or `validate.md`); the interviewer writes only inside the interview's own folder, where the checkout of (p) is never pushed and is removed afterwards; the teampack check refuses `read_only: true` for this role, since it could not write the TRD. Decided by Kristian afterwards: a TRD longer than GitHub's limit for an issue's text (65,536 characters) cannot be filed and is never cut short, so the interviewer shortens it before the "File the issue" button works. As built: migration `0026_interviews` adds `interviews`, `interview_messages`, and `interview_runs` (`src/runtime/store/interview-store.ts`); the runs have no foreign key, so a deleted interview's spend stays; an interview is held with the jobs' runner id, lease, and grace, renewed also while the STOP file is there, never taken over, and shown as unable to continue once its lease has run out past the grace; `src/runtime/interviews/runner.ts` runs a turn per pass for each interview this runtime holds that has a message waiting, without the pass waiting on it, writing the PRD to `.agent/prd.md` and the TRD to `.agent/trd.md` in `interviews/<id>/work` (something new) or `interviews/<id>/checkout` (a change, a detached `git worktree` of the base branch); a turn cut off by a stop runs again at the next start in the same session; the dashboard serves `GET` and `POST /interviews`, `GET /interviews/<id>`, and `POST /interviews/<id>/messages`, `/retry`, `/file`, and `/delete`; intake takes the filed issue's person from the interview, as it does a follow-up's from its job. Choices made without asking, for Kristian to look at: (s) the check ends its last message with the line `CHECK DONE`, which the runtime takes off and reads as passed; a check that ends without it waits for the person's answer; (t) the runtime writes `repo`, `flow`, `auto_merge`, and `approval` into the TRD's front matter when filing, from the choices on the page, whatever the model wrote, and refuses `author` and `tracker_ref` as `submit` does; (u) once the check passes, the runtime tries to build the issue at once; when it cannot (the front matter does not read, a key is missing, or the text is over the limit above), it sends the reason back to the check once, as a message marked as AgentsAtWork's in the chat, and a second time in a row the turn fails with the reason; this is where the 65,536-character limit is checked, in code rather than in `validate.md`; (v) the issue's last line is "Filed from an interview on the AgentsAtWork dashboard, for @<github>.", which mentions the person on GitHub; (w) the new interview form asks "Who are you?" and lists each person as their GitHub login with the email beside it, and the chat and the list name the person by their GitHub login; (x) Delete asks first, as (k) now says; (y) the interviewer's example role is Claude Code on `claude-opus-5-5` with `max_turns: 60` and `timeout_min: 15` for one reply; (z) a failed turn shows its reason and a "Try again" button, which runs the same turn again, in the same session when the failed turn had started one. Decided by Kristian afterwards: (aa) the `interviewer` role is optional, since a company may never want the feature; a teampack without it has interviews off, and the Interviews page stays in the sidebar and says so and how to turn them on, with no "New interview" button; no interview starts or continues (the API answers 409 with the same reason, and the runtime runs no turn), and the ones there are can still be read; requiring the role would also have refused older commits of a `teampack_repo` that running jobs still use. Choice made without asking, for Kristian to look at: (ab) while interviews are off, an interview whose TRD has passed the check can still be filed, and any unfiled one deleted, since neither runs the interviewer | M4 |
| 123 | Taking over a pull request someone else opened (2026-12-05; built, not yet run against GitHub). Kristian asked that the auto-merge label work on any pull request, whoever opened it, and that the pipeline then merge it; today the runtime watches only the pull requests its own jobs opened. The earlier pipeline does this with a scan of each configured repository for open pull requests that carry the label, skipping forks, its own accounts' pull requests, and pull requests that already have a job. Decided by Kristian so far: (a) full takeover, as the earlier pipeline does it: the job gets a worktree on the pull request's own branch and does everything it does after one of its own pull requests opens, fixing red CI, resolving conflicts, and addressing reviews by pushing commits to that branch, then approving and merging; commits the author keeps pushing are taken in as they are for any job. The alternatives were merge only, parking on the first red check or conflict, and taking over without ever pushing; (b) a full review loop on the whole pull request: every configured reviewer reads its whole diff against the base, fixable findings go to the engineer, who fixes them and pushes to the branch, and the loop repeats as for the pipeline's own work, so the approval rests on a review and names the reviewed commit as it does today. The earlier pipeline runs one full review on the pull request after green and posts `APPROVE` or `REQUEST_CHANGES`. The alternatives were the same review with its findings posted for the author and nothing fixed, and no review, the label counting as a person's approval; (c) the review loop runs once CI is green, as the earlier pipeline does it: the job waits on CI first and fixes red checks, and at green runs the full loop of (b); a fix it pushes starts CI again, and the approval follows the next green. The alternative was the loop right after the takeover, before waiting on CI, which would have left the approval step unchanged and spent no CI run on code the review then changes; (d) the person who added the label hands the pull request over and pays for it: they must be on `people` with logins, and the job runs on their logins, as an issue's job runs on its author's; the pull request's author may be anyone, a bot included; a label added by someone not on the list is refused with a comment on the pull request saying why. Adding the label plays the part assigning an issue plays, and the `people` list, not a GitHub permission, stops a stranger with triage access from starting a paid job (the concern behind choosing assignment over a label on 2026-11-07). The earlier pipeline lets anyone who can add the label hand a pull request over and uses the labeler only to choose who gets its messages. The alternatives were the author, which no bot's pull request could pass, and the labeler else the author, a search order; (e) a pull request from a fork is refused with a comment saying that fork pull requests are not taken over and why, and nothing more happens; a person can still merge it. The pipeline could push to a fork's branch only while its author allows edits by maintainers, and a fork's code and text are from outside the team, to be built and read by agent sessions that in host mode run as the operator's user. The earlier pipeline skips them silently. The alternatives were skipping silently, and taking over while edits by maintainers are allowed; (f) the job's spec is the pull request's title and description (its body, the text under the title), with the text of each issue it closes, and the code itself: the reviewers and the engineer also read what the change is meant to do from its diff, so a thin or empty description is not a missing spec. The earlier pipeline takes only a marked PRD or TRD block of the description, with a linked Jira issue, and otherwise reviews against the standards and says no spec was given. The alternatives were the earlier pipeline's way, under which most ordinary descriptions count as no spec, and no spec at all; (g) a requirement of the description or a closed issue that the pull request does not meet is advisory: the review notes it on the pull request, it does not go to the engineer, and it does not block the merge; defects and broken standards block as for any job. A description is looser than a spec, and closing an issue often means doing part of it. This is the earlier pipeline's rule. The alternative was blocking, as on the pipeline's own jobs, with the engineer adding what is missing; (h) a pull request that touches a protected path is refused at takeover, before any job is made: the runtime comments that it cannot take the pull request over, naming the files, and nothing is spent; a protected file the author pushes to a pull request already taken over parks the job as it would any job. The pipeline never handles a change to a protected path, and the person who added the label hears why at once. The alternatives were holding only the pipeline's own commits to `protected_paths` and leaving a person's change to such a file for a person to merge, and taking the pull request over to park it before the first review; (i) the coverage gate and test proving run on the whole pull request, as on the pipeline's own work: after the review loop the coverage gate measures all of its changes and may add tests, and test proving holds the author's changed tests as well as the pipeline's, a test that proves nothing going to the engineer; for the teampack's list of flows, a pull request taken over counts as `brownfield`. A pull request handed to the pipeline merges at the bar of its own work. The alternatives were holding only the pipeline's own commits to them, and neither; (j) removing the label from a pull request taken over cancels its job: the pipeline stops, comments on the pull request, and removes its worktree; the pull request and the commits already pushed stay; adding the label again later takes it over anew as a new job, by (d) for whoever adds it. On a pull request taken over the label is the only reason the pipeline is there, and the job spends the labeler's logins. The earlier pipeline, as on its own jobs, only holds the merge. The alternative was the rule of the pipeline's own jobs, the job working on and waiting in `HumanDriven` for a person to merge; (k) a job taken over reports on its pull request as an issue's job reports on its issue: the same comments (taken over, parked with the reason, cancelled) and the same single status label (`aaw: ` since 2026-12-05), the first comment naming the job, linking its dashboard page, and saying whose logins it runs on. An issue the pull request closes is its author's and hears nothing from the job. The labeler and the author both watch the pull request, and the status label alone says when the pipeline waits on a person. The earlier pipeline sends these to Slack. The alternatives were the comments without the label, and nothing on GitHub; (l) a draft pull request with the label waits: the runtime comments once that it will take it over when it is marked ready for review, and takes it over as soon as it is, the label still on, spending nothing meanwhile. Adding the label early while the author finishes is natural, and no one has to add it twice. The earlier pipeline takes drafts over like any pull request. The alternatives were refusing with a comment, the label to be added again once ready, and taking it over to park at the merge; (m) a pull request into any branch but the repository's base branch is refused with a comment naming the base branch; the label does nothing until the pull request's base is changed to it, and then the takeover happens. This keeps `.agentsatwork.yml` the one source of the base branch (2026-10-03), on which the required checks, the merge rules, the review diff, conflict merges, and test proving all rest. The earlier pipeline uses the repository's base branch whatever the pull request targets. The alternative was taking it over against the pull request's own base; (n) a pull request the pipeline's own accounts opened is treated like any other once it has no live job (reopened after its job was cancelled, or open after the database was lost, section 8): it is taken over as a new job under the same rules; a label left on from the old job counts as added by the coder, who is not on `people`, so it is refused with a comment, and a person adds the label again to hand it over. One rule holds for every pull request, and section 8's taking back of open pull requests after a lost database has a way to happen. The earlier pipeline skips its own accounts' pull requests. The alternative was skipping them silently; (o) `approval: required`, the repository's or a spec's, does not apply to a pull request taken over: a person on `people` adding the label is the approval, and the pipeline's pushes to it are not gated. The alternative was a stop in `AwaitingApproval` before the pipeline's first push to the pull request, showing its own commits. Choices made without asking, for Kristian to look at: (p, decided by Kristian on 2026-12-05 over every five minutes, as the earlier pipeline does, and reading the file through GitHub's API) the scan runs in the same pass as issue intake, every minute, over each repository in `repos`, with the label name read from that repository's `.agentsatwork.yml` on its default branch in the runtime's clone, after a fetch, as worktree preparation reads it, the one place it is read before a job exists; (q, decided by Kristian on 2026-12-05 over the first add while the label stayed on, and anyone on `people` who ever added it) who added the label is the actor of the latest event on the pull request's timeline that added it; (r, decided by Kristian on 2026-12-05 over a check in code only, and one runtime chosen to scan) one job that has not ended per repository and pull request number, held by a unique index, so two runtimes on one database cannot take the same pull request; a pull request with a merged job is never taken over again; (s, decided by Kristian on 2026-12-05 over a title that starts with the pull request's number, and a spec hash for the copy check) the job is named as any job, its branch is the pull request's head branch, its title the pull request's, its spec the text of (f) written to the job's spec file, with no spec hash, so the copy check does not apply, and its `auto_merge` flag is on; (t, decided by Kristian on 2026-12-05 over reading them again at every poll, and every check that ran on the pull request) the required checks are pinned at takeover as at opening, and none parks the job (safety invariant 7); (u, decided by Kristian on 2026-12-05 over waiting at the scan while the cap is full, and a cap of its own) a labeled pull request becomes a job at once, whatever the concurrency cap, as an issue does: the scheduler caps the work, not intake; (v, decided by Kristian on 2026-12-05 over reading the pull request's comments instead of keeping a table, and once per pull request ever) a refusal or wait comment is posted once for each time the label is added and each reason, the runtime remembering the label event it answered (table `takeover_answers`), so it is not repeated every minute; a comment the code host refuses is given back and written at the next scan; (w) the job enters `Received`, prepares its worktree on the pull request's branch, and goes to `AwaitingCi` as an open pull request; at the first green, `Approving` finds no reviewed commit and asks for a review, which reads the whole diff against the base; fixes push and wait on CI again, each proved on its own from where the pull request stood; the first round with nothing to fix marks the whole change reviewed and goes to the coverage gate when due, then to a proof of the whole change from the merge base, after which a push with nothing new is allowed and the job waits on CI again; every green after that follows the rule of today; (x) the spec review that every issue gets at intake (section 14, item 12) does not run: the code exists, and the person who added the label has seen it; (y) the spec is fixed at takeover, as an issue's is: a later edit to the description or a closed issue does not change the job, and the first comment says so; (z) in dry run a labeled pull request still becomes a job, and the comments and labels are logged and not written; a refusal is logged once per run and not remembered; (aa) the cost of the scan, each minute and per repository: one fetch of the clone, one `gh pr list`, and for each labeled pull request with no live job one read of its events; the earlier pipeline scans every five minutes; (bb) a refusal for (d) or (h) is answered again only on a new label event, so a person added to `people`, or a protected file taken out, is seen once the label is added again; a draft and a pull request into another base are looked at again every scan; (cc) an advisory finding of (g) is listed in the approval's text under its own heading, blocking nothing, and left out of the findings the engineer is given; (dd) a job taken over skips the engineer's account check of the build gate, which only the pipeline's own engineer writes; the poller leaves its pull request alone until its worktree is ready; a cancel never closes its pull request; (ee) the status labels keep the descriptions written for an issue ("for this issue"), shown on the pull request as they are; open: whether the pull request gets labels of its own wording; (ff) the reviewers of a pull request taken over are told, in place of the plan's list, that there is no plan and no engineer's account in `.agent/pull-request.md`, that their absence is not a finding, and that they list every requirement they find as `S1`, `S2`, and so on; the spec says the same; the teampack's prompts are not changed; (gg) the runtime never writes the title or description of a pull request taken over: the description step skips it; (hh) taking the label off cancels the job and stops a session under way, as a cancel on the dashboard does; (ii) a pull request taken over again after a cancel finds the earlier job's branch left in the runtime's clone, and brings it up to the code host's branch when that has moved on from it; (jj) the Architecture page draws the takeover as an arrow from `PreparingWorktree` to `AwaitingCi`, forking off the line into `Implementing`; it crosses the line back to `BuildGate` once, which the page now allows, a second forced crossing next to the one it had; (kk) known gap: a job that parks before its worktree is ready (its preflight failed, or the branch is gone) is not looked at by the poller, so taking the label off or closing the pull request does not cancel it, and a new label event cannot take the pull request over while it lives; a person cancels it on the dashboard. Kristian took (w) to (kk) as built on 2026-12-05, without going over them one at a time: the status labels keep their issue wording on a pull request, and the gap of (kk) stays as described | M4 |
| 17 | Config is read once at startup; changing it needs a restart. The earlier pipeline reloads its config live, on purpose, so the repo allow list can change without a restart | M1 |

### Known gaps in this brief

- Closed 2026-10-03, see section 5: `Implementing` plans first, in two passes of one session.
- Closed 2026-10-03, see section 5: the build gate runs the tests too.
- Closed 2026-11-18 for Codex, see assumption 89: `turn.completed` reports the tokens of the whole
  thread, a resumed run included, and no cost. For OpenCode the shape is read from its source
  (assumption 90), not from a real session: its free models' quota was used up, and no working
  provider key was at hand. One short paid session on a provider Kristian chooses would close it.
- Decided 2026-10-03: the GitHub account `klind` owns the private repo and the sample repo. Two
  accounts are logged in on this machine, `klind` and a work account; the project must stay separate from
  the work account and its employer. Still open: which second account is the reviewer identity (section 6 needs two).

## 16. Provenance

Ported from the earlier tool: agent role split and templates, three-reviewer scheduling, coverage once after
convergence, migration gate, finding-file contract, the interviewer,
validator, and change-planner dialogues, the onboarding conversation (all rewritten as harness-neutral
scripts).

Ported from the earlier pipeline: state list and transition rules, session id persisted before spawn,
transcript-based cost reconstruction, dry run by default, ledger and report builder, parked states
and the auto-merge label, the sync poller, protected paths, human-merge paths, rate-limit park and scheduled
resume, repository allow list.

New here: the four adapter interfaces, the teampack format, the repo config file, stack adapters, the
in-process effects table replacing the broker and outbox, lease-based multi-runner, and the runtime
invariants replacing hooks.
