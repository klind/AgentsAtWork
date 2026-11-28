import type { Written } from '../forge/forge.js';

/**
 * What the runtime needs from an issue tracker (DESIGN.md section 6): the issues assigned to the
 * pipeline, which become jobs, and a way to tell an issue what its job is doing. Every write goes
 * through the runtime's dry-run gate before the adapter is called; an adapter does what it is told.
 *
 * Built in M2 for GitHub Issues (decided 2026-11-07). An issue lives in one repository, so it is
 * named by the repository and its number.
 */
export interface TrackerAdapter {
  readonly id: string;
  /** The open issues of `repo` assigned to `login`, oldest first. */
  assignedIssues(repo: string, login: string): Promise<Issue[]>;
  /** Whether the issue is open or closed. */
  issueState(repo: string, issue: number): Promise<'open' | 'closed'>;
  comment(repo: string, issue: number, body: string): Promise<void>;
  /** Take `login` off the issue's assignees. */
  unassign(repo: string, issue: number, login: string): Promise<void>;
  close(repo: string, issue: number): Promise<void>;
  /**
   * File an issue, for the checks after a merge (decided 2026-11-21). Optional: a tracker without it
   * files nothing, and the check says so.
   */
  createIssue?(repo: string, issue: { title: string; body: string; assignee: string }): Promise<{ number: number; url: string }>;
  /** The names of the labels on the issue. */
  labels(repo: string, issue: number): Promise<string[]>;
  /** Put labels on the issue and take others off. Each one put on must exist in the repository. */
  editLabels(repo: string, issue: number, add: string[], remove: string[]): Promise<void>;
  /** Make a label in the repository, or bring an existing one's color and description up to date. */
  createLabel(repo: string, label: { name: string; color: string; description: string }): Promise<void>;
  /** The comments on the issue written after `since`, oldest first, bots and every account included. */
  writtenSince(repo: string, issue: number, since: Date): Promise<Written[]>;
  /** The issue's title and text as they are now. */
  issueText(repo: string, issue: number): Promise<{ title: string; body: string }>;
  /**
   * The issue's sub-issues in the order the issue lists them, open and closed, wherever they live
   * (decided 2026-11-22). Empty when it has none.
   */
  subIssues(repo: string, issue: number): Promise<SubIssue[]>;
  /** The issues marked as blocking this one, wherever they live, open and closed (decided 2026-11-22). */
  blockedBy(repo: string, issue: number): Promise<IssueRef[]>;
  /** Add `login` to the issue's assignees, keeping the others. */
  assign(repo: string, issue: number, login: string): Promise<void>;
  /** The files attached to the issue's text, in the order they appear in it (decided 2026-11-22). */
  attachments(repo: string, issue: number): Promise<Attachment[]>;
  /**
   * Download one attachment of the issue. `room` says, for a file extension in lower case without
   * the dot (empty when the file has none), the most bytes such a file may have, or undefined when
   * that kind is not taken; nothing larger is read. A failure that may pass, such as the code host
   * not answering, throws ForgeError.
   */
  download(repo: string, issue: number, attachment: Attachment, room: (extension: string) => number | undefined): Promise<Downloaded>;
}

/** An issue named by its repository and number, and whether it is open. */
export interface IssueRef {
  repo: string;
  number: number;
  state: 'open' | 'closed';
}

/** A sub-issue: the issue, where it lives, whether it is open, and who is assigned to it. */
export interface SubIssue extends Issue, IssueRef {
  /** The account names, as the code host spells them. */
  assignees: string[];
}

/** A file attached to an issue's text. */
export interface Attachment {
  /** The file's name as uploaded, or what names it when the code host keeps no name, as written by a person. */
  name: string;
  /** Where the issue's text links to it. */
  url: string;
}

/**
 * A downloaded attachment, under its name with the extension it turned out to have, or why it was
 * not taken: its kind is not taken, it is larger than `room` allowed, or the code host has no such file.
 */
export type Downloaded = { name: string; bytes: Uint8Array } | { refused: 'kind'; extension: string } | { refused: 'size'; name: string; extension: string } | { refused: 'gone' };

export interface Issue {
  number: number;
  title: string;
  /** Empty when the issue has no text. */
  body: string;
  /** Who opened the issue. */
  author: string;
  url: string;
}
