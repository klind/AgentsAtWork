/**
 * The Architecture page's hand-written part (decided by Kristian, 2026-11-29): where each state's box
 * sits, the route of every arrow, a line per state in plain words, which parts of the system its work
 * uses, and the journeys the dots take. Which arrows exist comes from the runtime's state machine
 * (`GET /machine`); the tests fail when the machine has a state without a box, an arrow without a
 * route, or a journey hop it cannot take (test/runtime/architecture.test.ts).
 *
 * The routes are straight horizontal and vertical runs laid out by hand so that no two lines cross,
 * except one: the machine's core cannot be drawn flat (BuildGate meets every state of the cycle
 * Migrating, Reviewing, CoverageGate, ProvingTests, AwaitingCi, OpeningPullRequest, whose chords
 * Reviewing to AwaitingCi and ProvingTests to OpeningPullRequest must cross), so Approving to
 * Reviewing crosses the line into OpeningPullRequest once, with a gap. The takeover of a pull request
 * someone else opened (assumption 123) goes from PreparingWorktree to AwaitingCi, which the line
 * back to BuildGate fences off, so it crosses that line once too. `crossings()` checks both.
 */

export interface MachineState {
  name: string;
  terminal: boolean;
  session: boolean;
  pullRequest: boolean;
  entry: string[];
}

export interface MachineTransition {
  from: string;
  event: string;
  to: string;
  when: string[];
  counter: string | null;
  shared: boolean;
}

export interface MachineGraph {
  states: MachineState[];
  transitions: MachineTransition[];
}

export const CANVAS = { width: 1910, height: 990 };
export const BOX_HEIGHT = 58;

export type Band = 'build' | 'pr' | 'merge' | 'park';

interface Place {
  x: number;
  y: number;
  w: number;
  band: Band;
  /** A few words under the name. */
  sub: string;
}

/*
 * Three bands read like lines of text, left to right and then the next band down: building and
 * checking (main lane y 220), the open pull request (y 520), and merging (y 860). Columns are 200
 * apart from x 140; a fork or a join bends in the 40 wide gap between two columns, and a side
 * trip sits in a lane 85 above or below its band's main lane.
 */
const PLACES: Record<string, Place> = {
  Received: { x: 140, y: 220, w: 160, band: 'build', sub: 'issue for the coder' },
  PreparingWorktree: { x: 340, y: 220, w: 160, band: 'build', sub: 'worktree + teampack' },
  Generating: { x: 540, y: 135, w: 160, band: 'build', sub: 'greenfield, in passes' },
  Implementing: { x: 540, y: 305, w: 160, band: 'build', sub: 'engineer writes it' },
  BuildGate: { x: 740, y: 220, w: 160, band: 'build', sub: 'builds and tests' },
  Migrating: { x: 940, y: 220, w: 160, band: 'build', sub: 'migration if needed' },
  Reviewing: { x: 1140, y: 220, w: 160, band: 'build', sub: 'every reviewer role' },
  Fixing: { x: 1140, y: 305, w: 160, band: 'build', sub: 'engineer fixes findings' },
  CoverageGate: { x: 1340, y: 220, w: 160, band: 'build', sub: 'tests up to target' },
  ProvingTests: { x: 1540, y: 220, w: 160, band: 'build', sub: 'tests fail without it' },
  AwaitingApproval: { x: 1740, y: 220, w: 160, band: 'build', sub: 'a person approves' },
  OpeningPullRequest: { x: 140, y: 520, w: 160, band: 'pr', sub: 'rebase, push, open' },
  ResolvingConflict: { x: 340, y: 435, w: 160, band: 'pr', sub: 'merge base, settle it' },
  AwaitingCi: { x: 540, y: 520, w: 160, band: 'pr', sub: 'poller watches the PR' },
  AddressingReview: { x: 740, y: 435, w: 160, band: 'pr', sub: 'a person asked changes' },
  CheckingBase: { x: 740, y: 520, w: 160, band: 'pr', sub: 'is the base red too?' },
  AnsweringQuestion: { x: 740, y: 605, w: 160, band: 'pr', sub: 'reply, then back' },
  FixingCi: { x: 940, y: 435, w: 160, band: 'pr', sub: 'fix from trimmed logs' },
  WaitingOnBase: { x: 940, y: 605, w: 160, band: 'pr', sub: 'wait, spend no fix' },
  Approving: { x: 540, y: 860, w: 160, band: 'merge', sub: 'reviewer approves' },
  AwaitingReviewer: { x: 740, y: 775, w: 160, band: 'merge', sub: 'their approval' },
  HumanDriven: { x: 940, y: 775, w: 160, band: 'merge', sub: 'a person merges' },
  ReadyToMerge: { x: 940, y: 860, w: 160, band: 'merge', sub: 'label and checks' },
  Merging: { x: 1140, y: 860, w: 160, band: 'merge', sub: 'auto-merge or queue' },
  Merged: { x: 1340, y: 860, w: 160, band: 'merge', sub: 'done' },
  NeedsHuman: { x: 140, y: 790, w: 160, band: 'park', sub: 'any cap, fault, limit' },
  Cancelled: { x: 340, y: 790, w: 160, band: 'park', sub: 'closed or declined' },
};

/** A heading over each band, in its color. */
export const HEADINGS: { band: Band; text: string; x: number; y: number }[] = [
  { band: 'build', text: '1  Build and check, before anything is pushed', x: 60, y: 32 },
  { band: 'pr', text: '2  The pull request is open', x: 1100, y: 470 },
  { band: 'merge', text: '3  Approve and merge', x: 1100, y: 780 },
];

/** The line under the parks, which every state can reach and so get no arrows. */
export const PARKS_NOTE = { text: 'any state can land here: a cap, a fault, a rate limit, a cancel', x: 240, y: 845 };

export interface Route {
  /** `M x y` then `H x` and `V y` runs only. */
  d: string;
  /** Drawn with arrowheads at both ends; the arrow the other way travels it backwards. */
  both?: string;
  label?: { text: string; x: number; y: number; anchor?: 'start' | 'middle' | 'end' };
}

/** The route of every arrow drawn, by `From>To`. */
const ROUTES: Record<string, Route> = {
  // Band 1: build and check.
  'Received>PreparingWorktree': { d: 'M 220 220 H 260' },
  'PreparingWorktree>Generating': { d: 'M 420 212 H 440 V 135 H 460' },
  'PreparingWorktree>Implementing': { d: 'M 420 228 H 440 V 305 H 460' },
  'Generating>BuildGate': { d: 'M 620 135 H 640 V 212 H 660' },
  'Implementing>BuildGate': { d: 'M 620 305 H 640 V 228 H 660' },
  'BuildGate>BuildGate': { d: 'M 715 191 V 173 H 740 V 191' },
  'BuildGate>Migrating': { d: 'M 820 220 H 860' },
  'Migrating>Reviewing': { d: 'M 1020 220 H 1060' },
  'Migrating>OpeningPullRequest': { d: 'M 940 191 V 70 H 30 V 520 H 60', label: { text: 'after a clean rebase', x: 480, y: 62 } },
  'Reviewing>Fixing': { d: 'M 1140 249 V 276' },
  'Reviewing>CoverageGate': { d: 'M 1220 220 H 1260' },
  'Reviewing>ProvingTests': { d: 'M 1170 191 V 158 H 1510 V 191', label: { text: 'clean, nothing to cover', x: 1340, y: 150 } },
  'CoverageGate>CoverageGate': { d: 'M 1320 191 V 173 H 1345 V 191' },
  'CoverageGate>ProvingTests': { d: 'M 1420 220 H 1460' },
  'ProvingTests>ProvingTests': { d: 'M 1560 191 V 173 H 1585 V 191' },
  'ProvingTests>AwaitingApproval': { d: 'M 1620 220 H 1660' },

  // Every way back to BuildGate shares one line between the first two bands, into its bottom.
  'Migrating>BuildGate': { d: 'M 920 249 V 375 H 740 V 249' },
  'Fixing>BuildGate': { d: 'M 1140 334 V 375 H 740 V 249' },
  'CoverageGate>BuildGate': { d: 'M 1340 249 V 375 H 740 V 249' },
  'ProvingTests>BuildGate': { d: 'M 1500 249 V 375 H 740 V 249', both: 'BuildGate>ProvingTests', label: { text: 'back to BuildGate', x: 1420, y: 367 } },
  'OpeningPullRequest>BuildGate': { d: 'M 140 491 V 375 H 740 V 249' },
  'ResolvingConflict>BuildGate': { d: 'M 340 406 V 375 H 740 V 249' },
  'AddressingReview>BuildGate': { d: 'M 740 406 V 249' },
  'FixingCi>BuildGate': { d: 'M 960 406 V 375 H 740 V 249' },

  // From the end of band 1 round the outside to the start of band 2, as a line of text wraps.
  'ProvingTests>OpeningPullRequest': { d: 'M 1590 249 V 268 H 1865 V 960 H 30 V 520 H 60', label: { text: 'push and open the pull request', x: 960, y: 952 } },
  'AwaitingApproval>OpeningPullRequest': { d: 'M 1820 220 H 1865 V 960 H 30 V 520 H 60' },
  'ProvingTests>AwaitingCi': { d: 'M 1560 249 V 285 H 1845 V 655 H 570 V 549', label: { text: 'push to the open pull request', x: 1300, y: 647 } },
  // A pull request someone else opened, taken over (assumption 123): straight to its checks.
  'PreparingWorktree>AwaitingCi': { d: 'M 420 228 H 440 V 470 H 480 V 491', label: { text: 'pull request taken over', x: 452, y: 420, anchor: 'start' } },

  // Band 2: the pull request is open.
  'OpeningPullRequest>ResolvingConflict': { d: 'M 220 506 H 240 V 435 H 260' },
  'OpeningPullRequest>AwaitingCi': { d: 'M 220 520 H 460' },
  'AwaitingCi>AddressingReview': { d: 'M 620 506 H 640 V 435 H 660' },
  'AwaitingCi>CheckingBase': { d: 'M 620 520 H 660' },
  'AwaitingCi>AnsweringQuestion': { d: 'M 620 534 H 640 V 605 H 660' },
  'CheckingBase>FixingCi': { d: 'M 820 506 H 840 V 435 H 860' },
  'CheckingBase>WaitingOnBase': { d: 'M 820 534 H 840 V 605 H 860' },
  'WaitingOnBase>AwaitingCi': { d: 'M 940 634 V 655 H 570 V 549' },
  'AwaitingCi>Approving': { d: 'M 520 549 V 831', label: { text: 'green', x: 514, y: 700, anchor: 'end' } },

  // Band 3: approve and merge.
  'Reviewing>Approving': { d: 'M 1110 191 V 70 H 1885 V 925 H 540 V 889', both: 'Approving>Reviewing', label: { text: 'new commits get a review, and come back', x: 1500, y: 62 } },
  'Approving>ReadyToMerge': { d: 'M 620 860 H 860' },
  'Approving>AwaitingReviewer': { d: 'M 600 831 V 775 H 660' },
  'Approving>HumanDriven': { d: 'M 560 831 V 715 H 960 V 746' },
  'AwaitingReviewer>HumanDriven': { d: 'M 820 775 H 860' },
  'AwaitingReviewer>ReadyToMerge': { d: 'M 740 804 V 860 H 860' },
  'HumanDriven>ReadyToMerge': { d: 'M 925 804 V 831' },
  'ReadyToMerge>HumanDriven': { d: 'M 955 831 V 804' },
  'ReadyToMerge>Merging': { d: 'M 1020 852 H 1060' },
  'Merging>ReadyToMerge': { d: 'M 1060 868 H 1020' },
  'Merging>Merged': { d: 'M 1220 860 H 1260' },
};

/** The one crossing the machine forces, between these routes, drawn with a gap. */
export const ALLOWED_CROSSINGS: readonly (readonly [string, string])[] = [
  ['Reviewing>Approving', 'ProvingTests>OpeningPullRequest'],
  ['Reviewing>Approving', 'AwaitingApproval>OpeningPullRequest'],
  // The takeover's way in reaches the second band only across the line back to BuildGate.
  ['PreparingWorktree>AwaitingCi', 'OpeningPullRequest>BuildGate'],
  ['PreparingWorktree>AwaitingCi', 'ResolvingConflict>BuildGate'],
];

/** What each state means, in a sentence, for the panel a click opens. */
export const MEANING: Record<string, string> = {
  Received: 'An issue assigned to the coder became a job. Preflight checks the repo is allowed and the spec is complete.',
  PreparingWorktree: 'The repo is cloned or fetched, the job gets its own git worktree, and the teampack is copied into .agent/.',
  Generating: 'Greenfield only: the engineer writes a new service in scoped passes (foundation, one per slice, tests, finalize).',
  Implementing: 'Brownfield: the engineer applies the spec to the existing code. Writing only; the gates build and test.',
  BuildGate: 'The stack adapter builds and tests. A failure goes back to the engineer to repair, up to the build_repairs cap.',
  Migrating: 'The stack adapter checks for a pending database migration and has one written when needed.',
  Reviewing: 'Every reviewer role in the teampack reviews in parallel. Findings at fix_severity or worse go back to be fixed.',
  Fixing: 'The engineer fixes the findings. Any code change builds again and every reviewer looks again.',
  CoverageGate: 'Once, where the repo can measure: below target, the test-engineer adds tests. Coverage never blocks.',
  ProvingTests: 'Before every push: in a throwaway copy the code is undone and the tests kept. The changed tests must fail.',
  AwaitingApproval: 'Only when the spec or repo asks for approval: parked before anything is pushed, until a person approves.',
  OpeningPullRequest: 'The branch is rebased on a base that moved, pushed, and the pull request opened as the coder.',
  AwaitingCi: 'The poller watches the pull request: its checks, reviews, questions, conflicts, and the auto-merge label.',
  Approving: 'Green: the reviewer account approves, after reviewing any commits nobody reviewed yet.',
  CheckingBase: 'A red check: does the base branch fail the same tests? If so, it is not this job’s fault.',
  WaitingOnBase: 'Every failing test fails on the base too: the job waits, spending no fix, until the base is green again.',
  FixingCi: 'The engineer fixes the red check from trimmed logs, with the base merged in first.',
  AddressingReview: 'A person requested changes: the engineer works through their review.',
  AnsweringQuestion: 'A review comment asks a question: a reply-only session answers it, then the job goes back where it was.',
  ResolvingConflict: 'The branch conflicts with the base: the base is merged in and the engineer settles the conflict.',
  ReadyToMerge: 'Green and approved: the merge preconditions are checked, the auto-merge label among them.',
  Merging: 'Auto-merge is turned on, or the pull request enters the merge queue.',
  AwaitingReviewer: 'A person’s change request is fixed and green: waits until that person approves.',
  HumanDriven: 'A person merges: auto-merge is off, or the pull request changes files a person must merge. The job page says which. Adding the label hands the pull request back to the agents, unless such files are changed.',
  NeedsHuman: 'Parked on a cap, a fault, or a rate limit, from any state. Resume picks up where it stopped, with fresh caps.',
  Merged: 'Done. The worktree is removed, and the checks after the merge file flaky and slow tests as new issues.',
  Cancelled: 'Ended by Cancel on the dashboard, by closing the issue or pull request, or by declining approval.',
};

/** The parts of the system around the state machine. */
export const COMPONENTS = [
  { key: 'tracker', label: 'Tracker', detail: 'GitHub Issues: intake, sub-issues, attachments, follow-up issues' },
  { key: 'harness', label: 'Harness', detail: 'Claude Code, Codex, OpenCode: one subprocess per agent session' },
  { key: 'teampack', label: 'Teampack', detail: 'Roles, models, caps, prompts, and standards the agents follow' },
  { key: 'stack', label: 'Stack', detail: 'dotnet, node, jvm: build, test, coverage, migrate' },
  { key: 'codehost', label: 'Code host (forge)', detail: 'GitHub: push, pull requests, checks, reviews, merge' },
  { key: 'database', label: 'Database', detail: 'SQLite or Postgres: every transition and its ledger, in one transaction' },
] as const;

export type ComponentKey = (typeof COMPONENTS)[number]['key'];

/** Which parts the work a state asks for uses, by the kind of that work. */
const USES: Record<string, ComponentKey[]> = {
  preflight: ['tracker'],
  'prepare-worktree': ['codehost', 'teampack'],
  build: ['stack'],
  migrate: ['stack'],
  review: ['harness', 'teampack'],
  coverage: ['stack'],
  prove: ['stack'],
  'open-pull-request': ['codehost'],
  approve: ['codehost', 'harness'],
  'check-merge-preconditions': ['codehost'],
  'enable-auto-merge': ['codehost'],
  'follow-base-ci': ['codehost'],
  'flaky-tests': ['codehost', 'tracker'],
  'slow-tests': ['codehost', 'tracker'],
};

/** The parts a state uses: its entry work, any session, and the code host while a pull request is open. */
export function componentsOf(state: MachineState): Set<ComponentKey> {
  const used = new Set<ComponentKey>(['database']);
  for (const work of state.entry) {
    if (work.startsWith('session:')) {
      used.add('harness');
      used.add('teampack');
    }
    for (const part of USES[work] ?? []) used.add(part);
  }
  if (state.pullRequest && !state.terminal) used.add('codehost');
  return used;
}

/** The jobs the dots play out, each a list of states the machine can walk in order. */
export const JOURNEYS: { name: string; states: string[] }[] = [
  {
    name: 'straight through',
    states: ['Received', 'PreparingWorktree', 'Implementing', 'BuildGate', 'Migrating', 'Reviewing', 'ProvingTests', 'OpeningPullRequest', 'AwaitingCi', 'Approving', 'ReadyToMerge', 'Merging', 'Merged'],
  },
  {
    name: 'a review fix and a red check',
    states: ['Received', 'PreparingWorktree', 'Implementing', 'BuildGate', 'Migrating', 'Reviewing', 'Fixing', 'BuildGate', 'Migrating', 'Reviewing', 'ProvingTests', 'OpeningPullRequest', 'AwaitingCi', 'CheckingBase', 'FixingCi', 'BuildGate', 'ProvingTests', 'AwaitingCi', 'Approving', 'ReadyToMerge', 'Merging', 'Merged'],
  },
  {
    name: 'greenfield, approved first, merged by a person',
    states: ['Received', 'PreparingWorktree', 'Generating', 'BuildGate', 'Migrating', 'Reviewing', 'CoverageGate', 'CoverageGate', 'BuildGate', 'Migrating', 'Reviewing', 'ProvingTests', 'AwaitingApproval', 'OpeningPullRequest', 'AwaitingCi', 'Approving', 'HumanDriven', 'ReadyToMerge', 'Merging', 'Merged'],
  },
  {
    name: 'repairs, a conflict, and a red base',
    states: ['Received', 'PreparingWorktree', 'Implementing', 'BuildGate', 'BuildGate', 'Migrating', 'Reviewing', 'ProvingTests', 'ProvingTests', 'BuildGate', 'Migrating', 'Reviewing', 'ProvingTests', 'OpeningPullRequest', 'ResolvingConflict', 'BuildGate', 'Migrating', 'OpeningPullRequest', 'AwaitingCi', 'CheckingBase', 'WaitingOnBase', 'AwaitingCi', 'Approving', 'ReadyToMerge', 'Merging', 'Merged'],
  },
  {
    name: 'a person reviews',
    states: ['Received', 'PreparingWorktree', 'Implementing', 'BuildGate', 'Migrating', 'Reviewing', 'ProvingTests', 'OpeningPullRequest', 'AwaitingCi', 'AddressingReview', 'BuildGate', 'ProvingTests', 'AwaitingCi', 'Approving', 'Reviewing', 'Approving', 'AwaitingReviewer', 'ReadyToMerge', 'Merging', 'Merged'],
  },
];

export interface Placed extends MachineState, Place {
  /** Not placed by this file: drawn in the bottom row with a warning. */
  unplaced: boolean;
}

export interface Edge {
  from: string;
  to: string;
  events: string[];
  counters: string[];
  /** Goes back to a state earlier in the machine's order, or repeats its own state: a loop. */
  loop: boolean;
  /** The key of the route drawn for it, and whether it travels that route backwards. */
  route: string | null;
  reverse: boolean;
}

export interface Diagram {
  nodes: Placed[];
  /** Every arrow drawn: the machine's own moves that are not parks or repeats, and every journey hop. */
  edges: Edge[];
  unplaced: string[];
  /** Arrows the machine has that have no route here yet. */
  unrouted: string[];
}

const BOTH_BY_REVERSE = new Map(Object.entries(ROUTES).flatMap(([key, route]) => (route.both ? [[route.both, key] as const] : [])));
const journeyHops = new Set(JOURNEYS.flatMap((journey) => journey.states.slice(1).map((to, index) => `${journey.states[index]}>${to}`)));

/**
 * The arrows to draw: the machine's moves that lead somewhere, less parks and cancels (every state
 * has them; the panel lists them), staying put without a capped session, the shared moves a merge or
 * close on the code host makes, and a move repeated from a later state on the same event as from an
 * earlier one (the panel lists those too). A journey hop is always drawn.
 */
export function diagramOf(graph: MachineGraph): Diagram {
  const order = new Map(graph.states.map((state, index) => [state.name, index]));
  const sessionStates = new Set(graph.states.filter((state) => state.session).map((state) => state.name));
  const unplaced = graph.states.filter((state) => PLACES[state.name] === undefined).map((state) => state.name);
  const nodes = graph.states.map((state): Placed => {
    const place = PLACES[state.name];
    if (place) return { ...state, ...place, unplaced: false };
    return { ...state, x: 1200 + unplaced.indexOf(state.name) * 180, y: 560, w: 160, band: 'park', sub: 'not placed yet', unplaced: true };
  });

  const candidates = new Map<string, { from: string; to: string; events: string[]; counters: string[]; shared: boolean }>();
  for (const move of graph.transitions) {
    if (!order.has(move.to) || move.to === 'NeedsHuman' || move.to === 'Cancelled') continue;
    const key = `${move.from}>${move.to}`;
    if (move.from === move.to && (move.counter === null || !sessionStates.has(move.from)) && !journeyHops.has(key)) continue;
    const edge = candidates.get(key) ?? { from: move.from, to: move.to, events: [], counters: [], shared: true };
    if (!move.shared) edge.shared = false;
    if (!edge.events.includes(move.event)) edge.events.push(move.event);
    if (move.counter && !edge.counters.includes(move.counter)) edge.counters.push(move.counter);
    candidates.set(key, edge);
  }
  const all = [...candidates.values()];
  const repeat = (edge: (typeof all)[number]) =>
    all.some((other) => other !== edge && other.to === edge.to && order.get(other.from)! < order.get(edge.from)! && edge.events.every((event) => other.events.includes(event)));

  const edges: Edge[] = [];
  const unrouted: string[] = [];
  for (const edge of all) {
    const key = `${edge.from}>${edge.to}`;
    if (!journeyHops.has(key) && (edge.shared || repeat(edge))) continue;
    const reverse = BOTH_BY_REVERSE.get(key);
    const route = ROUTES[key] ? key : (reverse ?? null);
    if (route === null) unrouted.push(key);
    edges.push({
      from: edge.from,
      to: edge.to,
      events: edge.events,
      counters: edge.counters,
      loop: edge.from === edge.to || order.get(edge.to)! < order.get(edge.from)!,
      route,
      reverse: route !== null && route !== key,
    });
  }
  return { nodes, edges, unplaced, unrouted };
}

export function routeOf(key: string): Route | undefined {
  return ROUTES[key];
}

/** Every route key, for the check that none is left over from an arrow the machine dropped. */
export function routeKeys(): string[] {
  return Object.keys(ROUTES);
}

/** The hops of the journeys the machine has no transition for, as `From → To`. */
export function brokenHops(graph: MachineGraph): string[] {
  const moves = new Set(graph.transitions.map((move) => `${move.from}>${move.to}`));
  return [...journeyHops].filter((hop) => !moves.has(hop)).map((hop) => hop.replace('>', ' → '));
}

interface Segment {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

/** The straight runs of a route. */
export function segmentsOf(d: string): Segment[] {
  const tokens = d.trim().split(/[\s,]+/);
  const segments: Segment[] = [];
  let x = 0;
  let y = 0;
  for (let i = 0; i < tokens.length; i++) {
    const command = tokens[i];
    if (command === 'M') {
      x = Number(tokens[++i]);
      y = Number(tokens[++i]);
    } else if (command === 'H' || command === 'V') {
      const value = Number(tokens[++i]);
      const next = command === 'H' ? { x: value, y } : { x, y: value };
      segments.push({ x1: x, y1: y, x2: next.x, y2: next.y });
      x = next.x;
      y = next.y;
    } else {
      throw new Error(`a route may only use M, H, and V: ${d}`);
    }
  }
  return segments;
}

const between = (value: number, a: number, b: number) => value >= Math.min(a, b) && value <= Math.max(a, b);

function meet(a: Segment, b: Segment): boolean {
  const aH = a.y1 === a.y2;
  const bH = b.y1 === b.y2;
  if (aH && bH) return a.y1 === b.y1 && Math.max(Math.min(a.x1, a.x2), Math.min(b.x1, b.x2)) <= Math.min(Math.max(a.x1, a.x2), Math.max(b.x1, b.x2));
  if (!aH && !bH) return a.x1 === b.x1 && Math.max(Math.min(a.y1, a.y2), Math.min(b.y1, b.y2)) <= Math.min(Math.max(a.y1, a.y2), Math.max(b.y1, b.y2));
  const [h, v] = aH ? [a, b] : [b, a];
  return between(v.x1, h.x1, h.x2) && between(h.y1, v.y1, v.y2);
}

/**
 * Where the drawing breaks its own rules: two routes that touch or cross, other than routes into the
 * same state or out of the same one (which may merge) and the allowed crossing; a route through a
 * box; two boxes that overlap.
 */
export function crossings(diagram: Diagram): string[] {
  const problems: string[] = [];
  const keys = [...new Set(diagram.edges.flatMap((edge) => (edge.route ? [edge.route] : [])))];
  const ends = (key: string) => key.split('>') as [string, string];
  const allowed = new Set(ALLOWED_CROSSINGS.map(([a, b]) => [a, b].sort().join('|')));
  for (let i = 0; i < keys.length; i++) {
    for (let j = i + 1; j < keys.length; j++) {
      const [a, b] = [keys[i]!, keys[j]!];
      const [aFrom, aTo] = ends(a);
      const [bFrom, bTo] = ends(b);
      if (aTo === bTo || aFrom === bFrom || allowed.has([a, b].sort().join('|'))) continue;
      const touch = segmentsOf(ROUTES[a]!.d).some((sa) => segmentsOf(ROUTES[b]!.d).some((sb) => meet(sa, sb)));
      if (touch) problems.push(`${a} meets ${b}`);
    }
  }
  const boxes = diagram.nodes.map((node) => ({ name: node.name, left: node.x - node.w / 2, right: node.x + node.w / 2, top: node.y - BOX_HEIGHT / 2, bottom: node.y + BOX_HEIGHT / 2 }));
  for (const key of keys) {
    for (const s of segmentsOf(ROUTES[key]!.d)) {
      for (const box of boxes) {
        const inX = Math.max(Math.min(s.x1, s.x2), box.left + 1) < Math.min(Math.max(s.x1, s.x2), box.right - 1) || (s.x1 === s.x2 && s.x1 > box.left && s.x1 < box.right);
        const inY = Math.max(Math.min(s.y1, s.y2), box.top + 1) < Math.min(Math.max(s.y1, s.y2), box.bottom - 1) || (s.y1 === s.y2 && s.y1 > box.top && s.y1 < box.bottom);
        if (inX && inY) problems.push(`${key} runs through ${box.name}`);
      }
    }
  }
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      const [a, b] = [boxes[i]!, boxes[j]!];
      if (a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom) problems.push(`${a.name} overlaps ${b.name}`);
    }
  }
  return problems;
}
