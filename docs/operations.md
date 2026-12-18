# Operations guide

How to configure, run, watch, and recover the AgentsAtWork runtime. The reasons behind each rule are
in `DESIGN.md`; this guide says what to do.

Two rules hold everywhere:

- **Every setting is written.** The runtime config, the secrets file's required keys, each
  repository's `.agentsatwork.yml`, the teampack, and every spec must state every key. A key that is
  missing, misspelled, or of the wrong type refuses to start, and every problem is reported at once
  with its line.
- **One place for each thing.** Settings come from the config file and nowhere else; no environment
  variable overrides one. Secrets come from the secrets file and nowhere else; never from the
  process environment, never from the config. The config is `--config <path>`, or else
  `agentsatwork.yaml` in the current folder, and nowhere else.

The config is read once at start. Change it and restart.

## The runtime config

`agentsatwork.example.yaml` is a complete, commented config. Paths may be absolute, start with `~`,
or be relative to the config file (never to the folder the runtime was started from).

| Key | What it says |
|---|---|
| `secrets_file` | The secrets file (below). The people's logins are kept beside it, in `people/`. |
| `runtime_user` | The account the runtime runs as, made for it alone. `setup`, `doctor`, `start`, and `people add` refuse to run as any other. |
| `people` | The people whose issues become jobs, each `{ email, github }`. `agentsatwork people add <email>` writes the line (below). |
| `runtime_root` | The folder for the database, clones, worktrees, and job logs. |
| `database` | `sqlite` (a file in the runtime root) or `postgres` (with `DATABASE_URL` in the secrets file). |
| `dry_run` | `true`: every push, pull request, review, comment, merge, and notification is logged, not done. |
| `max_concurrent_jobs` | How many jobs may have work under way at once: a session, a build, a fetch. A job that only waits (for CI, a person, a rate limit) holds no place. |
| `teampack` | The folder that holds the teampack's `teampack.yaml`. With `teampack_repo` set, the runtime's own clone of that repository: it clones it there when the folder is missing, refuses to start when the folder is something else, and nobody edits it by hand. |
| `teampack_repo` | `none`, or the teampack's own GitHub repository as `owner/name`, which the coder's token must be able to read. With one, the runtime brings the teampack up to date before each new job, every job keeps the commit it started with (checked out under `<runtime_root>/teampacks/<commit>/`), and a commit that does not load is not taken: the last good one stays, and doctor names the reason. With `none`, the folder is read once, at start. |
| `teampack_learning` | `enabled: false`, or `enabled: true` with `person` (an email on the people list, whose agent login runs its session) and `weekly: { day, time: "HH:MM", zone }`, the zone an IANA name such as `Europe/Copenhagen`. Needs `teampack_repo`. |
| `repos` | The allow list, as `owner/name`. A spec must name a repository exactly as written here, casing included. |
| `command_env` | The environment variables the repository's build, test, migration, and coverage commands may see, by name. Nothing else passes through. |
| `session_env` | The same for an agent session: what the agent tool needs to run and reach its model provider. Login variables of gh and git are refused here, and so are `CLAUDE_CODE_OAUTH_TOKEN`, `CODEX_HOME`, and `XDG_DATA_HOME`, which carry a person's own login. |
| `forge` | `{ kind: github, coder: <account>, reviewer: <account> }`: the code host and the names of the two accounts whose tokens are `CODER_PAT` and `REVIEWER_PAT`. They must differ. |
| `tracker` | `{ kind: github }`, always: every job comes from an issue. |
| `attachments` | `{ max_files, max_total_mb, kinds }`: how many files attached to an issue a job takes along, how many megabytes together, and of which kinds, each a file extension with the most megabytes one such file may have, such as `{ png: 10, pdf: 20 }`. An issue with an attachment outside these is refused. |
| `notify` | `{ enabled: false }`, or `{ enabled: true, format: slack }` or `format: generic`, with `NOTIFY_WEBHOOK_URL` in the secrets file. |
| `dashboard` | `{ bind: 127.0.0.1:5199 }`. Any address other than this machine needs `DASHBOARD_TOKEN`. |
| `telemetry` | `{ enabled: false }`. No collector exists yet, so `true` changes nothing. |

Each session runs on the login of the person whose job it is, never on a login of the runtime's own
account (below). With containers, that person's folder is mounted into the container.

Keep package registry tokens in `command_env`, never in `session_env`: they belong to the build,
not to the agent.

## The secrets file

One `KEY=VALUE` per line, split at the first `=`. Blank lines and lines starting with `#` are
skipped; there is no quoting and no `export`. The file must be readable by its owner only
(`chmod 600`); the runtime refuses it otherwise.

| Key | Needed |
|---|---|
| `CODER_PAT` | Always, even in dry run, since the runtime fetches from the code host. The coder account's token. |
| `REVIEWER_PAT` | Always. The reviewer account's token. |
| `DATABASE_URL` | With `database: postgres`. A `postgres://` connection string. |
| `DASHBOARD_TOKEN` | When `dashboard.bind` is not a loopback address. Every request must then carry `Authorization: Bearer <token>`. |
| `NOTIFY_WEBHOOK_URL` | With `notify.enabled: true`. An http or https address. |

The two tokens are GitHub fine-grained tokens limited to the target repositories:

- Coder: Contents and Pull requests read and write; Actions, Checks, and Commit statuses read; Issues
  read and write when issue intake is on.
- Reviewer: Pull requests read and write, Contents read. The reviewer account needs write access to
  each repository, so its approval counts.

In an organization that approves fine-grained tokens, an owner must approve both before they can do
anything. `doctor` finds a token that still waits for approval.

## People and their agent logins

Every job runs on the agent logins of the person whose issue it is, so each person's own
subscription pays for their jobs. The job keeps that person's email from the moment intake takes
the issue; a later change to `people` never moves a running job. An issue whose author is not on
the list, or is listed without a login to a tool the teampack uses, is refused with a comment. An issue
the runtime filed itself (a flaky test, a follow-up) runs on the person of the job it came from.

Add a person, or renew their logins, on the server as the runtime's account:

```sh
agentsatwork people add dana@acme.example
```

It asks for their GitHub login, then installs their login to each tool the teampack uses: for Claude
Code the token they make on their own machine with `claude setup-token` and send over a safe
channel, pasted without being shown; for Codex and OpenCode the tool's own login, whose link and
code they open on their own machine. Each new login is tried with a session of one turn before it
replaces anything, and only then is their line written into `people`. The logins are kept in
`people/<email>/<tool>/` beside the secrets file, readable by the runtime's account only, and no
agent may read them.

Once a day the runtime tries every person's logins the same way, and tells the team through the
notification webhook (not in dry run) when a login is missing, when one fails (most likely expired
or revoked), and when a Claude Code token is past 335 days, a month before its year is up. Each
line names the email and the command to run. `doctor` shows the same lines, and the dashboard's
People page shows them beside what each person's jobs, dashboard interviews, and the spec reviews
of their issues that did not become a job spent.

## The repository config

Each target repository states everything about itself in `.agentsatwork.yml` at its root, on its
default branch. A copy on any other branch is ignored. A job uses the file as it was when its
worktree was prepared, kept as `jobs/<name>/repo-config.yml`.

```yaml
stack: node                       # node, dotnet, or jvm
base_branch: main                 # the only place the base branch is stated
approval: not_required            # required: every job here waits for a person before its first push
commands:
  build: npm ci && npm run build
  test: npm test
  test_files: npx vitest run {files}   # runs only the given test files; the proof puts them where {files} is
  timeout_min: 15                 # for each command, migration and coverage commands included
  whole_suite_in_session: true    # the engineer runs the whole suite once before finishing a session; false: only the tests for what it changed
test_paths: ["**/*.test.ts", "test/**"]   # which files are tests, for the proof; every other file counts as code
migrations:
  enabled: false                  # with true, also check: (exits 0 when nothing is missing) and add:
coverage:
  enabled: true                   # with false, the coverage gate does not run here
  command: npm run coverage
  report: coverage/lcov.info      # a path inside the repository
  format: lcov                    # lcov or cobertura
protected_paths: [.github/]       # a change under these parks the job before review or push
human_merge_paths: [migrations/]  # reviewed and approved, never merged by the pipeline
required_checks:
  source: ruleset                 # or: source: list, names: [build]
auto_merge_label: "aaw: auto-merge"  # quoted, since it holds a colon
isolation: host                   # or container, with container_image: <image>
slow_tests:                       # optional; without it the slow-suite check is off
  step: Test                      # the CI step that runs the tests, by its name in the workflow
  ceiling_seconds: 480            # a step slower than this is always filed
  trend_percent: 25               # or slower than its usual time by this much...
  min_rise_seconds: 45            # ...and by at least this many seconds
  max_trend_findings: 3           # more steps over their trend at once means slow runners: none is filed
```

`whole_suite_in_session` trades time for money. While it works, the engineer runs only the tests for
what it changed; the build gate runs the whole suite after every session either way. With `true`,
the engineer also runs the whole suite once before it finishes, which costs the suite's time and
few tokens, and catches a breakage while the session still knows the change. With `false`, a
breakage elsewhere is caught by the gate and costs a repair session that starts without that
context. A fast suite favours `true`, a slow one `false`. The job's page shows how often the gate
fails on tests after a session, which is the evidence for changing it.

`test_files` and `test_paths` serve the proof that a job's tests prove its change. Just before each
push the runtime makes a throwaway copy of the branch, undoes the round's changes to code there,
keeps its changes to tests, and runs the build and then the test files the round changed. Those
tests must fail, with the stack's reader naming a failed test. When they still pass, the engineer is
asked to make them check the change, up to the teampack's `proof_fixes` cap, and then the job parks.
When the build fails in the copy, or the tests fail without naming a test, the proof cannot tell
and the job goes on; the pull request says so. Before the first push the round is everything since
the base branch; after it, what changed since the last push.

`test_paths` are glob patterns matched against the path from the repository root: `**` crosses
folders, `*` does not. For a runner that takes test classes rather than files, as .NET and Java
runners do, point `test_files` at a small script in the repository that turns the files into what
the runner takes.

Paths in `protected_paths` and `human_merge_paths` match as prefixes, ignoring case. Once
`slow_tests` is written, every key in it is required (see [the checks after a merge](#the-checks-after-a-merge)).

On GitHub, set up in each repository: a branch ruleset on the base branch with the required checks
(unless `required_checks.source` is `list`), auto-merge allowed or a merge queue, and the auto-merge
label. A job whose pull request has no required checks parks: an empty set never means merge
anything. Rulesets on a private repository need a paid plan.

## Running

```sh
agentsatwork doctor     # check everything; changes nothing; exit 0 when all pass
agentsatwork start      # run in the foreground until SIGINT or SIGTERM
agentsatwork logs       # follow the service's log, readably; Ctrl-C stops it
```

`start` logs every setting in use (never a secret), opens the database and applies its migrations,
then runs the scheduler and the dashboard. On SIGINT or SIGTERM it ends the work under way at once
and keeps it as cut off by the stop, then closes the dashboard and the database and exits 0. At
the next start each cut-off session is resumed, without using the job's `session_recoveries`; a
crash or a killed runtime still uses them. The service file setup writes has `KillMode=mixed`, so
systemd signals the runtime alone and the runtime ends its own sessions. It
exits 1 with the reason when it cannot start as configured, and 2 on wrong usage. There is no
background mode: under systemd or another service manager, run the same command with `--config`.

`doctor` checks the runtime root, the STOP file, the database and its pending migrations, the teampack,
the environment lists, `git` and the name and email it puts on the agents' commits (read from the
account's own git config with the `HOME` that `session_env` passes on), `gh`, each agent tool the teampack uses (there and logged in), both
tokens and their accounts, and for each repository: reachable, writable by both tokens, a valid
`.agentsatwork.yml` naming a known stack, whether the slow-suite check is on and which step it
times, the required checks, how the base branch takes a merge, the auto-merge label, and Docker
when the repository uses containers. It ends with the list of what
it does not check yet. Before every job a short subset runs, and a failure parks the job with the
doctor line as its reason, before any money is spent.

## Handing in work

Every job comes from an issue; there is no spec folder (the inbox was dropped on 2026-11-21).

- **Issues.** With `tracker: { kind: github }`, an open issue of an allowed repository
  that is assigned to the coder account becomes a job. The issue must begin with a fenced YAML block
  that sets `flow`, `auto_merge`, and `approval`; the issue's title is the pull request's
  title and the rest of the issue is the spec. Issues are read every minute. The runtime comments on
  the issue as the job moves, keeps one status label on it (`aaw: implementing`,
  `aaw: in review`, `aaw: merging`, `aaw: needs a person`), and closes it when the job merges. Closing the issue
  cancels its job. Assigning the issue again after a cancel starts over. The accepted spec is kept
  as `jobs/<name>/spec.md`.
- **An issue with sub-issues** is never a job itself. Assign the parent issue to the coder account,
  and each of its open sub-issues in the same repository becomes a job of its own, whoever is
  assigned to it; the coder account is added to each as it is taken. The jobs run side by side, as
  many at once as `max_concurrent_jobs` allows, taken in the parent's order. A sub-issue that starts
  with its own YAML block uses it; one without uses the parent's. Its spec is its own text, marked as
  what to build, then the parent's text as background, then every sub-issue of the parent with
  whether it is open, being built, or closed. Once every sub-issue is closed, the parent is closed
  with the comment "All sub-issues are closed." A sub-issue in another repository, or one with
  sub-issues of its own, is not taken (the log says so once). A refused or cancelled sub-issue is
  taken again only once the coder account is assigned to it again.
- **Blocked issues.** An issue marked on GitHub as blocked by other issues waits until every one of
  them is closed, wherever they are.
- **Attachments.** Images and files dropped into the issue's text (and, for a sub-issue, into its
  parent's) are downloaded when the issue is taken, within the `attachments` block of the runtime
  config, kept in `jobs/<name>/attachments/`, and copied into the worktree's `.agent/attachments/`
  before every session; the spec lists them. An issue with too many attachments, a file too large,
  or a kind not listed is refused with a comment naming each one. A download that fails for a reason
  that may pass, such as GitHub not answering, leaves the issue for the next round. Comments on the
  issue are not read for attachments.
- **The spec review.** Before an issue becomes a job, a session of the teampack's `spec-reviewer`
  role reads it, with its attachments and a read-only checkout of the repository's base branch,
  and decides whether the agents can build the work and prove it works with what they have: no
  internet, no outside service, no key, and no person's step during the work. It runs in the
  background, on the logins of the person the job would run for, so the job starts a round or two
  after the issue is assigned. A refusal is a comment on the issue that lists what is missing, why,
  and how to supply it, and the coder account is taken off it. A review that gives no answer, or
  whose session fails, refuses the issue too and says so; assigning the coder again reviews it
  again. Each text is reviewed once: a refused text stays refused, even after files are added to
  the repository, so the person edits the issue (for instance to say where the files now are) and
  assigns the coder again; an issue left assigned (as in dry run) is not reviewed every minute. An accepted review is the job's first
  session; a refused one counts on the People page. See
  [teampack-authoring.md](teampack-authoring.md), The spec reviewer.
- **`agentsatwork submit <file>`** checks a spec file (front matter with `title`, `repo`,
  `flow`, `auto_merge`, and `approval`, then the text) and files it as such an issue, with your own
  `gh` login, on the repository the spec names, assigned to the coder account. It reads only `repos`
  and `forge.coder` from the runtime config and never the env file, so it works from your own
  machine with a copy of the config file. A spec that writes `author` or `tracker_ref` is refused,
  since the issue gives itself both.
- **The conversations.** `draft`, `interview`, `validate`, and `plan` write PRDs, TRDs, and change
  plans in your own agent tool, and offer to submit the result as an issue. Nothing is submitted
  without you typing yes.
- **An interview on the dashboard.** For someone who does not use a terminal: upload a PRD on the
  Interviews page, answer the interviewer in the chat, and file the TRD it writes as an issue (see
  [The dashboard](#the-dashboard)).

Each job is named by the runtime (the first eight characters of its id), and its branch is
`agentsatwork/<name>-<title in a few words>`.

## Keeping the branch up to date with the base

Every time a job is ready to push for the first time, after review and approval, the runtime
fetches the base branch. When the base has moved, it rebases the job's commits on it, so the pull
request opens as a straight line on top of the current base. A clean rebase runs the build, the
whole test suite, and the migration check again, and then pushes, with no new review: the job's
own changes were reviewed already, and what came in is other people's code. When the gate fails, a
build repair session fixes it, the fix is reviewed (and approved again, if the job needs approval),
and the base is fetched again before the push. A rebase that stops on a conflict goes to a conflict
session, then the gate, a review, and approval. The runtime never chases the base: if it moves while
the gate runs, the pull request opens anyway, and keeping current at merge time is the merge
queue's work.

When the job's branch is already on GitHub, because the job parked and published it, the runtime
first takes in any commits a person pushed to it, builds and reviews them, and then pushes the
rebased branch with `--force-with-lease`: GitHub refuses it if the branch changed since the runtime
looked, so nobody's work is overwritten. This is the pipeline's only force push.

Once the pull request is open, the base is merged in, never rebased, so people reviewing it keep
their view: at the start of every CI fix, so the fix works on the code as it would be merged, and
whenever GitHub reports that the pull request no longer merges. Every conflict, in the rebase, in
the merge before a CI fix, or on the open pull request, counts toward the teampack's
`caps.conflict_resolutions`.

## The pull request's description

The runtime writes the pull request's title (the spec's) and description: what was asked, the
engineer's summary and test plan, the review rounds and their findings, the coverage, and, once work
goes on after the pull request opened, a section "After the pull request opened" with a line per CI fix, change request made,
questions answered, and merge of the base branch, each linking to its commit. It is rewritten after
each push and each review round, only when it changed.

The summary and the test plan are the one part in an agent's words, headed as the engineer's. The
engineer writes them in `.agent/pull-request.md`, under `## Summary` and `## Test plan`, and keeps
them current in every session that changes code; for a bug fix the test plan holds the regression
test's run before the fix, failing, and after it, passing, and the reviewer checks it. The build
gate checks the file first: when it is missing, or a section is missing or empty, the session that
ran last is resumed once and told what is wrong, and when it is still wrong the job parks with that
reason.

The runtime's part sits between two hidden markers, `<!-- agentsatwork -->` and
`<!-- /agentsatwork -->`. Write what you like above or below them: it is never touched. Editing
inside the markers, or removing them, stops the updates: the runtime comments once on the pull
request with its last version, and putting that text back, markers included, has the description
kept current again. A title a person changed is left alone. A pull request opened before
2026-11-22 has no markers and is left as it is. A refusal of GitHub is logged and tried again after
the next round; the description never holds up a job.

## The runtime folder

```
<runtime_root>/
  repos/            one clone per repository, never removed
  worktrees/<name>  one per job that has not ended
  jobs/<name>/      spec.md, repo-config.yml, attachments/ of the issue, logs/ with one transcript per session, home/ with containers
  jobs/archive/     the folders of ended jobs
  interviews/<id>/  one per dashboard interview: work/ or checkout/ with .agent/prd.md and trd.md, logs/ with one transcript per turn
  spec-reviews/<id>/ one per spec review of an issue: checkout/ while it runs, logs/ with its transcripts, kept
  no-gh-login/      the empty gh config every session is pointed at, emptied at each start
  STOP              the kill switch, while present
  db.sqlite         with database: sqlite
```

A runtime root from before 2026-11-21 may still hold an `inbox/` folder. Nothing in it is taken; the
runtime logs at start any spec left there, to be filed with `submit`.

Every session's transcript is written to `jobs/<name>/logs/<phase>-<time>.jsonl` line by line as it
arrives, so a session that was killed leaves everything up to that point.

When a job ends (`Merged` or `Cancelled`), its worktree is removed, uncommitted work included. A
merged job's local branch is deleted; a cancelled job's is kept in the clone, so a cancel by mistake
can be recovered. The job's folder moves to `jobs/archive/`. A cancelled job's open pull request is
closed with a comment, outside dry run. The pipeline never deletes a branch on the code host. A
parked job keeps everything. A cleanup that fails is tried again at every start.

## The STOP file

Create `<runtime_root>/STOP` to pause: while it is there, no issue is taken, no pull
request is looked at, and no new work starts. Work already under way runs to its end. A paused runtime still renews the leases of
its own jobs and dashboard interviews, so on a shared database no other runtime takes them over. An
interview's next turn waits until the file is gone. Remove the file to carry
on; no restart is needed. `doctor` fails while the file is present.

## The dashboard

The dashboard is a front end of its own in the `dashboard/` folder, built with Vite, React,
Tailwind, and shadcn/ui. `npm run build` builds it into `dashboard/dist`, and the runtime serves
those files itself at `/dashboard`, `/dashboard/jobs/<id>`, `/dashboard/interviews`,
`/dashboard/interviews/<id>`, `/dashboard/people`, and the other pages below; nothing is
loaded from the internet, the fonts included. When the build is missing, those addresses answer 503
with the command to run. It follows the computer's light or dark setting by default; the switch at the
top right picks System, Light, or Dark, and the browser remembers Light or Dark.

To work on the dashboard, run `AGENTSATWORK_URL=http://127.0.0.1:5199 npm run dev -w dashboard`
with a runtime listening at that address. Vite serves the pages with live reload and passes the
JSON calls on to the runtime. There is no default address: the runtime's is its `dashboard.bind`.

The page at `/dashboard` lists every job by its issue's title, with its issue number and job name
under it, and its state, turns, and what it waits on. A job from before titles were kept
(migration `0025_job_title`) shows its name instead. The list
refreshes every two seconds. A state's dot is red when the job needs a person, yellow when it waits
on someone else, and green once merged; while the runtime is at work on the job (a session, a gate,
or waiting on CI) a turning ring takes the dot's place. A dry-run job ends waiting on CI for a pull
request that was never opened, so nothing comes after: it does not turn, is not counted as in
progress, and its Waiting on column says so; cancel it when you are done looking. Above the list are the counts of jobs that need a person, are in
progress, and have merged, and what every job has spent. When the jobs come from more than one
repository, a menu over the list shows one repository's jobs only, and the counts above then count
that repository's jobs alone. The repository is kept in the page's address
(`/dashboard?repo=acme/api`), so a link to it, and the back button from a job, show the same list.
The list's buttons:

- **Approve** and **Decline** on a job in `AwaitingApproval`. Approve opens the pull request;
  decline ends the job and leaves its branch on this machine only. Decline asks first.
- **Resume** on a parked job (`NeedsHuman`). A resume gives the job a fresh budget. It is refused,
  with the reason, for a park only a person's answer can lift while nothing is new (see below). On
  the job's page, the Cost card of a job parked on its budget names the level that is used up and
  says that Resume gives a full new budget. The Loops card shows the loop nearest its limit while the
  job runs ("6 of 10", review rounds), and turns red when a loop's limit stopped the job.
- **Cancel** on any job that has not ended. It asks first; a running session is stopped at once.

A refused action shows the runtime's reason in a red line at the top of the page.

A merged job whose review left findings unfixed says in its Waiting on column how many still wait for a
decision ("2 unfixed findings to file or dismiss"), until each is filed or dismissed on its page.

A job's name opens its own page, which refreshes while the job runs. While the job is parked, the
park's explanation and its steps are at the top. Once the job has merged, **Findings nobody fixed**
lists each review finding whose code was left as it was: those below the teampack's `fix_severity`, and
those the engineer declined for a reason the reviewer accepted. Each has:

- **File and start as job**, with an optional note beside it. It files one issue, assigned to the
  coder account, so a job starts on it. The issue holds the finding, the engineer's reason when it
  was declined, your note under "From the person who filed this", and links to the merged pull
  request and the job's page; its YAML block says `auto_merge: true` and
  `approval: not_required`. Nothing is filed in dry run.
- **Dismiss**, for a finding not worth a job, and **Bring back** to undo it.

Under the job's heading, a stage bar shows the stages the job goes through as dots on a line
(Received, Worktree, Implement, Build, Review, Tests, Approval when the job asks for it, Pull
request, CI and review, Merge, Merged), blue up to the furthest stage it has reached, also after a fix loops it back to Build. The
dot of the stage it is at now is ringed and pulses
while the job works there, red when it waits there for a person, and gray when it was cancelled there.

Below that are the job's cost, turns, running time, and last change, and then the ledger in three
tabs:

- **Timeline**: each state change, with the work it did folded under it, oldest first or newest
  first as you choose with the switch at its top (sessions, builds, review
  rounds, pushes, and the checks after a merge with links to their CI jobs and issues). A session
  row opens its transcript, a review row its round. Parks and failures are always shown open, with
  the reason.
- **Review**: a button per review round, and **Now**. A round shows the code as that round saw it,
  with each finding under the line it names, the engineer's answer to it, and each reviewer's word
  on every requirement of the plan. **Now** shows the current code, uncommitted changes included,
  with no notes, while the job's worktree is there. Git removes a merged job's round commits after
  a couple of weeks; the page then says the code that round saw is no longer kept.
- **Sessions**: every run, with its transcript one line per step ("Read src/health.ts", "Ran npm
  test (failed)"), the agent's messages in full, and each step's whole input and output on a click.
  Above it, a chart of the context each model call read. Claude Code and OpenCode report it per
  call; Codex does not, and the page says so.

Every agent tool's transcript is kept with what looks like a credential hidden (`Bearer` and
`token` values, keys starting `sk-`, `ghp_` and the like, `key=` in an address), so the page shows
none. A secret of no known shape still gets through.

**Interviews**, second in the sidebar, is where someone who does not use a terminal turns a PRD
into a TRD and files it as an issue. **New interview** asks who you are (a person on the people
list, whose agent logins the interviewer runs on and whose spend it counts as), the repository,
whether it is something new or a change to what is there, and the PRD: one Markdown file of at most
256 KB. The interview then runs as a chat on its own page:

- For something new, the interviewer follows the `interview` conversation: the feature checklist,
  then a question at a time, then the TRD. For a change, it follows the `plan` conversation on a
  read-only checkout of the repository's base branch, kept in the interview's folder. The
  conversations are the same ones the terminal commands run; the page tells the interviewer that it
  talks through a page and asks one thing per message.
- Whenever the interviewer writes or changes the TRD, a fresh session checks it against the PRD
  with the `validate` conversation, in the same chat, and may ask the person too. It ends by saying
  `CHECK DONE`, which the runtime takes off the message. A TRD that has passed but cannot be filed
  (its front matter does not read, or the issue would be over GitHub's 65,536 characters) goes back
  to the check once with the reason; a second time, the turn fails with it.
- Once the check has passed, **File the issue** files the TRD on the repository, assigned to the
  coder account, so a job starts on it with the person as its author. Two boxes beside it decide
  whether the pipeline merges by itself and whether a person approves before the first push; both
  start off. The runtime writes `repo`, `flow`, `auto_merge`, and `approval` itself, whatever the
  TRD says, and a repository whose config says `approval: required` still gets approval. The issue
  holds the TRD and a line naming the person; the PRD stays in the database. Nothing is filed in dry
  run.
- Until then the person can ask for changes in the chat, which go to the check again.
- **Delete** removes an interview that has not been filed, its PRD, chat, and folder included, after
  asking first. What it spent is kept for the People page. A filed interview stays as the record of
  where its issue came from.

Interviews run on the teampack's `interviewer` role. A teampack without it has interviews off: the
page says so and how to turn them on, has no **New interview** button, and starts or continues no
interview, while the ones there are can still be read, filed once checked, and deleted. With a
`teampack_repo`, the commit new jobs take decides.

A turn is never waited on: the page stores the message, and the runtime that holds the interview
runs the turn on its next pass. A failed turn (the interviewer's `max_turns` or `timeout_min` used
up, a rate limit, a tool error) shows the reason and **Try again**. An interview is held like a job,
but never taken over: its agent session lives on the machine that ran it, so when that runtime has
been gone past its lease the page says the interview cannot continue, and a new one is needed. A
runtime that stops mid-turn runs the turn again at its next start, in the same session. Anyone with
the dashboard can see and continue every interview. The interview's cost is on its page, in the
list, and on the People page, with a count of interviews.

**Settings**, under People in the sidebar, shows every setting in `agentsatwork.yaml` as the file
is on disk, read only: the plain settings first, then one card per section (`forge`, `people`,
`dashboard`, and so on), each setting named by its path. The runtime reads the file when it starts,
so a change shows on the page before it takes effect; restart the runtime to apply it. Secrets live
in the env file the config names and are never shown. The page reads `GET /settings`.

**TeamPack**, under Settings, shows the teampack folder the config names, as it is on disk: the
settings in its `teampack.yaml` in the same cards (`roles` as a table, one row per role), then every
file in the folder by subfolder (`agents/`, `prompts/`, `standards/`, and so on). A file opens
beside the page with its text; one over 256 KB shows its size only. Hidden files and folders, such
as `.git`, are left out. The page reads `GET /teampack`.

**Architecture**, under TeamPack, draws how a job flows: every state of the runtime's state machine
as a box, and its transitions as arrows, read from the machine itself through `GET /machine`. It
reads like text, left to right and then down, in three bands: build and check, the pull request is
open, approve and merge. Every way back to BuildGate shares one dashed line between the first two
bands. The arrows run in straight horizontal and vertical lines that do not cross, except once,
where the machine leaves no other way. Dashed amber arrows go back, each bounded by a cap. Dots play out five sample jobs at
once, each in its own color: a box lights up while a dot rests on it, the arrow a dot travels
marches, and the parts of the system the lit states use (tracker, harness, teampack, stack, code
host, database) light up above the drawing. Play, pause, double the speed, or restart with the
buttons above it. Click a state to see what it does and every rule that leaves it, parks and
cancels included, with its guards and the cap it spends. Where each box sits, the route of each
arrow, the words, and the sample jobs live in `dashboard/src/lib/architecture.ts`; a state without
a box shows along the bottom with a warning, and a transition without a route is named in a
warning rather than drawn. The tests fail in both cases, and when two lines cross.

The same actions are JSON endpoints, behind the same token:

| Endpoint | What it does |
|---|---|
| `GET /healthz` | `{"status":"healthy"}` |
| `GET /jobs` | Every job with its spend and, for a merged job, how many unfixed findings wait for a decision; and whether the runtime runs dry |
| `GET /jobs/<id>` | One job, its ledger, its sessions, its review rounds, its findings, and its pull request |
| `GET /jobs/<id>/diff?round=<n>` or `?round=now` | The code a review round saw, or the code now, against where the branch left its base |
| `GET /jobs/<id>/sessions/<n>/transcript` | The job's n-th session, from 1, as steps, with the context of each model call |
| `POST /jobs/<id>/approve`, `/decline`, `/resume`, `/cancel` | 200 when the state machine took it, 409 with the reason when it does not apply |
| `POST /jobs/<id>/findings/<finding>/file` (body `{"note": "..."}`, optional), `/dismiss`, `/undismiss` | A merged job's unfixed finding filed as an issue that starts a job, dismissed, or brought back; 200 with the finding, 409 with the reason when it does not apply, 502 when GitHub refused the issue |
| `GET /interviews` | Every interview with its spend, the people and repositories a new one may name, whether the runtime runs dry, and `off`, the reason interviews are off or null |
| `POST /interviews` (body `{"person", "repo", "flow", "prdName", "prd"}`) | Start an interview; 400 with the problems, 413 for a PRD over 256 KB, 409 while interviews are off |
| `GET /interviews/<id>` | One interview, its PRD and TRD, and its messages |
| `POST /interviews/<id>/messages` (body `{"text": "..."}`), `/retry` | The person's answer, or a failed turn tried again; 409 with the reason when the interview does not wait for it or interviews are off |
| `POST /interviews/<id>/file` (body `{"autoMerge": false, "approval": "not_required"}`) | File the checked TRD as an issue; 409 with the reason when it does not apply, 502 when GitHub refused the issue |
| `POST /interviews/<id>/delete` | Delete an interview that has not been filed; 409 for one that has |
| `POST /dev/jobs`, `POST /dev/jobs/<id>/events` | Dry run only: make a job, or inject an event, for testing |

The dashboard binds to this machine by default. Binding to any other address needs
`DASHBOARD_TOKEN`, checked on every request, the health check included.

### Sharing the dashboard

The token is checked only as an `Authorization` header, which a browser does not send when someone
opens a link, so binding to a public address with a token does not give a person a page to look at.
To show the dashboard to someone else, keep the bind on `127.0.0.1` and put
[Tailscale](https://tailscale.com) in front of it on the server:

```bash
curl -fsSL https://tailscale.com/install.sh | sh
tailscale up --hostname=agentsatwork
tailscale serve --bg 5199
```

`tailscale up` prints a login address to open in a browser. `tailscale serve` proxies
`https://agentsatwork.<tailnet>.ts.net` to `127.0.0.1:5199` for the tailnet only; the first time,
it may ask to turn on HTTPS certificates for the tailnet. `tailscale serve status` shows the
address. Nothing in the server's firewall needs to open, since Tailscale only connects outward.

To let another person in, share the machine from the Tailscale admin console (Machines, the row's
menu, Share). They install Tailscale, sign in with their own account, accept the invite, and open
`/dashboard` at that address. They reach that one machine only, but on the dashboard they can do
everything: approve, decline, resume, cancel, and file findings as issues, which start paid jobs.
Revoke the share to end it, or run `tailscale serve reset` on the server to take the dashboard off
the tailnet.

A VPN that takes over the default route and DNS on the viewer's machine, such as NordVPN, blocks
Tailscale traffic: the `ts.net` name does not resolve and the connection times out. Pause it while
using the dashboard.

## Parks, caps, and the budget

A job parks (`NeedsHuman`) with an exact reason when a loop reaches its cap, the budget runs out, a
session fails in a way recovery does not cover, a protected path is changed, the second decline of
the same finding happens, the code host refuses something after retries, or the pre-job check
fails. Look at the reason on the dashboard, fix what it names, and press Resume.

Before anyone is told of a park, a short read-only session explains it: what happened, in plain
words, and numbered steps saying where to click, what to write, which commands to run, and what
Resume then does and roughly costs. The teampack names the role that runs it (`phases.triage`). The
notification, the comment on the job's issue, and the job's page all carry the explanation, so the
one message arrives a few minutes after the park. It is the only session that may search and fetch
the web, to confirm an outside cause such as an outage. It runs whatever is left of the budget, and
its cost is booked to the job. When it cannot be written (a usage limit, a tool not logged in, an
answer that cannot be read twice), the park is told as before with a line saying why. The park
after an agent tool's usage limit, which resumes by itself, is not explained. A job resumed or
cancelled while its park is being explained is not told of that park at all.

### What a person can do while a job is parked

A job that parks before its pull request exists has its work only on this machine. So at every such
park the runtime commits whatever is uncommitted as one checkpoint commit ("Checkpoint: unfinished
work of parked job <name>", never built or tested) and pushes the job's branch to GitHub with a
plain push, never a force push. It opens no pull request. The issue's comment and the notification
of the park carry the branch's link, and the ledger holds the result as the `publish-work` effect.
Nothing is published in dry run, or when the change touches a protected path. A push GitHub refuses,
because someone pushed newer commits to the branch, changes nothing; the next park tries again.

To fix such a job yourself: fetch the branch, commit your fix (merging a fix from the base branch
is the common case), push it without force, and press Resume. Before any work, the runtime takes
your commits in, by a fast forward or a merge commit, never a rebase or a reset. A deleted branch,
uncommitted changes in the worktree, or commits that conflict with the job's own change nothing and
park the job again with the reason. Rewriting the branch (a force push) is not supported. Right
before the first push the runtime rebases the branch on the base and replaces it on GitHub under a
lease (see "Keeping the branch up to date with the base"); commits you pushed are taken in first.

Whatever people write after a park, on the pull request (comments, reviews, and comments on lines)
or on the job's issue, goes to the first sessions after the resume, before their own instructions.
The coder's and the reviewer's accounts and bots are left out. A hint such as "the test uses the old
API" or "the reviewer is right" is the cheapest way to help a parked job.

Two parks wait for a person's answer: the engineer declined a reviewer's finding a second time, or
the engineer says a person's change request needs a person. For these, Resume is refused while
nothing is new since the park: no comment by a person, no new commit on the branch, and no edit to
the pull request's or the issue's text. The refusal says what to write and where. There is no way
past it but to write, or to push. When GitHub cannot be read, the resume goes on.

The teampack sets the caps and the budget (see [teampack-authoring.md](teampack-authoring.md#caps-and-budget)).
The budget is checked before every session and review round, so the session that crosses a line
runs to its end. Spend is booked from the transcripts on disk. Codex reports no cost, so the dollar
cap does not count its sessions; the token cap does.

An agent tool's rate limit with a known reset time parks the job and resumes it by itself one
minute after the reset. A limit without a time parks until someone resumes it.

GitHub's rate limit parks nothing. It belongs to an account, so when any call meets it, every call
of that account waits until GitHub says it resets (a minute for the short secondary limit): effects
that need GitHub wait without spending an attempt, and the poller and issue intake skip their
rounds, while sessions and builds go on. The dashboard's status line and the log say which account
waits and until when. A call that fails for a passing reason on GitHub's side (a server error, a
connection cut off) is made again up to three times within about ten seconds; a refusal for a
reason, such as a missing permission, fails at once.

A CI fix starts only once every required check has ended, and gets every red one with its log. A
cancelled check counts as red; its log tells the engineer it was cancelled, not failed.

Before that, the job reads the base branch's own CI on the base commit its branch contains, waiting
for that run to end if it is still going (`CheckingBase`). When every test the red checks failed
failed there too, the base is broken, not the job: it waits in `WaitingOnBase`, its page says on
which test and which CI job of the base, and it spends no CI fix attempt and none of its
`job_hours`. Each minute it looks whether that CI job of the base has passed in a newer run; then it
merges the base in, pushes, and the checks run again. The team is told once per broken CI job of the
base when the first job starts waiting, and once when it passes, naming every job that waited.
Nothing else is done about the base: fixing it is a person's call. When only some of the failed
tests fail on the base, or a log names no test (a compile error, lint), or the base has no run of
that commit, the CI fix runs as before, told which tests to leave alone. A repository whose base
branch runs no CI on push never waits.

## The checks after a merge

When a job merges, three checks read the code host's CI runs. None of them changes the job, which
stays `Merged`, and none makes a code change itself.

- **Flaky tests.** A CI job of the pull request that failed and then passed when run again, in the
  same run or in a later merge queue run with no new commit between, was flaky. The repository's
  stack adapter reads which tests failed from the failed job's log (Vitest, Jest, Mocha, and
  `node --test` for node; `dotnet test`; Maven and Gradle). A log naming no test, or more than five,
  is taken for the runner machine and files nothing.
- **Slow suites.** Once the base branch's CI for the merge has ended, the step `slow_tests.step`
  names is timed in each CI job that ran it. A step is over its limit when it is slower than
  `ceiling_seconds`, or, with at least three earlier timings, slower than their median by both
  `trend_percent` and `min_rise_seconds`. When more steps than `max_trend_findings` cross only their
  trend in one merge, none of those is filed; steps over the ceiling always are.
- **The base branch's CI.** The first CI run on the base branch that contains the merge is followed
  until it ends, for up to two hours. When it ends red, the team is told once through the
  notification, and the job's page shows the failed CI jobs. Nothing else is done: that run may hold
  other people's merges too, and a person decides. When no run contains the merge within 15
  minutes, the base branch runs no CI on a push, and there is nothing to follow.

Each flaky test and each slow step is filed as an issue of the repository, assigned to the coder
account, so it becomes a job by itself. Its YAML block says `flow: brownfield`,
`auto_merge: true`, and `approval: not_required`. The issue's text is the runtime's own: the facts,
with links to the failed and passed runs, and general rules for the fix. Company rules come through
the teampack's standards. When the same check found the same test or step before and that issue is
still open, the runtime comments on it instead of filing another. A job taken from an issue a check
filed is never checked itself, so a fix cannot file an issue about itself. Nothing is filed in dry
run; the ledger says what would have been.

Each check's outcome is a row under the merge on the job's page, with links to the CI jobs and the
issues. A check that could not run (the code host could not be read, or it gave up after two hours)
shows as failed with the reason. There is no button to run it again.

## Recovery

The runtime can be killed at any moment. At the next start:

1. What a killed session left running is ended, when its process id and start time still match.
2. Each session that started and never ended is marked interrupted, and its job goes to session
   recovery: the session is resumed when it left a commit, a plan, or a long transcript, and
   otherwise its phase starts again. Past the `session_recoveries` cap, one fresh session is given
   the plan, the commits, and the changed files so far.
3. Effects that were queued run, each at most once per idempotency key.
4. Leftover containers of this runtime root are killed.
5. Ended jobs with something left to clean are cleaned.

A job's worktree is kept across restarts and resumes, with all its work. When the folder is gone
and the branch is not, the folder is made again from the branch. If the database is lost, the work
is not: branches and pull requests are on the code host.

## Postgres, and several runtimes

`database: postgres` with `DATABASE_URL` in the secrets file. The migrations run at start; several
runtimes starting at once against one database run them once. `doctor` reads which migrations
would run, without changing anything.

Several runtimes may share one Postgres database, on one machine or many. Each runtime has a runner
id, its host name and its runtime root, which stays the same across restarts. It holds the jobs it
works on by a lease of five minutes, renewed as it runs, and works only on those: their effects,
their pull requests, their issues, their recovery and cleanup. A job nobody holds, or whose holder's
lease ran out more than two minutes ago, is taken by the next runtime that looks.

What to know before running several:

- A new job belongs to the runtime that made it: an issue goes to the first runtime that reads it.
- A worktree lives on its runtime's machine. A job taken over from a runtime that stopped goes to
  session recovery on the new holder, which fails without the worktree, and parks with that reason.
  Bring the old runtime back, or cancel the job.
- Every runtime's dashboard shows every job and can resume or cancel any of them; the holder runs
  what follows.
- SQLite is for one runtime. Its file must be on a local disk, never a network share.

## Containers

`isolation: container` with `container_image: <image>` in a repository's `.agentsatwork.yml` runs
each agent session and each of the repository's commands of its jobs in a fresh `docker run --rm`
of that image. The container sees only the job's worktree and the job's own home folder
(`jobs/<name>/home`), each at the same path as on the machine, and runs as the runtime's user. The
environment is passed in a file of mode 600 that is deleted after the run. The runtime's own git
and the pre-job check stay on the machine.

The image must hold the repository's toolchain and the agent tool. Docker must be running;
`doctor` checks it. Containers have Docker's default network, since the agent must reach its model
provider. A program with Docker's arguments, such as `podman` behind a `docker` name, also works.

## Notifications

With `notify: { enabled: true, format: slack }` (a Slack incoming webhook) or `format: generic` (a
JSON post of the event, for Teams, Discord, or anything else), the runtime posts once when a job
parks, waits for approval, is handed to a person to merge, merges, or is cancelled, and once more
when the base branch's CI that contains a merge ends red (`base-ci-red`, with the branch, the
commit, and the failed CI jobs as `baseCi`). The post names
the job, its repository, state, and reason, the pull request, and the dashboard. A park's post also
carries its explanation and steps (in the generic format as `explanation`, with the steps as data),
or the line saying why none could be written. One try with a ten-second limit; a failure is logged
and never touches the job. Nothing is posted in dry run.
`agentsatwork doctor --notify` posts a test.

## Logs

Structured log lines go to standard output: every start with its settings, every spec taken or
refused, every transition, effect, and failure. Every ten minutes a line `calls to the code host`
says, per account, how many calls the poller, intake, and each kind of effect made, and what is
left of GitHub's `core` and `graphql` limits. The ledger in the database holds the same for each
job, and is what `GET /jobs/<id>` returns.

The lines are written by [pino](https://getpino.io), one JSON object each in pino's own shape:
`level` as a number (30 info, 50 error), `time` in milliseconds, `pid`, `hostname`, `msg`, and the
line's own fields. Log tools that know pino read them as they are. Under systemd they land in the
journal, and `agentsatwork logs` shows them readably with pino-pretty: the last 50 lines and then
new ones as they come, or from `--since <time>` (any time `journalctl --since` takes, such as
"1 hour ago"), and with `--no-follow` it prints and ends. Reading the journal takes root or the
`systemd-journal` group; setup's service step prints the `usermod` line that adds the runtime's
account, and `doctor` checks it.
