import { createHash } from 'node:crypto';
import type { ForgeAdapter, Written } from '../../adapters/forge/forge.js';
import type { TrackerAdapter } from '../../adapters/tracker/tracker.js';
import { git } from '../git.js';
import type { PersonNeededAbout } from '../machine/events.js';
import type { Job, JobPullRequest, LedgerEntry } from '../store/job-store.js';

/**
 * What happens around a park (DESIGN.md section 14, items 2 and 3, decided 2026-11-21): the work a
 * job without a pull request has is published to its branch, what people write after the park goes
 * to the next session, and a resume of a park only a person's answer can lift is refused while
 * nothing is new.
 */

/** The transition that parked the job last, or null for a job that never parked. */
export function lastPark(ledger: readonly LedgerEntry[]): LedgerEntry | null {
  return ledger.findLast((entry) => entry.kind === 'Transition' && entry.to === 'NeedsHuman' && entry.from !== 'NeedsHuman') ?? null;
}

/** What an effect of `kind` reported, the last time it ran after `after`, or null. */
export function executedAfter(ledger: readonly LedgerEntry[], after: LedgerEntry, kind: string): Record<string, unknown> | null {
  return ledger.findLast((entry) => entry.seq > after.seq && entry.kind === 'EffectExecuted' && entry.detail.kind === kind)?.detail ?? null;
}

/** Where the work of the last park was published, when it was. */
export function publishedWork(ledger: readonly LedgerEntry[]): { url: string; head: string } | null {
  const park = lastPark(ledger);
  if (park === null) return null;
  const detail = executedAfter(ledger, park, 'publish-work');
  return typeof detail?.published === 'string' && typeof detail.head === 'string' ? { url: detail.published, head: detail.head } : null;
}

/** Every commit the job itself pushed to its branch at a park, as the publish recorded it. */
export function publishedHeads(ledger: readonly LedgerEntry[]): Set<string> {
  const heads = new Set<string>();
  for (const entry of ledger) {
    if (entry.kind === 'EffectExecuted' && entry.detail.kind === 'publish-work' && typeof entry.detail.published === 'string' && typeof entry.detail.head === 'string') heads.add(entry.detail.head);
  }
  return heads;
}

/** Why the last park waits for a person's answer, when it is one of those parks. */
export function personNeeded(ledger: readonly LedgerEntry[]): { park: LedgerEntry; about: PersonNeededAbout } | null {
  const park = lastPark(ledger);
  if (park === null || park.eventType !== 'PersonNeeded') return null;
  const event = park.detail.event as { about?: PersonNeededAbout } | undefined;
  return { park, about: event?.about ?? 'disagreement' };
}

/** A pull request's or an issue's title and text, as a fingerprint that changes with any edit. */
export function textHash(text: { title: string; body: string }): string {
  return createHash('sha256').update(text.title).update('\0').update(text.body).digest('hex');
}

/** The commit the branch is at on the code host, or null when it has no such branch. */
export async function remoteHead(cwd: string, remoteUrl: string, branch: string): Promise<string | null> {
  const output = await git(cwd, ['ls-remote', remoteUrl, `refs/heads/${branch}`], remoteUrl);
  return output.trim().split(/\s/)[0] || null;
}

/** What a person wrote: not the pipeline's own accounts, and not a bot. */
export function byPeople(written: readonly Written[], pipelineLogins: readonly string[]): Written[] {
  return written.filter((one) => !one.bot && one.author !== '' && !pipelineLogins.includes(one.author) && one.body.trim() !== '');
}

/** The code host and the tracker as the park code reads them. Everything here only reads. */
export interface ParkReads {
  forge: ForgeAdapter;
  /** Absent when the runtime has no tracker: then an issue is not read. */
  tracker?: TrackerAdapter;
  pipelineLogins: readonly string[];
  /** A folder to run `git ls-remote` in. */
  cwd: string;
}

/** What people wrote since `since` on the job's pull request and on its issue, oldest first. */
export async function writtenSincePark(reads: ParkReads, job: Job, pullRequest: JobPullRequest | null, since: Date): Promise<Written[]> {
  const onPullRequest = pullRequest === null ? [] : await reads.forge.writtenSince({ repo: pullRequest.repo, number: pullRequest.number, url: pullRequest.url }, since);
  const onIssue = job.issueNumber === null || reads.tracker === undefined ? [] : (await reads.tracker.writtenSince(job.repo, job.issueNumber, since)).map((one) => ({ ...one, where: `${one.where} on the issue` }));
  const marked = onPullRequest.map((one) => ({ ...one, where: `${one.where} on the pull request` }));
  return byPeople([...marked, ...onIssue], reads.pipelineLogins).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

/** What the park looked like, kept by `remember-park` for the resume guard. */
export interface ParkSnapshot {
  branchHead: string | null;
  pullRequestText: string | null;
  issueText: string | null;
}

export async function snapshot(reads: ParkReads, job: Job, pullRequest: JobPullRequest | null): Promise<ParkSnapshot> {
  return {
    branchHead: job.branch === null ? null : await remoteHead(reads.cwd, reads.forge.remoteUrl(job.repo), job.branch),
    pullRequestText: pullRequest === null ? null : textHash(await reads.forge.pullRequestText({ repo: pullRequest.repo, number: pullRequest.number, url: pullRequest.url })),
    issueText: job.issueNumber === null || reads.tracker === undefined ? null : textHash(await reads.tracker.issueText(job.repo, job.issueNumber)),
  };
}

/**
 * Why a resume is refused, or null when it may go on (decided 2026-11-21). Only a park only a
 * person's answer can lift is guarded. It goes on once a person wrote on the pull request or the
 * issue, pushed to the branch, or edited the pull request's or the issue's text since the park. A
 * park whose snapshot was not taken is not guarded: there is nothing to tell a change by.
 */
export async function resumeRefusal(reads: ParkReads & { ledger: readonly LedgerEntry[]; pullRequest: JobPullRequest | null }, job: Job): Promise<string | null> {
  if (job.state !== 'NeedsHuman') return null;
  const needed = personNeeded(reads.ledger);
  if (needed === null) return null;
  const kept = executedAfter(reads.ledger, needed.park, 'remember-park')?.snapshot as ParkSnapshot | undefined;
  if (kept === undefined) return null;

  if ((await writtenSincePark(reads, job, reads.pullRequest, new Date(needed.park.at))).length > 0) return null;
  const now = await snapshot(reads, job, reads.pullRequest);
  if (now.branchHead !== kept.branchHead || now.pullRequestText !== kept.pullRequestText || now.issueText !== kept.issueText) return null;

  const where = [reads.pullRequest === null ? null : 'the pull request', job.issueNumber === null || reads.tracker === undefined ? null : 'the issue'].filter((one) => one !== null);
  const whereText = where.length === 0 ? 'on the job\'s branch, as a commit' : `on ${where.join(' or on ')}`;
  const what = needed.about === 'disagreement' ? 'who is right' : 'what to do';
  return `nothing has changed since the job stopped, so it would stop again the same way. ${job.reason ?? ''} Write ${what} ${whereText}, then resume the job.`.replace(/ {2,}/g, ' ');
}

/** The text a session gets first after a resume, when people wrote or pushed something since the park. */
export function sinceParkText(written: readonly Written[], commits: readonly string[]): string {
  const parts = ['The job stopped and waited for a person. This is what happened since, and it comes before anything else you are told.'];
  if (commits.length > 0) {
    parts.push(`A person pushed these commits to the job's branch. They are in your worktree now, so build on them:\n\n${commits.map((line) => `- ${line}`).join('\n')}`);
  }
  if (written.length > 0) {
    parts.push(
      'People wrote this. Where it tells you what to do, or settles a question, follow it:\n\n' +
        written.map((one) => `### ${one.author}, ${one.where}, ${one.at}\n\n${one.body.trim()}`).join('\n\n'),
    );
  }
  return parts.join('\n\n');
}
