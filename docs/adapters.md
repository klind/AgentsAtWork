# Writing an adapter

Everything outside the runtime that it talks to sits behind an adapter interface: the coding-agent
tool (harness), the technology stack, the code host (forge), and the issue tracker. The runtime
never calls a tool or a service directly, so supporting a new one means writing one adapter and
registering it. The state machine, the safety rules, and the ledger do not change.

| Kind | Interface | Registered in | Chosen by |
|---|---|---|---|
| Harness | `src/adapters/harness/harness.ts` | `HARNESSES` in `src/adapters/harness/harnesses.ts` | a role's `harness` in `teampack.yaml`; `--harness` of a conversation |
| Stack | `src/adapters/stack/stack.ts` | `STACKS` in `src/adapters/stack/stacks.ts` | `stack` in a repository's `.agentsatwork.yml` |
| Forge | `src/adapters/forge/forge.ts` | `forge.kind` in `src/runtime/config/config.ts`, built in `src/runtime/runtime.ts` and `src/runtime/cli.ts` | `forge.kind` in `agentsatwork.yaml` |
| Tracker | `src/adapters/tracker/tracker.ts` | `tracker.kind` in `src/runtime/config/config.ts`, built in `src/runtime/runtime.ts` | `tracker.kind` in `agentsatwork.yaml` |

Built today: harnesses `claude-code`, `codex`, `opencode`; stacks `node`, `dotnet`, `jvm`; the forge
and the tracker for GitHub, both through the `gh` CLI.

Two rules hold for every adapter:

- **An adapter does what it is told.** Every decision (what runs next, whether a write may happen,
  whether dry run withholds it, whether a cap is reached) is the runtime's, made before the adapter
  is called. An adapter never retries on its own judgment, never decides a job's state, and never
  reads the runtime config.
- **Every process goes through the `Executor`.** An adapter that starts a program calls
  `executor.run`, never `child_process` directly. This is how host and container isolation share
  one code path, and how tests replace the program with a recorded output. The environment a
  process gets is exactly the `env` handed in; nothing is inherited.

## Harness adapters

A harness adapter runs one headless session of a coding-agent CLI, streams its transcript to disk,
and turns what the tool printed into a `SessionResult`.

```ts
interface HarnessAdapter {
  readonly id: string;
  capabilities(): HarnessCapabilities;
  check(context): Promise<CheckLine[]>;
  run(request: SessionRequest, signal?: AbortSignal): Promise<SessionResult>;
  reconstruct(transcriptPath: string): SessionResult | null;
  view(transcript: string, cwd: string | null): TranscriptView;
  interactive(request: InteractiveRequest): Promise<number>;
}
```

**`capabilities()`** states what the tool can do and report: `resume`, whether the caller chooses
the session id (`sessionId`), `systemPrompt`, `reportsCostUsd`, and `reportsTokens`. Turns and wall
clock are required of every harness, so a budget always holds. The runtime enforces only the budget
levels a harness reports, and `doctor` prints them.

**`check()`** says whether a session could start right now, as seen from the environment a session
gets: the program is there, and it is logged in. It must cost nothing: never start a session to
find out. `doctor` prints the lines, and the pre-job check parks a job on the first failure.

**`run()`** runs one session to its end:

- Start the tool in `request.cwd` (the job's worktree) with `request.env` and nothing else. Give it
  `request.prompt` as the task (on standard input where the tool allows, since a command line is
  visible to every user of the machine) and `request.systemPrompt` as its system prompt or
  developer instructions.
- Resume `request.resumeSessionId` when given; otherwise start new, with `request.sessionId` when
  the tool lets the caller choose the id.
- When the tool assigns its own id, call `request.onSessionId` as soon as the first event names it,
  so the runtime records it before the session does any work and can resume it after a crash.
- Append every line the tool prints to `request.transcriptPath` as it arrives, so a killed session
  leaves a complete prefix. Pass each line through `redactLine` (`src/adapters/harness/redact.ts`)
  first, which hides what looks like a credential and leaves every other line as it came: the
  transcript is shown on the dashboard.
- Apply the role's permissions: everything a session may not do is denied in the tool's own
  settings (see below). Nobody answers a permission prompt in a headless session, so the tool must
  never wait for one.
- Let the session search and fetch the web only when `request.web` is true, which the runtime sets
  for the park triage alone. Nothing else is loosened with it: the shell's network tools stay
  denied.
- Stop the session at `role.maxTurns` and at `timeoutMs`, and on `signal`.
- Resolve with the result: `isError` and an `errorKind` of `max-turns`, `rate-limit` (with
  `rateLimitResetAt` when the tool says when), `timeout`, or `other`; the turns of this run; the
  final answer as `resultText`; and the cost and tokens of the whole session so far when the tool
  reports them. A resumed run reports the whole session, not only its own part, since spend is
  combined by taking the largest figure per session id. Reject only when the tool could not be
  started at all.

**`reconstruct()`** reads a transcript on disk and returns the result the live run would have
returned, for a session the runtime did not see end. Null when the file is missing or holds no
result.

**`view()`** turns a transcript into what the job's page on the dashboard shows: `steps`, one per
message, tool call, or error, each with a one-line `title` ("Read src/health.ts", "Ran npm test"),
the whole input and output as `detail`, and `failed`; and `context`, the context each model call
read with the model's limit, or null when the tool does not report it per call. Paths under `cwd`
are shown relative to it. The helpers in `src/adapters/harness/view.ts` word the titles the same
for every tool. It must not throw on a transcript cut off mid-session.

**`interactive()`** opens the tool in the person's own terminal for a conversation, with the
conversation script as (an addition to) its system prompt and the opener as the first message, and
resolves with its exit code. `runInTerminal` in `src/adapters/harness/interactive.ts` does the
terminal part. The person's own settings apply here: it is their tool, and it asks them before it
writes.

### What every session must be denied

The runtime builds the session's environment without any code host credential, points
`GH_CONFIG_DIR` at an empty folder, and turns off git's system config, prompts, and ssh. The
adapter adds the tool's own permission settings, derived from `role.readOnly` and
`request.secretPaths`:

- every role: no `git push`, `git -C`, `gh`, `curl`, `wget`, `ssh`, or `scp`; no web fetch or
  search, but for the park triage (`request.web`); no reading of `request.secretPaths`, SSH keys, gh's config, or the tool's own credential
  file; no features that reach outside the job (schedules, remote sessions, messages to other
  sessions, other worktrees, sub-agents where the tool's are not held to the same rules);
- a read-only role: no editing tools, no `git add`, no `git commit`;
- a writing role: edits only inside its worktree, and whatever a commit needs to write.

Ignore the person's own config of the tool where it has a switch for that, so a hook or an allow
rule of whoever runs the runtime never reaches a session.

### Notes on the built adapters

- **Claude Code** (`claude -p --output-format stream-json`): chooses the session id, reports cost
  and tokens. The permissions go in `--settings` with `--setting-sources project`, so the
  operator's own settings stay out; `--permission-prompts none`.
- **Codex** (`codex exec --json`, resumed with `codex exec resume <thread id>`): assigns its own
  thread id, reports tokens but no cost. The role prompt is `developer_instructions`. Permissions
  are a permission profile on the command line: reads everywhere but the secrets, writes in the
  worktree and the git folders a commit needs, network off. `--ignore-user-config` and
  `--ignore-rules` keep the person's config out. Turns are counted as each command, file change, or
  message the stream shows.
- **OpenCode** (`opencode run --format json --agent agentsatwork`, resumed with `--session <id>`):
  assigns its own id, reports cost and tokens per model call. The agent is defined in
  `OPENCODE_CONFIG_CONTENT`, which wins over every config file, with every permission set so none
  is left at "ask". The totals of a resumed session come from `opencode export <id>` after each run.
  OpenCode retries a usage limit silently and without end, so the adapter reads its error log on
  standard error and ends the session at the first rate or usage limit. OpenCode has printed a
  provider key in an error, which is why every adapter now hides credentials. Its `view` is read
  from OpenCode's code, not from a real session.

### Adding a harness

1. Write the adapter under `src/adapters/harness/<id>/`, with its stream parser apart from the
   process handling so both can be tested alone.
2. Register it in `HARNESSES`.
3. Add it to `SHIM_HARNESSES` and the shim writer in `src/conversations/shims.ts`, if the tool has a
   way to start a conversation from inside it.
4. Record a real session of the tool (a short one that writes a file and commits) and keep it under
   `test/adapters/harness/fixtures/`. Tests built on recorded output catch what tests built on a
   reading of the documentation miss.
5. Add its fixture to the conformance suite, `test/adapters/harness/conformance.test.ts`: a
   finished session, a session that keeps taking turns, the session id, and the final answer. The
   suite fails while a registered harness has no fixture.
6. Write the adapter's own tests: the command line, the permissions, the stream parsing, rate
   limits, `check`, and `view` on the recorded session.

The conformance suite checks, for every registered harness: its id, that it can resume, a finished
session with its answer and transcript, the same result rebuilt from disk, the turn cap, the
timeout, that a tool-assigned session id is handed back through `onSessionId`, and that it reports
the cost and tokens its capabilities promise.

## Stack adapters

The commands themselves belong to the repository: build, test, migration, and coverage lines are in
its `.agentsatwork.yml`. A stack adapter recognizes the stack's projects and reads its tools' logs.

```ts
interface StackAdapter {
  readonly id: string;
  detect(repoRoot: string): Promise<boolean>;
  build(ctx: RepoContext): Promise<GateResult>;
  test(ctx: RepoContext): Promise<GateResult>;
  migrate(ctx: RepoContext): Promise<{ applicable: boolean; result?: GateResult }>;
  trimLog(raw: string): string;
  failedTests(log: string): FailedTest[];
}
```

- **`detect`** answers whether a folder looks like a project of the stack, from the files at its
  root. `doctor` uses it to check a repository's `stack` and the teampack's reference samples.
- **`build`, `test`, `migrate`** run the repository's lines. `commandGates` in
  `src/adapters/stack/commands.ts` does this the same way for every stack: a gate passes when its
  line exits 0 within `timeout_min`, and `migrate` runs the add line only when the check line exits
  non-zero. `migrate` runs after every passing build, so it must stay cheap.
- **`trimLog`** cuts a build, test, or CI log down to what fits in a prompt: the block from the
  first error line, when it is not already in the tail, then the last 400 lines, with terminal
  colors removed. `trimmer(regex)` in `src/adapters/stack/trim.ts` builds it from the stack's error
  signature.
- **`failedTests`** names the tests a CI job's log says failed, each with the lines the runner
  printed about it, for the flaky-test check after a merge. `failedTestsIn(log, readers)` in
  `src/adapters/stack/failed-tests.ts` takes GitHub's times and terminal colors off each line, asks
  each `Reader` whether the line names a failed test, and keeps each test once. A log no reader
  recognizes names no test, which files nothing, so an empty list is always safe.

A new stack is usually this much:

```ts
const goTest: Reader = (line) => /^\s*--- FAIL: (\S+)/.exec(line)?.[1] ?? null;

export const goStack: StackAdapter = {
  id: 'go',
  detect: async (root) => existsSync(join(root, 'go.mod')),
  ...commandGates,
  trimLog: trimmer(/^--- FAIL|^FAIL\s|\.go:\d+:\d+: /),
  failedTests: (log) => failedTestsIn(log, [goTest]),
};
```

### Adding a stack

1. Write the adapter under `src/adapters/stack/<id>/` and register it in `STACKS`.
2. Add its fixture to `test/adapters/stack/conformance.test.ts`: a file that marks a project of the
   stack, one that marks another stack's, and a real failure line of its tools. The suite fails
   while a registered stack has no fixture.
3. Test the error signature against real logs of the stack's compiler, build tool, and test runner,
   and its readers against real CI logs of its test runners, as
   `test/adapters/stack/failed-tests.test.ts` does.
4. To support greenfield jobs on it, add a reference sample at `samples/<id>/` in a teampack.

The conformance suite checks, for every registered stack: its id, that it recognizes its own
projects and not another stack's, that the gates run the repository's lines and fail on a non-zero
exit, the migration step's three cases, and the log trimmer on a long and a short log.

## Forge adapters

The forge is the code host: where the code, the pull requests, and the checks are. The runtime
makes two forge adapters from one implementation, one with the coder's token and one with the
reviewer's, since the author of a pull request cannot approve it.

The interface, in `src/adapters/forge/forge.ts`, has four groups, and an optional fifth:

- **Code and pull requests:** `remoteUrl`, `push` (never a force push, but for the first push of a branch rebased right before it, which takes a lease: `--force-with-lease` held to where the branch stood), `openPullRequest` (returning
  the open one when the branch already has it), `status`, `closePullRequest`, `approvePullRequest`
  (at the reviewed commit), `requiredChecks`, `changedFiles`, `comment`, `failedCheckLog`,
  `pullRequestText` and `editPullRequest` (the title, the description, or both, for the
  description kept current after each round; GitHub's goes through the REST API, since `gh pr edit`
  needs the read:org scope).
- **Merging:** `mergeWay` (the merge queue, or auto-merge with the first method the repository
  allows of squash, merge, and rebase), `enableAutoMerge`, `enqueue`, `inMergeQueue`.
- **People's reviews:** `reviews` (oldest first, with their line comments), `replyToReviewComment`.
- **For `doctor`, read-only:** `identity`, `repository`, `admitted`, `fileOnBranch`, `hasLabel`.
- **`ci`, for the checks after a merge, read-only:** `mergeCommit` (null while the host names
  none), `commitTimes` (of the pull request's commits, oldest first), `runs` (newest first, by
  branch, event, head commit, and creation time), `jobs` (of one attempt of a run, with their
  steps' start and end times), `jobLog`, and `contains` (whether a commit is another or comes after
  it). A host without it leaves `ci` out, and the three checks say they skipped.

`remoteUrl` may carry a credential: the runtime hands it to git for one command and never writes it
to a git config. A `ForgeError` never contains a token. Writes are called only after the dry-run
gate and the safety checks; the adapter never checks them itself.

To add a code host: implement the interface, add its `kind` to `forge` in
`src/runtime/config/config.ts`, build it where `githubForge` is built in `src/runtime/runtime.ts`
and `src/runtime/cli.ts`, and test it against a stand-in of the host's CLI or API as
`test/adapters/forge/github.test.ts` does.

## Tracker adapters

The tracker turns issues assigned to the coder account into jobs and tells each issue how its job
is doing. The interface, in `src/adapters/tracker/tracker.ts`: `assignedIssues`, `issueState`,
`comment`, `unassign`, `close`, `labels`, `editLabels`, `createLabel`, and the optional
`createIssue`, which files a flaky test or a slow step found after a merge, assigned to the coder
account; a tracker without it leaves those checks skipped. For work handed in as a parent issue
with sub-issues: `subIssues` (in the parent's order, each with its repository, state, and
assignees), `blockedBy` (the issues marked as blocking one, wherever they are), and `assign`, which
adds the coder account to a sub-issue as it is taken. For the files attached to an issue:
`attachments` lists them in the order they appear in the text, and `download` fetches one, reading
no more than the `room` the runtime gives for its kind and answering `refused` with `kind`, `size`,
or `gone` when it is not taken; a failure that may pass throws `ForgeError`, and the issue is read
again at the next round. The GitHub adapter sends the token only to github.com and follows
redirects one by one; an image is fetched from the signed address in GitHub's rendering of the
issue. Issues are named by their repository and number. Adding one follows the forge: a `kind` in the config's `tracker`, built in
`src/runtime/runtime.ts`, with tests against a stand-in.

## Executors

Not an adapter an adopter adds, but the seam beneath all of them. `Executor` in
`src/runtime/executor/executor.ts` runs one process to its end: `shell` for a repository's command
line, `argv` for a program with no shell in between, the whole environment given, standard input
optional, output streamed through `onOutput`, and the process with everything it started killed at
the timeout or on abort. `host.ts` runs on the machine; `container.ts` runs each process in a fresh
container of the repository's image. A harness or stack adapter written against the interface works
in both without change.
