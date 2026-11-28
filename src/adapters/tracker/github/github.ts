import { array, ghCommand, isObject, issueCommentsSince, parse, text, type GitHubOptions } from '../../forge/github/github.js';
import { ForgeError } from '../../forge/forge.js';
import type { Issue, IssueRef, SubIssue, TrackerAdapter } from '../tracker.js';
import { attachmentsIn, downloadAttachment } from './attachments.js';

/** More open issues assigned to the pipeline in one repository than this is not expected. */
const LIST_LIMIT = 1000;

/**
 * GitHub Issues through `gh`, with the coder's token, the account issues are assigned to (decided
 * 2026-11-07). `gh issue list` leaves pull requests out, which the REST API's issue list does not.
 */
export function githubTracker(options: GitHubOptions): TrackerAdapter {
  const { gh, pages } = ghCommand(options);

  return {
    id: 'github',

    async assignedIssues(repo, login) {
      const output = await gh(['issue', 'list', '--repo', repo, '--assignee', login, '--state', 'open', '--limit', String(LIST_LIMIT), '--json', 'number,title,body,author,url']);
      return array(parse(output))
        .flatMap((entry): Issue[] => {
          if (!isObject(entry) || typeof entry.number !== 'number') return [];
          const author = isObject(entry.author) ? (text(entry.author.login) ?? '') : '';
          return [{ number: entry.number, title: text(entry.title) ?? '', body: text(entry.body) ?? '', author, url: text(entry.url) ?? '' }];
        })
        .sort((a, b) => a.number - b.number);
    },

    async issueState(repo, issue) {
      const view = parse(await gh(['issue', 'view', String(issue), '--repo', repo, '--json', 'state']));
      const state = isObject(view) ? text(view.state) : undefined;
      if (state === 'OPEN') return 'open';
      if (state === 'CLOSED') return 'closed';
      throw new ForgeError(`gh issue view ${issue} --repo ${repo} printed no state`);
    },

    async comment(repo, issue, body) {
      await gh(['issue', 'comment', String(issue), '--repo', repo, '--body-file', '-'], body);
    },

    async unassign(repo, issue, login) {
      await gh(['issue', 'edit', String(issue), '--repo', repo, '--remove-assignee', login]);
    },

    async createIssue(repo, issue) {
      const printed = await gh(['issue', 'create', '--repo', repo, '--title', issue.title, '--assignee', issue.assignee, '--body-file', '-'], issue.body);
      // gh prints the new issue's address as its last line.
      const url = printed.trim().split('\n').pop()?.trim() ?? '';
      const number = /\/issues\/(\d+)$/.exec(url)?.[1];
      if (number === undefined) throw new ForgeError(`gh issue create printed no issue: ${printed.trim() || '(nothing)'}`);
      return { number: Number(number), url };
    },

    async close(repo, issue) {
      await gh(['issue', 'close', String(issue), '--repo', repo]);
    },

    async labels(repo, issue) {
      const view = parse(await gh(['issue', 'view', String(issue), '--repo', repo, '--json', 'labels']));
      return array(isObject(view) ? view.labels : undefined).flatMap((label) => (isObject(label) && typeof label.name === 'string' ? [label.name] : []));
    },

    async editLabels(repo, issue, add, remove) {
      if (add.length === 0 && remove.length === 0) return;
      const args = ['issue', 'edit', String(issue), '--repo', repo];
      for (const label of add) args.push('--add-label', label);
      for (const label of remove) args.push('--remove-label', label);
      await gh(args);
    },

    async createLabel(repo, label) {
      await gh(['label', 'create', label.name, '--repo', repo, '--color', label.color, '--description', label.description, '--force']);
    },

    writtenSince: (repo, issue, since) => issueCommentsSince(pages, repo, issue, since),

    async issueText(repo, issue) {
      const view = parse(await gh(['issue', 'view', String(issue), '--repo', repo, '--json', 'title,body']));
      if (!isObject(view)) throw new ForgeError(`gh issue view ${issue} --repo ${repo} printed no issue`);
      return { title: text(view.title) ?? '', body: text(view.body) ?? '' };
    },

    async subIssues(repo, issue) {
      return (await pages(`repos/${repo}/issues/${issue}/sub_issues?per_page=100`)).flatMap((entry): SubIssue[] => {
        const ref = issueRef(entry);
        if (ref === null || !isObject(entry)) return [];
        const author = isObject(entry.user) ? (text(entry.user.login) ?? '') : '';
        const assignees = array(entry.assignees).flatMap((assignee) => (isObject(assignee) && typeof assignee.login === 'string' ? [assignee.login] : []));
        return [{ ...ref, title: text(entry.title) ?? '', body: text(entry.body) ?? '', author, url: text(entry.html_url) ?? '', assignees }];
      });
    },

    async blockedBy(repo, issue) {
      return (await pages(`repos/${repo}/issues/${issue}/dependencies/blocked_by?per_page=100`)).flatMap((entry) => {
        const ref = issueRef(entry);
        return ref === null ? [] : [ref];
      });
    },

    async assign(repo, issue, login) {
      await gh(['issue', 'edit', String(issue), '--repo', repo, '--add-assignee', login]);
    },

    async attachments(repo, issue) {
      const view = await rendered(repo, issue);
      return attachmentsIn(view.body, view.bodyHtml);
    },

    async download(repo, issue, attachment, room) {
      return downloadAttachment({ fetch: options.fetch ?? globalThis.fetch, token: options.coderToken }, attachment, room, async () => (await rendered(repo, issue)).bodyHtml);
    },
  };

  /** The issue's text as written and as GitHub renders it, which holds the signed addresses of its images. */
  async function rendered(repo: string, issue: number): Promise<{ body: string; bodyHtml: string }> {
    const view = parse(await gh(['api', '-H', 'Accept: application/vnd.github.full+json', `repos/${repo}/issues/${issue}`]));
    if (!isObject(view)) throw new ForgeError(`gh api repos/${repo}/issues/${issue} printed no issue`);
    return { body: text(view.body) ?? '', bodyHtml: text(view.body_html) ?? '' };
  }
}

/** An issue of the REST API as its repository, number, and state. Its repository is the end of `repository_url`. */
function issueRef(entry: unknown): IssueRef | null {
  if (!isObject(entry) || typeof entry.number !== 'number') return null;
  const repo = /\/repos\/([^/]+\/[^/]+)$/.exec(text(entry.repository_url) ?? '')?.[1];
  const state = entry.state === 'open' ? 'open' : entry.state === 'closed' ? 'closed' : undefined;
  if (repo === undefined || state === undefined) return null;
  return { repo, number: entry.number, state };
}
