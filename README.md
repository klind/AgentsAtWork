<h1 align="center">AgentsAtWork</h1>

<h2 align="center">A better software factory.</h2>

<p align="center"><b>Agents write the code. Plain code decides everything else.</b></p>

AgentsAtWork is a software factory you run yourself. You hand it a spec, a Markdown file or an
issue, and it drives coding agents through a fixed pipeline until there is a reviewed, green pull
request, and merges it when you allow that.

![A job in review on the dashboard: its steps, cost, turns, where the time went, and its ledger](docs/images/job-running.png)

The runtime is deterministic. Agents write code, review it, and fix what the build, the reviewers,
CI, and people report. Everything else is plain code with a state machine and a ledger: which step
runs next, every push, every pull request, every approval and merge, every cap and budget. No model
output changes a job's state without passing through that code.

It works with the agent tool you already use. Claude Code, Codex, and OpenCode are supported, per
role, so the engineer and the reviewer can run on different tools and models. Node, .NET, and JVM
repositories are supported, and the build and test commands are the repository's own.

`DESIGN.md` is the full design, with every decision and the reason for it.

## How a job runs

1. A spec arrives as an issue assigned to the coder account, filed by a person or by
   `agentsatwork submit`. Every job comes from an issue.
2. The runtime fetches the repository and prepares a worktree for the job alone.
3. An engineer session plans and implements the change (brownfield), or a foundation pass and one
   pass per slice build it after the teampack's reference sample (greenfield).
4. The repository's build and tests run. A failure goes back to the engineer, within a cap.
5. Missing database migrations are added, and test coverage of the changed lines is measured, when
   the repository says how.
6. One or more reviewer sessions review the branch. Findings at or above the teampack's severity go back
   to the engineer, within a cap.
7. The tests are proved: in a throwaway copy the change's code is undone and its new tests run, and
   they must fail. Tests that still pass go back to the engineer, within a cap. This runs again
   before every later push, for that round's change.
8. Optionally a person approves before anything leaves the machine.
9. The runtime pushes and opens the pull request as the coder account, waits for the required
   checks, fixes red CI (or waits, when the same tests fail on the base branch, until the base is
   fixed), answers people's reviews and questions, resolves conflicts, and approves as the reviewer
   account once green.
10. With auto-merge on for the job, it hands the merge to the code host's auto-merge or merge queue.
   Otherwise a person merges.

Every loop has a cap, and every cap parks the job for a person instead of failing it. A parked job
keeps all its work and can be resumed from the dashboard.

## The dashboard

Every job, its state, its pull request, and what it cost, filtered here to one repository:

![The job list: two jobs at work, one waiting for approval and one waiting on CI, and the merged and cancelled jobs before them](docs/images/jobs.png)

A job that waits for a person before its first push. The ledger lists every step the runtime took,
with the time and the cost of each session:

![A job waiting for approval, with its ledger](docs/images/job-awaiting-approval.png)

The Architecture page draws the state machine itself, every state and every transition, and plays a
few jobs through it:

![The state machine on the Architecture page](docs/images/architecture.png)

## Requirements

- Node.js 24 or later.
- git, and the GitHub CLI `gh`.
- At least one agent tool installed: `claude`, `codex`, or `opencode`. Each job runs on the
  subscription of the person whose issue it is, installed with `agentsatwork people add <email>`.
- Two GitHub accounts, a coder and a reviewer, each with a token for the target repositories. The
  author of a pull request cannot approve it, so one account is not enough. A fine-grained token
  is the narrowest; GitHub offers no fine-grained token for a repository owned by another personal
  account, where a classic token with the `repo` scope is the way.
- The toolchain of each target repository on the machine, or Docker with an image that holds it.

## Install

```sh
git clone https://github.com/klind/AgentsAtWork.git
cd AgentsAtWork
npm ci
npm run build
```

The command is then `node dist/runtime/cli.js`. `npm link` puts it on your PATH as `agentsatwork`.

## Quick start

On a Linux server, `agentsatwork setup` walks you through all of it, step by step, and can be
stopped and run again at any time. [docs/getting-started.md](docs/getting-started.md) follows it
from nothing to a first dry-run job and a first real merge. By hand:

1. Copy `agentsatwork.example.yaml` to `agentsatwork.yaml` and edit it. Every setting must be
   written; there are no hidden defaults. Keep `dry_run: true` for a first run.
2. Create the secrets file the config names (by default `~/.config/agentsatwork/env`), mode 600:

   ```sh
   CODER_PAT=github_pat_...
   REVIEWER_PAT=github_pat_...
   ```

3. Add a `.agentsatwork.yml` to the default branch of each target repository. See
   [docs/operations.md](docs/operations.md#the-repository-config) for its keys.
4. Copy `teampacks/example` to a folder of your own, point `teampack:` at it, and set the harness and model
   of each role. See [docs/teampack-authoring.md](docs/teampack-authoring.md).
5. Add each person whose issues become jobs, with their own login to each agent tool the teampack
   uses. For Claude Code they run `claude setup-token` on their own machine and send you the token:

   ```sh
   agentsatwork people add dana@acme.example
   ```

6. Check the setup. `doctor` prints the fix under every failure. It changes nothing, and tries
   each person's logins with a session of one turn:

   ```sh
   agentsatwork doctor
   ```

7. Start the runtime in the foreground. The dashboard is at `http://127.0.0.1:5199/dashboard`:

   ```sh
   agentsatwork start
   ```

8. Hand it a spec. `submit` files it as an issue on the spec's repository with your own `gh` login,
   assigned to the coder account, and the runtime takes it within a minute:

   ```sh
   agentsatwork submit my-change.md
   ```

A spec is Markdown with front matter. Every key that changes what the runtime does must be written:

```markdown
---
title: Add a health endpoint
repo: acme/api
flow: brownfield      # brownfield (existing code) or greenfield (new module from the sample)
auto_merge: false     # true lets the pipeline merge once approved and green
approval: required    # required stops the job for a person before its first push
---

What to build and why, in as much detail as you have.
```

The issue `submit` files starts with a ```yaml block holding `flow`, `auto_merge`, and `approval`; the title and the repository come from the issue. An issue written by hand in that shape
works the same way.

`agentsatwork onboard --harness <tool>` walks you through all of the above in your own agent tool.

## Dry run

With `dry_run: true`, all the work on your machine is real: the fetch, the worktree, the agent
sessions, the build and the tests. What would leave the machine is written to the ledger instead:
the push, the pull request, reviews, comments, the merge, and notifications. A dry run therefore
still spends money on agent sessions. Set `dry_run: false` when you trust the setup.

## Commands

| Command | What it does |
|---|---|
| `setup` | Walk through setting up a Linux server, step by step; run it again at any time |
| `start` | Run the runtime in the foreground until it is interrupted |
| `doctor` | Check the setup and say what is wrong and how to fix it; changes nothing. `--notify` also posts a test notification |
| `logs` | Follow the runtime's log, readably. `--since <time>` and `--no-follow` |
| `people add <email>` | Add a person whose issues become jobs, or renew their agent logins |
| `submit <file>` | Check a spec and file it as an issue assigned to the pipeline, with your own `gh` login |
| `draft` | Turn an idea into a PRD, in your own agent tool |
| `interview` | Interview for a TRD, validate it against the PRD, and offer to submit it |
| `validate` | Check a TRD covers its PRD |
| `plan` | Plan a change to existing code, and offer to submit the plan |
| `onboard` | Set up a teampack, the configs, and a first job |
| `shims <folder>` | Write shims that start the conversations from inside your tool |

The conversations need `--harness claude-code`, `codex`, or `opencode`. Every other option is listed
by `agentsatwork --help`. `--config <path>` reads another config file than `agentsatwork.yaml` in
the current folder; there is no other place the runtime looks.

## What host mode protects, and what it does not

By default a job's sessions and commands run directly on the machine, as the user that runs the
runtime. The runtime keeps credentials away from agents: a session never sees the code host tokens
or the secrets file, gets no gh or git login, and every push, pull request, and merge is done by the
runtime itself. Each agent tool is given a deny list: no `git push`, no `gh`, no `curl`, `wget`,
`ssh`, or `scp`, no web access, no reading of SSH keys or credential files, and a read-only role may
not change files. The one exception to web access is the read-only session that explains a parked
job, which may search and fetch the web to confirm an outside cause such as an outage.

A deny list blocks only what someone thought of. An agent in host mode can still run any other
program, read any file your user can read that is not on the list, and reach the network through a
program nobody listed. The build and test commands run code an agent wrote. For a repository you do
not trust, run the runtime on a dedicated machine, or set `isolation: container` in its
`.agentsatwork.yml` so every session and command runs in a container that sees only the job's
worktree.

## Telemetry

Off, and nothing is collected. The `telemetry` setting exists so the promise is fixed before any
collector does: when it is built, `enabled: true` will share one anonymous record per finished job
(flow, stack, harness, outcome, durations, rounds, version), never repository names, spec text,
code, paths, identities, or costs. Until then the setting has no effect.

## Documentation

- [docs/operations.md](docs/operations.md): running the runtime. Config, secrets, the repository
  config, the runtime folder, the dashboard, recovery, Postgres and several runtimes, containers,
  notifications, issue intake.
- [docs/teampack-authoring.md](docs/teampack-authoring.md): writing a teampack. Roles, agents, prompts,
  standards, skills, samples, caps, and budget.
- [docs/adapters.md](docs/adapters.md): adding a harness, a stack, or a code host, and the
  conformance suites every adapter passes.
- `DESIGN.md`: the design and every decision behind it.

## Developing

```sh
npm run typecheck
npm test                 # every test, on SQLite
npm run test:postgres    # the store, effect, intake, and poller tests on Postgres (PGlite, no server)
```

CI runs all three, plus `npm run build`, on every push and pull request.

## License

Apache-2.0, copyright 2026 Kristian Lind. See [LICENSE](LICENSE). If you redistribute AgentsAtWork or a work based on it, keep the [NOTICE](NOTICE) file with it, as the license requires.
