import type { Executor } from '../../../runtime/executor/executor.js';
import { GitError, pushHead } from '../../../runtime/git.js';
import { AccountCalls, passingFailure, rateLimitIn, RETRY_DELAYS_MS, SECONDARY_WAIT_MS, sleep as realSleep, type RateLimitKind } from './calls.js';
import { ForgeError, RateLimited, type Check, type CiJob, type CiRun, type CiStep, type ForgeAdapter, type LabeledPullRequest, type MergeMethod, type NewPullRequest, type PullRequestRef, type PullRequestStatus, type Review, type ReviewComment, type Written } from '../forge.js';

export interface GitHubOptions {
  executor: Executor;
  /**
   * The token every command uses: the coder's (`CODER_PAT`), which pushes and opens pull requests, or
   * for the reviewer's adapter the reviewer's (`REVIEWER_PAT`), which approves them.
   */
  coderToken: string;
  /** Where the `gh` program is found. */
  path: string;
  /**
   * The account's rate limit and call count, shared with every other adapter of the same token. Left
   * out by `doctor`, which waits out nothing and counts nothing.
   */
  calls?: AccountCalls;
  /** How a pause before a call made again is waited out. For tests. */
  sleep?: (ms: number) => Promise<void>;
  /** How a file attached to an issue is downloaded, which `gh` cannot do. For tests. */
  fetch?: typeof globalThis.fetch;
}

const GH_TIMEOUT_MS = 5 * 60_000;

/** More open labeled pull requests in one repository than this are not expected. */
const PR_LIST_LIMIT = 1000;

/** How `gh api` words an address that does not exist. */
const NOT_FOUND = 'HTTP 404';

/** The repository's setting for each merge method, in the order they are preferred. */
const MERGE_METHODS: [string, MergeMethod][] = [
  ['allow_squash_merge', 'squash'],
  ['allow_merge_commit', 'merge'],
  ['allow_rebase_merge', 'rebase'],
];

const ENQUEUE = 'mutation($id: ID!) { enqueuePullRequest(input: {pullRequestId: $id}) { mergeQueueEntry { position state } } }';

const IN_MERGE_QUEUE ='query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { isInMergeQueue } } }';

/**
 * GitHub through the `gh` command-line tool (decided 2026-10-03), as an earlier tool and the
 * earlier pipeline use it. The token goes to `gh` in its environment for each command, so no login state on the
 * machine is used or changed.
 */
export function githubForge(options: GitHubOptions): ForgeAdapter {
  const token = options.coderToken;
  const { gh, pages, scrub } = ghCommand(options);

  const remoteUrl = (repo: string) => `https://x-access-token:${token}@github.com/${repo}.git`;

  /** The open pull request whose head is `branch`, if there is one. */
  async function findOpen(repo: string, branch: string): Promise<PullRequestRef | null> {
    const output = await gh(['pr', 'list', '--repo', repo, '--head', branch, '--state', 'open', '--json', 'number,url']);
    const first = array(parse(output))[0];
    if (!isObject(first) || typeof first.number !== 'number' || typeof first.url !== 'string') return null;
    return { repo, number: first.number, url: first.url };
  }

  /** The pull request's id in GitHub's GraphQL API. */
  async function nodeId(pr: PullRequestRef): Promise<string> {
    const view = parse(await gh(['pr', 'view', String(pr.number), '--repo', pr.repo, '--json', 'id']));
    if (!isObject(view) || typeof view.id !== 'string' || view.id === '') throw new ForgeError(`gh pr view ${pr.number} printed no node id`);
    return view.id;
  }

  return {
    id: 'github',
    remoteUrl,
    branchUrl: (repo, branch) => `https://github.com/${repo}/tree/${branch}`,

    async push(worktree, repo, branch, lease) {
      // A push is git, not gh, but meets the same code host: a refusal without a reason is made
      // again as a call is, and a rate limit is waited out with the account's other calls.
      for (let attempt = 0; ; attempt += 1) {
        refuseWhileLimited(options.calls, 'git push');
        options.calls?.count();
        try {
          await pushHead(worktree, remoteUrl(repo), branch, lease);
          return;
        } catch (error) {
          if (!(error instanceof GitError)) throw error;
          const message = scrub(error.message);
          const limit = rateLimitIn(message);
          if (limit !== null) throw limitMet(options.calls, limit, message, new Date(Date.now() + SECONDARY_WAIT_MS));
          if (passingFailure(message) && attempt < RETRY_DELAYS_MS.length) {
            await (options.sleep ?? realSleep)(RETRY_DELAYS_MS[attempt]!);
            continue;
          }
          throw new ForgeError(message);
        }
      }
    },

    async openPullRequest(pr: NewPullRequest) {
      const args = ['pr', 'create', '--repo', pr.repo, '--base', pr.baseBranch, '--head', pr.branch, '--title', pr.title, '--body-file', '-'];
      for (const label of pr.labels) args.push('--label', label);

      let output: string;
      try {
        output = await gh(args, pr.body);
      } catch (error) {
        if (!(error instanceof ForgeError)) throw error;
        // Creating is not atomic from here: GitHub can open the pull request and gh still fail
        // afterwards, and a retried create is refused because one exists. GitHub holds the truth,
        // so the open pull request of this branch is taken when there is one.
        const existing = await findOpen(pr.repo, pr.branch).catch(() => null);
        if (!existing) throw error;
        return existing;
      }

      const url = output.trim().split('\n').at(-1)?.trim() ?? '';
      const number = Number(/\/pull\/(\d+)$/.exec(url)?.[1]);
      if (!Number.isInteger(number)) throw new ForgeError(`gh pr create printed no pull request address: ${scrub(output.trim())}`);
      return { repo: pr.repo, number, url };
    },

    async status(pr: PullRequestRef): Promise<PullRequestStatus> {
      const fields = 'state,autoMergeRequest,labels,statusCheckRollup,mergeable,headRefOid';
      const root = parse(await gh(['pr', 'view', String(pr.number), '--repo', pr.repo, '--json', fields]));
      if (!isObject(root)) throw new ForgeError(`gh pr view ${pr.number} printed no pull request`);

      const state = root.state;
      if (state !== 'OPEN' && state !== 'CLOSED' && state !== 'MERGED') {
        throw new ForgeError(`gh pr view ${pr.number} reported a state this version does not know: ${String(state)}`);
      }
      const mergeable = root.mergeable === 'MERGEABLE' || root.mergeable === 'CONFLICTING' ? root.mergeable : 'UNKNOWN';
      return {
        state,
        headSha: typeof root.headRefOid === 'string' ? root.headRefOid : '',
        labels: array(root.labels).flatMap((label) => (isObject(label) && typeof label.name === 'string' ? [label.name] : [])),
        checks: array(root.statusCheckRollup).flatMap(check),
        mergeable,
        autoMergeEnabled: isObject(root.autoMergeRequest),
      };
    },

    async closePullRequest(pr: PullRequestRef, comment: string) {
      await gh(['pr', 'close', String(pr.number), '--repo', pr.repo, '--comment', comment]);
    },

    async approvePullRequest(pr: PullRequestRef, commit: string, body: string) {
      // Through the API, since `gh pr review` cannot name the commit: the approval is of the commit
      // that was reviewed, not of whatever the head is by the time it arrives (decided 2026-11-01).
      const address = `repos/${pr.repo}/pulls/${pr.number}/reviews`;
      await gh(['api', address, '--method', 'POST', '-f', 'event=APPROVE', '-f', `commit_id=${commit}`, '-F', 'body=@-'], body);
    },

    async requiredChecks(repo, baseBranch) {
      const rules = array(parse(await gh(['api', `repos/${repo}/rules/branches/${encodeURIComponent(baseBranch)}`])));
      const names = new Set<string>();
      // Several rulesets can each bring a rule; the code host enforces them all.
      for (const rule of rules) {
        if (!isObject(rule) || rule.type !== 'required_status_checks' || !isObject(rule.parameters)) continue;
        for (const required of array(rule.parameters.required_status_checks)) {
          if (isObject(required) && typeof required.context === 'string' && required.context.trim() !== '') names.add(required.context);
        }
      }
      return [...names];
    },

    async mergeWay(repo, baseBranch) {
      const rules = array(parse(await gh(['api', `repos/${repo}/rules/branches/${encodeURIComponent(baseBranch)}`])));
      // Only a queue set up through a ruleset is seen; classic branch protection does not show here.
      if (rules.some((rule) => isObject(rule) && rule.type === 'merge_queue')) return { kind: 'queue' };
      const root = parse(await gh(['api', `repos/${repo}`]));
      // The earlier pipeline's order: one commit per job where the repository allows it.
      for (const [flag, method] of MERGE_METHODS) {
        if (isObject(root) && root[flag] === true) return { kind: 'auto', method };
      }
      throw new ForgeError(`gh api repos/${repo} does not say which merge methods the repository allows`);
    },

    async changedFiles(pr) {
      const output = await gh(['api', `repos/${pr.repo}/pulls/${pr.number}/files`, '--paginate', '--jq', '.[].filename']);
      return output.split('\n').filter((line) => line !== '');
    },

    async comment(pr, body) {
      await gh(['pr', 'comment', String(pr.number), '--repo', pr.repo, '--body-file', '-'], body);
    },

    async enableAutoMerge(pr, method) {
      // gh merges at once a pull request that may already be merged.
      await gh(['pr', 'merge', String(pr.number), '--repo', pr.repo, `--${method}`, '--auto']);
    },

    async enqueue(pr) {
      // Through GraphQL: `gh pr merge` does not see a merge queue that a ruleset asks for, and then
      // asks for auto-merge, which such a branch refuses (the earlier pipeline found this on gh 2.87.0).
      const id = await nodeId(pr);
      try {
        await gh(['api', 'graphql', '-f', `query=${ENQUEUE}`, '-f', `id=${id}`]);
      } catch (error) {
        // The wording is not a contract, so the match is loose, as in the earlier pipeline.
        const already = error instanceof ForgeError && /already/i.test(error.message) && /queue/i.test(error.message);
        if (!already) throw error;
      }
    },

    async inMergeQueue(pr) {
      const [owner, name] = pr.repo.split('/');
      const root = parse(await gh(['api', 'graphql', '-f', `query=${IN_MERGE_QUEUE}`, '-F', `owner=${owner}`, '-F', `name=${name}`, '-F', `number=${pr.number}`]));
      const inQueue = isObject(root) && isObject(root.data) && isObject(root.data.repository) && isObject(root.data.repository.pullRequest) ? root.data.repository.pullRequest.isInMergeQueue : undefined;
      if (typeof inQueue !== 'boolean') throw new ForgeError(`the code host did not say whether pull request ${pr.number} is in the merge queue`);
      return inQueue;
    },

    async reviews(pr) {
      const base = `repos/${pr.repo}/pulls/${pr.number}`;
      const comments = new Map<number, ReviewComment[]>();
      for (const entry of await pages(`${base}/comments`)) {
        if (!isObject(entry) || typeof entry.id !== 'number' || typeof entry.pull_request_review_id !== 'number') continue;
        // A comment on a line that has changed since has no line any more.
        if (typeof entry.line !== 'number' || typeof entry.path !== 'string') continue;
        const thread = typeof entry.in_reply_to_id === 'number' ? entry.in_reply_to_id : entry.id;
        const one: ReviewComment = { id: entry.id, thread, path: entry.path, line: entry.line, body: text(entry.body) ?? '' };
        comments.set(entry.pull_request_review_id, [...(comments.get(entry.pull_request_review_id) ?? []), one]);
      }
      return (await pages(`${base}/reviews`)).flatMap((entry): Review[] => {
        if (!isObject(entry) || typeof entry.id !== 'number' || typeof entry.state !== 'string') return [];
        // A review by an account that has since been deleted has no author.
        const author = isObject(entry.user) && typeof entry.user.login === 'string' ? entry.user.login : '';
        return [{ id: entry.id, state: entry.state, author, body: text(entry.body) ?? '', comments: comments.get(entry.id) ?? [] }];
      });
    },

    async replyToReviewComment(pr, commentId, body) {
      await gh(['api', `repos/${pr.repo}/pulls/${pr.number}/comments/${commentId}/replies`, '--method', 'POST', '-F', 'body=@-'], body);
    },

    async writtenSince(pr, since) {
      const base = `repos/${pr.repo}/pulls/${pr.number}`;
      const reviews = (await pages(`${base}/reviews`)).flatMap((entry): Written[] => {
        if (!isObject(entry) || typeof entry.submitted_at !== 'string' || Date.parse(entry.submitted_at) <= since.getTime()) return [];
        const body = text(entry.body) ?? '';
        // A review with no text says what it says in its line comments, read below.
        if (body.trim() === '') return [];
        const kind = typeof entry.state === 'string' ? ` (${entry.state.toLowerCase().replaceAll('_', ' ')})` : '';
        return [{ ...authorOf(entry), at: entry.submitted_at, where: `a review${kind}`, body }];
      });
      const lines = (await pages(`${base}/comments?since=${since.toISOString()}`)).flatMap((entry): Written[] => {
        const at = createdAfter(entry, since);
        if (at === null || !isObject(entry)) return [];
        const path = text(entry.path) ?? 'a file';
        const where = typeof entry.line === 'number' ? `a comment on ${path} line ${entry.line}` : `a comment on ${path}`;
        return [{ ...authorOf(entry), at, where, body: text(entry.body) ?? '' }];
      });
      const comments = await issueCommentsSince(pages, pr.repo, pr.number, since);
      return [...comments, ...reviews, ...lines].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    },

    async pullRequestText(pr) {
      const view = parse(await gh(['pr', 'view', String(pr.number), '--repo', pr.repo, '--json', 'title,body']));
      if (!isObject(view)) throw new ForgeError(`gh pr view ${pr.number} printed no pull request`);
      return { title: text(view.title) ?? '', body: text(view.body) ?? '' };
    },

    async editPullRequest(pr, edit) {
      if (edit.title === undefined && edit.body === undefined) return;
      // The REST call, not `gh pr edit`, which runs a GraphQL query that needs the read:org scope.
      // The fields go as JSON on standard input, so a title or text is sent exactly as written.
      await gh(['api', `repos/${pr.repo}/pulls/${pr.number}`, '--method', 'PATCH', '--input', '-'], JSON.stringify(edit));
    },

    async failedCheckLog(repo, failed) {
      // A check of a workflow links to its run, /actions/runs/<id>, and usually to the job in it,
      // /job/<id>. The job's log can be read once the job has finished, while other jobs of the run
      // may still be going; the run's log only once the whole run has (decided 2026-11-21).
      const link = /\/actions\/runs\/(\d+)(?:\/job\/(\d+))?/.exec(failed.link ?? '');
      if (link === null) return null;
      const [, runId, jobId] = link;
      // A cancelled job's steps did not fail, so only its whole log shows where it stopped.
      const which = failed.status === 'CANCELLED' ? '--log' : '--log-failed';
      return gh(['run', 'view', ...(jobId === undefined ? [runId!] : ['--job', jobId]), '--repo', repo, which]);
    },

    ci: {
      async mergeCommit(pr) {
        const view = parse(await gh(['pr', 'view', String(pr.number), '--repo', pr.repo, '--json', 'mergeCommit']));
        const commit = isObject(view) && isObject(view.mergeCommit) ? text(view.mergeCommit.oid) : undefined;
        return commit === undefined || commit === '' ? null : commit;
      },

      async commitTimes(pr) {
        return (await pages(`repos/${pr.repo}/pulls/${pr.number}/commits?per_page=100`))
          .flatMap((entry) => {
            const commit = isObject(entry) && isObject(entry.commit) ? entry.commit : {};
            const committer = isObject(commit.committer) ? commit.committer : {};
            const at = text(committer.date);
            return at === undefined ? [] : [at];
          })
          .sort();
      },

      async runs(repo, filter) {
        const query = new URLSearchParams({ per_page: String(Math.min(filter.limit, 100)) });
        if (filter.branch !== undefined) query.set('branch', filter.branch);
        if (filter.event !== undefined) query.set('event', filter.event);
        if (filter.headSha !== undefined) query.set('head_sha', filter.headSha);
        if (filter.since !== undefined) query.set('created', `>=${filter.since}`);
        const root = parse(await gh(['api', `repos/${repo}/actions/runs?${query.toString()}`]));
        const runs = isObject(root) ? array(root.workflow_runs) : [];
        return runs.slice(0, filter.limit).flatMap((entry): CiRun[] => {
          if (!isObject(entry) || typeof entry.id !== 'number') return [];
          return [
            {
              id: entry.id,
              workflow: text(entry.name) ?? '',
              event: text(entry.event) ?? '',
              headBranch: text(entry.head_branch) ?? '',
              headSha: text(entry.head_sha) ?? '',
              attempt: typeof entry.run_attempt === 'number' ? entry.run_attempt : 1,
              status: text(entry.status) ?? '',
              conclusion: text(entry.conclusion) ?? null,
              createdAt: text(entry.created_at) ?? '',
              url: text(entry.html_url) ?? '',
            },
          ];
        });
      },

      async jobs(repo, runId, attempt) {
        // Each page is an object holding its jobs, not a list, so the pages are read here.
        const slurped = array(parse(await gh(['api', `repos/${repo}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100`, '--paginate', '--slurp'])));
        return slurped.flatMap((page) =>
          (isObject(page) ? array(page.jobs) : []).flatMap((entry): CiJob[] => {
            if (!isObject(entry) || typeof entry.id !== 'number') return [];
            return [
              {
                id: entry.id,
                name: text(entry.name) ?? '',
                status: text(entry.status) ?? '',
                conclusion: text(entry.conclusion) ?? null,
                url: text(entry.html_url) ?? '',
                steps: array(entry.steps).flatMap((step): CiStep[] =>
                  isObject(step)
                    ? [{ name: text(step.name) ?? '', conclusion: text(step.conclusion) ?? null, startedAt: text(step.started_at) ?? null, completedAt: text(step.completed_at) ?? null }]
                    : [],
                ),
              },
            ];
          }),
        );
      },

      async jobLog(repo, jobId) {
        return gh(['api', `repos/${repo}/actions/jobs/${jobId}/logs`]);
      },

      async contains(repo, ancestor, commit) {
        const root = parse(await gh(['api', `repos/${repo}/compare/${ancestor}...${commit}`]));
        const status = isObject(root) ? text(root.status) : undefined;
        return status === 'identical' || status === 'ahead';
      },
    },

    takeOver: {
      async labeledPullRequests(repo, label) {
        const fields = 'number,url,title,body,author,headRefName,baseRefName,headRefOid,isCrossRepository,isDraft';
        const output = await gh(['pr', 'list', '--repo', repo, '--label', label, '--state', 'open', '--limit', String(PR_LIST_LIMIT), '--json', fields]);
        return array(parse(output))
          .flatMap((entry): LabeledPullRequest[] => {
            if (!isObject(entry) || typeof entry.number !== 'number' || typeof entry.url !== 'string') return [];
            return [
              {
                number: entry.number,
                url: entry.url,
                title: text(entry.title) ?? '',
                body: text(entry.body) ?? '',
                author: isObject(entry.author) ? (text(entry.author.login) ?? '') : '',
                headBranch: text(entry.headRefName) ?? '',
                baseBranch: text(entry.baseRefName) ?? '',
                headSha: text(entry.headRefOid) ?? '',
                fromFork: entry.isCrossRepository === true,
                draft: entry.isDraft === true,
              },
            ];
          })
          .sort((a, b) => a.number - b.number);
      },

      async labelAddedBy(pr, label) {
        // The issue events of a pull request, oldest first: the last time the label was added counts.
        const wanted = label.toLowerCase();
        const added = (await pages(`repos/${pr.repo}/issues/${pr.number}/events?per_page=100`)).filter(
          (entry) => isObject(entry) && entry.event === 'labeled' && isObject(entry.label) && text(entry.label.name)?.toLowerCase() === wanted,
        );
        const last = added.at(-1);
        if (!isObject(last) || (typeof last.id !== 'number' && typeof last.id !== 'string')) return null;
        const login = isObject(last.actor) ? text(last.actor.login) : undefined;
        if (login === undefined || login === '') return null;
        return { login, event: String(last.id) };
      },

      async closingIssues(pr) {
        const view = parse(await gh(['pr', 'view', String(pr.number), '--repo', pr.repo, '--json', 'closingIssuesReferences']));
        const linked = array(isObject(view) ? view.closingIssuesReferences : undefined).flatMap((entry) => {
          const at = isObject(entry) ? /github\.com\/([^/]+\/[^/]+)\/issues\/(\d+)/.exec(text(entry.url) ?? '') : null;
          return at === null ? [] : [{ repo: at[1]!, number: Number(at[2]) }];
        });
        const issues: { repo: string; number: number; title: string; body: string }[] = [];
        for (const issue of linked) {
          const root = parse(await gh(['api', `repos/${issue.repo}/issues/${issue.number}`]));
          if (!isObject(root)) continue;
          issues.push({ ...issue, title: text(root.title) ?? '', body: text(root.body) ?? '' });
        }
        return issues;
      },

      async editLabels(pr, add, remove) {
        // The REST calls, not `gh pr edit`, which needs the read:org scope.
        if (add.length > 0) await gh(['api', `repos/${pr.repo}/issues/${pr.number}/labels`, '--method', 'POST', '--input', '-'], JSON.stringify({ labels: add }));
        for (const label of remove) {
          try {
            await gh(['api', `repos/${pr.repo}/issues/${pr.number}/labels/${encodeURIComponent(label)}`, '--method', 'DELETE']);
          } catch (error) {
            // Taken off already, by a person or an earlier try.
            if (!(error instanceof ForgeError && error.message.includes(NOT_FOUND))) throw error;
          }
        }
      },

      async createLabel(repo, label) {
        await gh(['label', 'create', label.name, '--repo', repo, '--color', label.color, '--description', label.description, '--force']);
      },
    },

    async rateLimits() {
      // Reading the limits costs nothing against them. Only the two the runtime uses are kept.
      const root = parse(await gh(['api', 'rate_limit']));
      const resources = isObject(root) && isObject(root.resources) ? root.resources : {};
      const left: Record<string, { remaining: number; limit: number; reset: string }> = {};
      for (const name of ['core', 'graphql']) {
        const entry = resources[name];
        if (isObject(entry) && typeof entry.remaining === 'number' && typeof entry.limit === 'number' && typeof entry.reset === 'number') {
          left[name] = { remaining: entry.remaining, limit: entry.limit, reset: new Date(entry.reset * 1000).toISOString() };
        }
      }
      return left;
    },

    async identity() {
      const user = parse(await gh(['api', 'user']));
      if (!isObject(user) || typeof user.login !== 'string' || typeof user.id !== 'number') throw new ForgeError('gh api user printed no account');
      return { login: user.login, id: user.id };
    },

    async repository(repo) {
      const root = parse(await gh(['api', `repos/${repo}`]));
      if (!isObject(root) || typeof root.default_branch !== 'string') throw new ForgeError(`gh api repos/${repo} printed no repository`);
      return {
        defaultBranch: root.default_branch,
        canPush: isObject(root.permissions) && root.permissions.push === true,
        ...(typeof root.allow_auto_merge === 'boolean' ? { autoMergeAllowed: root.allow_auto_merge } : {}),
      };
    },

    async admitted(repo) {
      // The list of collaborators needs push access, even on a public repository.
      await gh(['api', `repos/${repo}/collaborators?per_page=1`]);
    },

    async fileOnBranch(repo, branch, path) {
      const address = `repos/${repo}/contents/${path}?ref=${encodeURIComponent(branch)}`;
      try {
        return await gh(['api', address, '-H', 'Accept: application/vnd.github.raw+json']);
      } catch (error) {
        if (error instanceof ForgeError && error.message.includes(NOT_FOUND)) return null;
        throw error;
      }
    },

    async hasLabel(repo, label) {
      try {
        await gh(['api', `repos/${repo}/labels/${encodeURIComponent(label)}`]);
        return true;
      } catch (error) {
        if (error instanceof ForgeError && error.message.includes(NOT_FOUND)) return false;
        throw error;
      }
    },
  };
}

/**
 * Running `gh` with one token, for the forge adapter and the GitHub Issues tracker alike. `gh` runs
 * a command and returns what it printed, with `input` on standard input; `pages` reads every page
 * of a list the REST API hands out in pages, as one list; `scrub` takes the token out of a text.
 */
export function ghCommand(options: GitHubOptions): {
  gh: (args: string[], input?: string) => Promise<string>;
  pages: (address: string) => Promise<unknown[]>;
  scrub: (text: string) => string;
} {
  const token = options.coderToken;
  const scrub = (text: string) => text.replaceAll(token, '<token>');

  const run = (args: string[], input?: string) =>
    options.executor.run({
      command: { argv: ['gh', ...args] },
      cwd: '/',
      env: { PATH: options.path, GH_TOKEN: token, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' },
      timeoutMs: GH_TIMEOUT_MS,
      ...(input === undefined ? {} : { stdin: input }),
    });

  async function gh(args: string[], input?: string): Promise<string> {
    for (let attempt = 0; ; attempt += 1) {
      refuseWhileLimited(options.calls, `gh ${args[0]}`);
      options.calls?.count();
      const result = await run(args, input);
      if (result.ended === 'exited' && result.exitCode === 0) return result.stdout;
      // Some gh subcommands write their error to stdout.
      const said = result.stderr.trim() || result.stdout.trim() || `no output (${result.ended}, exit code ${result.exitCode})`;
      const message = scrub(`gh ${args.join(' ')} failed: ${said}`);
      const limit = rateLimitIn(said);
      if (limit !== null) throw limitMet(options.calls, limit, message, await resetOf(limit));
      if (passingFailure(said) && attempt < RETRY_DELAYS_MS.length) {
        await (options.sleep ?? realSleep)(RETRY_DELAYS_MS[attempt]!);
        continue;
      }
      throw new ForgeError(message);
    }
  }

  /**
   * When a rate limit ends. The hourly one: the latest reset among the account's limits that are used
   * up, as `rate_limit` says, which costs nothing against them. The secondary one names no end, and
   * neither does a `rate_limit` that cannot be read: then the account looks again in a minute.
   */
  async function resetOf(limit: RateLimitKind): Promise<Date> {
    const inAMinute = new Date(Date.now() + SECONDARY_WAIT_MS);
    if (limit === 'secondary') return inAMinute;
    const result = await run(['api', 'rate_limit']);
    if (result.ended !== 'exited' || result.exitCode !== 0) return inAMinute;
    let root: unknown;
    try {
      root = JSON.parse(result.stdout);
    } catch {
      return inAMinute;
    }
    const resources = isObject(root) && isObject(root.resources) ? Object.values(root.resources) : [];
    const resets = resources.flatMap((entry) =>
      isObject(entry) && entry.remaining === 0 && typeof entry.reset === 'number' ? [entry.reset * 1000] : [],
    );
    return resets.length === 0 ? inAMinute : new Date(Math.max(...resets));
  }

  async function pages(address: string): Promise<unknown[]> {
    return array(parse(await gh(['api', address, '--paginate', '--slurp']))).flatMap(array);
  }

  return { gh, pages, scrub };
}

/** No call is made while the account waits out a rate limit: it would only be refused, and count against the limit. */
function refuseWhileLimited(calls: AccountCalls | undefined, what: string): void {
  const wait = calls?.waiting();
  if (wait) {
    throw new RateLimited(`${what} was not run: the ${wait.limit} rate limit of ${wait.account} lasts until ${wait.until.toISOString()}`, wait.until);
  }
}

/** A call met a rate limit: the account waits it out, and the caller learns until when. */
function limitMet(calls: AccountCalls | undefined, limit: RateLimitKind, message: string, until: Date): RateLimited {
  calls?.limited(limit, until);
  return new RateLimited(message, until);
}

/**
 * The comments on an issue, or on a pull request's conversation, written after `since`. The API's
 * own `since` is of the last edit, so a comment edited later is asked for and left out here.
 */
export async function issueCommentsSince(pages: (address: string) => Promise<unknown[]>, repo: string, issue: number, since: Date): Promise<Written[]> {
  return (await pages(`repos/${repo}/issues/${issue}/comments?since=${since.toISOString()}`)).flatMap((entry): Written[] => {
    const at = createdAfter(entry, since);
    if (at === null || !isObject(entry)) return [];
    return [{ ...authorOf(entry), at, where: 'a comment', body: text(entry.body) ?? '' }];
  });
}

/** When an entry was made, if that is after `since`. */
function createdAfter(entry: unknown, since: Date): string | null {
  if (!isObject(entry) || typeof entry.created_at !== 'string') return null;
  return Date.parse(entry.created_at) > since.getTime() ? entry.created_at : null;
}

/** Who wrote an entry, and whether GitHub says that account is a bot. A deleted account has no login. */
function authorOf(entry: Record<string, unknown>): { author: string; bot: boolean } {
  const user = isObject(entry.user) ? entry.user : {};
  const author = text(user.login) ?? '';
  return { author, bot: user.type === 'Bot' || author.endsWith('[bot]') };
}

/** A check run has a name and a conclusion; a commit status has a context and a state. */
function check(entry: unknown): Check[] {
  if (!isObject(entry)) return [];
  const name = text(entry.name) ?? text(entry.context);
  if (name === undefined) return [];
  const result: Check = { name, status: text(entry.conclusion) || text(entry.state) || 'PENDING' };
  const link = text(entry.detailsUrl) ?? text(entry.targetUrl);
  if (link !== undefined) result.link = link;
  return [result];
}

export function parse(output: string): unknown {
  try {
    return JSON.parse(output.trim() === '' ? 'null' : output);
  } catch {
    throw new ForgeError('gh printed something that is not JSON');
  }
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function text(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}
