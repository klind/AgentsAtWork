# Getting started

From nothing to a first dry-run job on a playground repository, then a first real merge. This page
follows `agentsatwork setup` step for step; when the two disagree, that is a bug in one of them.

Everything happens on the server that will run AgentsAtWork, over SSH. The first dry run then proves
that machine's toolchains, agent logins, and disk at once.

## What you need before you start

- A Linux server with systemd that you reach over SSH, and someone who may use `sudo` on it. Setup
  never uses `sudo` itself; it prints the lines for that person to run.
- A repository of your own to try the pipeline on, the playground (below).
- Two GitHub accounts made for the pipeline, the coder and the reviewer, each with its own email
  (below).
- A subscription to the agent tool your team uses (Claude Code, Codex, or OpenCode) for every person
  whose issues become jobs.

## Before setup: Node 24 and git

Setup runs on Node, so Node 24 or newer must be on the server before it can start, and git to
clone AgentsAtWork. On Ubuntu or Debian, the person who may use `sudo` runs these. The
distribution's own `nodejs` is too old (Ubuntu 26.04 has Node 22), so Node comes from NodeSource,
which nodejs.org lists:

```sh
sudo apt update && sudo apt install -y curl git
curl -fsSL https://deb.nodesource.com/setup_24.x -o nodesource_setup.sh
sudo bash nodesource_setup.sh && sudo apt install -y nodejs
node --version
```

The last line prints `v24` or newer. On another distribution, see
[nodejs.org/en/download](https://nodejs.org/en/download) and
[git-scm.com/downloads](https://git-scm.com/downloads).

`gh` is the GitHub CLI, and AgentsAtWork needs version 2.48 or newer (it reads lists from GitHub
with `gh api --paginate --slurp`). The distribution's own `gh` package can be older, so it comes
from GitHub's own apt repository, as
[GitHub's install page](https://github.com/cli/cli/blob/trunk/docs/install_linux.md) shows:

```sh
sudo mkdir -p -m 755 /etc/apt/keyrings
curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg | sudo tee /etc/apt/keyrings/githubcli-archive-keyring.gpg > /dev/null
sudo chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" | sudo tee /etc/apt/sources.list.d/github-cli.list > /dev/null
sudo apt update && sudo apt install -y gh
gh --version
```

The last line prints `gh version 2.48.0` or newer. An older `gh` installed from the distribution is
replaced by the same lines. Setup checks the version with the other programs in step 4.

## 1. The account

The runtime runs as an account made for it, which holds nothing else: the clone, the agent logins,
the secrets file, and the service all belong to it, so an agent reaches nothing of a person's. The
person who may use `sudo` makes it (any name fits, such as a company rule's `svc-agents`):

```sh
sudo useradd --create-home --shell /bin/bash agentsatwork
```

Then switch to it. Type this line on its own: it opens a new shell, and lines pasted with it run
only after that shell ends.

```sh
sudo -iu agentsatwork
```

As that account, clone AgentsAtWork and build it in its home folder:

```sh
git clone https://github.com/klind/AgentsAtWork.git
cd AgentsAtWork && npm ci && npm run build
npm config set prefix ~/.local && npm link && cd ..
```

The account cannot write the system's npm folder, so `npm link` puts the command in `~/.local/bin`.
That folder is on the `PATH` only from the next login, so `agentsatwork` is not found yet. Leave
the account:

```sh
exit
```

Switch to it again, on its own line as before:

```sh
sudo -iu agentsatwork
```

Then start setup from the folder where the runtime's config should live (the home folder is fine):

```sh
agentsatwork setup
```

Setup asks for the account's name first and writes it as `runtime_user` in `agentsatwork.yaml`.
From then on `setup`, `doctor`, `start`, and `people add` refuse to run as any other account.

Setup can be stopped at any step and run again: each run checks every step from the top and starts
at the first that does not hold. What you entered is in the files it wrote, so nothing is asked
twice. Many steps wait on other people (an organization owner approving a token, a `sudo` line, a
colleague's token); stop there and run `agentsatwork setup` again later.

## 2. Where things live

Setup writes the settings that have a working value: the secrets file `env` beside the config (mode
600), the runtime's state in `state`, SQLite as the database, `dry_run: true`, one job at a time,
`PATH` and `HOME` for builds and sessions, the dashboard on `127.0.0.1:5199`, notifications and
telemetry off, the teampack as a plain folder (`teampack_repo: none`), and the teampack learning
job off. Edit any of them in `agentsatwork.yaml` later; [operations.md](operations.md) says
what each does.

## 3. The teampack

Setup asks which agent tool your team uses, from a numbered list of `claude-code`, `codex`, and
`opencode` (type the number or the name), and then each role's model: the engineer, the reviewer,
the test-engineer, the interviewer (the dashboard's interviews), and the learner. For Claude Code it suggests the example teampack's own models, and Enter takes
them. For Codex and OpenCode it suggests none, since
which models work depends on your plan or provider; name them as the tool knows them (OpenCode's as
`provider/model`), from the tool's own list of models.

Setup then copies the example teampack to `teampack/` beside the config, with every role on that tool.
Roles on different tools are an edit of `teampack/teampack.yaml`. `agentsatwork onboard --harness <tool>`
later makes the teampack your team's own: standards, a golden sample, reviewers. See
[teampack-authoring.md](teampack-authoring.md).

## 4. Programs

Setup checks for Node 24, git, `gh` 2.48 or newer, and the agent tool the teampack's roles use, as the runtime's
account finds them on the `PATH` the sessions get. When Claude Code or Codex is missing, setup
offers to install it there and then, as the runtime's account and without `sudo`, with the tool's
own installer; Enter says yes:

```sh
curl -fsSL https://claude.ai/install.sh | bash   # Claude Code
npm install -g @openai/codex                     # Codex
```

Both put the program in `~/.local/bin`, beside the `agentsatwork` command. Every program still
missing (OpenCode, or a tool whose install you declined) is named in one stop, with a link to its
own install page, such as [OpenCode's](https://opencode.ai/docs/). Install agent tools as the
runtime's account, not as root, so they are its own and on its `PATH`.
You do not sign in to the agent tool as that account: every job runs on a person's own login, added
in step 10.

## 5. The playground

The first jobs run in one GitHub repository of your choice, the playground. Any repository works,
and while `dry_run` is on nothing is pushed or opened in it.

We recommend a copy of one of your own repositories: the agents work on code like yours, and the
original is never touched. Once you are comfortable, switch to your real repositories, or add
them beside it ([below](#your-own-repositories)). In the playground:

- turn on GitHub Actions (it is off on a fork) and add the secrets its CI uses;
- give the coder and the reviewer accounts the Write role;
- add a branch ruleset on the default branch with the CI's checks required;
- turn on "Allow auto-merge" in the settings;
- create the label `aaw: auto-merge` (`gh label create 'aaw: auto-merge' --repo <owner/name>`).

Setup asks for the playground as `owner/name`, the part of its address after `github.com/`: for
`https://github.com/acme/api`, type `acme/api` (the whole address is taken too). It checks each of
the settings above with `doctor`'s own checks, naming what is missing.

## 6 and 7. The coder and the reviewer

The coder pushes the agents' commits and opens the pull requests. The reviewer approves them:
GitHub refuses an approval by a pull request's author, so it is a second account. Both are accounts
of their own, with their own email, never a person's.

For each, setup asks for the account's GitHub username (as in `github.com/<username>`) and prints a
link that opens GitHub's new fine-grained token page with the name, a year's expiry, the
playground's owner, and the permissions filled in. Sign in to GitHub as that account (a private
browser window keeps you signed in as yourself in the other), open the link, check that the
resource owner is the playground's owner, choose "Only select repositories" and the playground (the
link cannot choose them), check the permissions, and generate the token. Paste it into setup at
its prompt and press Enter: each character shows as a star, the token itself is never shown, and
it goes into the secrets file. Paste it only there, never at another question.

- Coder: Contents, Pull requests, and Issues read and write; Actions, Checks, and Commit statuses
  read.
- Reviewer: Pull requests read and write; Contents read.

Setup checks that the token is of the right account and reaches the playground. Two failures are
fixed on GitHub, not with a new token, so setup keeps the token, stops, and checks it again on the
next run without asking:

- the account may not push, or has no write access: give it the Write role on the playground
  (Settings, Collaborators and teams). Being a member of the organization often gives only Read;
- the token "reads only what anyone may read": in an organization that approves fine-grained
  tokens, the token shows as Pending until an owner approves it under the organization's
  Settings, Personal access tokens, Pending requests.

Once the coder's token holds, setup asks for the name and email the agents' commits carry, and
writes them into the account's own git config (`git config --global`). Press Enter twice to take
what it offers: the coder's username and its GitHub private address,
`<id>+<username>@users.noreply.github.com`, so GitHub links the commits to the coder account and no
real address goes into the history. Without a name and email every commit fails, and a job stops at
the push with its work uncommitted. Doctor checks them on every run.

## 8. The repository config

The playground needs an `.agentsatwork.yml` on its default branch. When there is none, setup clones
the playground, detects the stack, proposes the build and test commands for you to confirm, and
writes the proposal to `proposed.agentsatwork.yml` beside the config. Read it, commit it to the
default branch as `.agentsatwork.yml`, and run setup again. Setup writes nothing to GitHub. The
proposal asks for a person's approval before each job's first push;
[operations.md](operations.md#the-repository-config) explains every key.

## 9. The playground's settings

Setup checks the ruleset, auto-merge, the label, and the reviewer's access with `doctor`'s checks.
Each failure names what to change; a person with admin rights on the playground does it.

## 10. You, the first person

Every job runs on the agent logins of the person whose issue it is, so each person's own
subscription pays for their jobs and what each spent shows on the dashboard's People page. Setup
adds you with `agentsatwork people add`: your email, your own GitHub username (the account you open
issues with, never the coder's or the reviewer's), and your login to each agent tool. For Claude
Code, run this on your own machine, signed in to your own subscription, and paste the token it
prints:

```sh
claude setup-token
```

For Codex or OpenCode, setup runs the tool's own login, which prints a link and a code that you open
and enter on your own machine. Each login is tried with a session of one turn before it is kept.
Add colleagues the same way later, with `agentsatwork people add <their email>`.

## 11. Doctor

Setup runs every check of `agentsatwork doctor` and stops at any that fails, with the fix under it.

## 12. The service

Your setup is almost complete. One last thing: the runtime runs as a service, so it starts when the
server starts and starts again if it stops. Setup writes `agentsatwork.service` into the account's
home folder. Installing it needs root, which the runtime's account does not have on purpose, so a
user with root access (root, or an account that may use `sudo`) runs these lines in another
terminal, for example a second SSH session to the server, while setup waits:

```sh
sudo cp ~agentsatwork/agentsatwork.service /etc/systemd/system/agentsatwork.service
sudo systemctl daemon-reload
sudo systemctl enable --now agentsatwork
sudo usermod -aG systemd-journal agentsatwork
```

The last line lets the runtime's account read the service's log, and nothing more. Then press
Enter in setup. Setup checks that the service runs and the dashboard answers.

To follow the runtime's log readably, run this as the runtime's account (from its next login after
the `usermod` line); Ctrl-C stops it:

```sh
agentsatwork logs
```

It shows the last 50 lines and follows new ones. `--since "1 hour ago"` starts from a time instead,
and `--no-follow` prints and ends. The log itself is pino's JSON, one object per line, which log
tools read as it is: `journalctl -u agentsatwork` shows it raw.

## The dashboard

The dashboard listens on the server only. Reach it through an SSH tunnel: run this on your own
machine, not on the server, with the user and the address you SSH to the server with (and
`-i <key file>` if you use a key), then open `http://127.0.0.1:5199/dashboard`. It prints nothing
and keeps running while the tunnel is open; Ctrl-C closes it.

```sh
ssh -N -L 5199:127.0.0.1:5199 <user>@<server address>
```

To open it to the team, put it behind the company's own HTTPS reverse proxy (nginx, Caddy): the
dashboard keeps listening on `127.0.0.1`, the proxy forwards to it and holds the certificate, and
`DASHBOARD_TOKEN` in the secrets file guards it. The proxy then sends
`Authorization: Bearer <token>`, or each person does. Never open it in plain HTTP: the token would
cross the network readable, and the dashboard can resume and cancel jobs.

## The first job, a dry run

On GitHub, as yourself, open an issue in the playground, assign it to the coder account, and start
its text with this block:

````markdown
```yaml
flow: brownfield
auto_merge: false
approval: required
```

What to change and why, in as much detail as you have. Something small for the first one: a
health endpoint, a missing test.
````

The runtime takes it within a minute. You are its author, so it runs on your own agent logins. With
`dry_run: true` all the work on the server is real (the fetch, the agent sessions, the build and
tests); what would leave the server (the push, the pull request, the comments on the issue) is
written to the job's ledger and the log instead. Follow it on the dashboard.

## The first real merge

When the dry runs look right, set `dry_run: false` in `agentsatwork.yaml`, restart the service
(`sudo systemctl restart agentsatwork`), and open another issue. The job pushes, opens a pull
request, waits for your approval before the first push, and with `auto_merge: true` in the issue's
block merges once it is approved and green.

## Your own repositories

When you are comfortable with how the pipeline works in the playground, move on to the
repositories you mean it for. `repos` in `agentsatwork.yaml` is the list of repositories it works
in: replace the playground with them, or add them beside it. Each needs what the playground
needed: its own committed `.agentsatwork.yml`, the coder and the reviewer with the Write role,
GitHub Actions with a ruleset requiring its checks, "Allow auto-merge", and the auto-merge label its `.agentsatwork.yml` names (`aaw: auto-merge`
by default).
Run `agentsatwork doctor` to check them, then restart the service
(`sudo systemctl restart agentsatwork`).
