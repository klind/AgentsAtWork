/**
 * The Architecture page's hand-written part (decided by Kristian, 2026-11-29): where each state sits,
 * what it means in plain words, which parts of the system its work uses, and the tour the dot takes.
 * The arrows themselves come from the runtime's state machine (`GET /machine`), so a new state or
 * loop shows up without anyone redrawing it. A state this file does not place is still drawn, in a
 * row of its own, and the tests fail until it is placed (test/runtime/architecture.test.ts).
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

/** The size of a state's box on the diagram, and of the whole drawing. */
export const BOX = { width: 148, height: 40 };
export const CANVAS = { width: 1460, height: 660 };

/**
 * Where each state's box is centered. The top row is the job on the runtime's machine, before
 * anything is pushed; the row below runs back from right to left once the pull request is open on
 * the code host, with its side trips under it; parks sit at the bottom left.
 */
const PLACES: Record<string, { x: number; y: number }> = {
  Received: { x: 90, y: 110 },
  PreparingWorktree: { x: 250, y: 110 },
  Generating: { x: 410, y: 40 },
  Implementing: { x: 410, y: 110 },
  BuildGate: { x: 570, y: 110 },
  Migrating: { x: 730, y: 110 },
  Reviewing: { x: 890, y: 110 },
  Fixing: { x: 890, y: 190 },
  CoverageGate: { x: 1050, y: 110 },
  ProvingTests: { x: 1210, y: 110 },
  AwaitingApproval: { x: 1370, y: 110 },
  OpeningPullRequest: { x: 1370, y: 350 },
  AwaitingCi: { x: 1130, y: 350 },
  Approving: { x: 890, y: 350 },
  AwaitingReviewer: { x: 770, y: 270 },
  ReadyToMerge: { x: 650, y: 350 },
  HumanDriven: { x: 530, y: 270 },
  Merging: { x: 410, y: 350 },
  Merged: { x: 170, y: 350 },
  WaitingOnBase: { x: 1370, y: 470 },
  CheckingBase: { x: 1210, y: 470 },
  FixingCi: { x: 1050, y: 470 },
  ResolvingConflict: { x: 890, y: 470 },
  AddressingReview: { x: 730, y: 470 },
  AnsweringQuestion: { x: 570, y: 470 },
  NeedsHuman: { x: 250, y: 600 },
  Cancelled: { x: 90, y: 600 },
};

/** The two bands of the drawing, with their labels. */
export const BANDS = [
  { label: 'Before the pull request: on the runtime’s machine', y: 0, height: 230 },
  { label: 'The pull request: on the code host', y: 240, height: 290 },
  { label: 'Parked or ended', y: 540, height: 110 },
];

/** What each state means, in a sentence. */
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
  HumanDriven: 'No auto-merge label: a person merges. Adding the label hands the pull request back to the agents.',
  NeedsHuman: 'Parked on a cap, a fault, or a rate limit. Resume picks up where it stopped, with fresh caps.',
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

/** The dot's tour: a job with one review fix and one red check, from the issue to the merge. */
export const TOUR: { state: string; says: string }[] = [
  { state: 'Received', says: 'An issue is assigned to the coder. The runtime takes it as a job.' },
  { state: 'PreparingWorktree', says: 'Its own worktree, with the teampack inside.' },
  { state: 'Implementing', says: 'The engineer agent writes the change.' },
  { state: 'BuildGate', says: 'Build and test. A hard gate.' },
  { state: 'Migrating', says: 'No migration needed.' },
  { state: 'Reviewing', says: 'Reviewers find something worth fixing.' },
  { state: 'Fixing', says: 'The engineer fixes the findings.' },
  { state: 'BuildGate', says: 'Loop: any code change builds again.' },
  { state: 'Migrating', says: 'Still nothing to migrate.' },
  { state: 'Reviewing', says: 'Every reviewer looks again. Clean.' },
  { state: 'ProvingTests', says: 'The new tests fail without the change, so they prove it.' },
  { state: 'OpeningPullRequest', says: 'Rebased, pushed, pull request opened.' },
  { state: 'AwaitingCi', says: 'The poller watches CI.' },
  { state: 'CheckingBase', says: 'A check is red. Is the base red too? No.' },
  { state: 'FixingCi', says: 'The engineer fixes it from the trimmed logs.' },
  { state: 'BuildGate', says: 'Loop: build before every push.' },
  { state: 'ProvingTests', says: 'Proved again, then pushed.' },
  { state: 'AwaitingCi', says: 'CI runs again. Green.' },
  { state: 'Approving', says: 'The reviewer account approves.' },
  { state: 'ReadyToMerge', says: 'The auto-merge label is there.' },
  { state: 'Merging', says: 'Auto-merge or the merge queue.' },
  { state: 'Merged', says: 'Merged. Worktree removed, follow-up checks run.' },
];

export interface Placed extends MachineState {
  x: number;
  y: number;
  /** Not placed by this file: drawn in the row for new states. */
  unplaced: boolean;
}

export interface Edge {
  from: string;
  to: string;
  events: string[];
  counters: string[];
  /** Goes back to a state earlier in the machine's order, or repeats its own state: a loop. */
  loop: boolean;
  /** Into NeedsHuman or Cancelled: drawn only when parks are shown. */
  park: boolean;
  /**
   * The same move, on the same event, as from a state earlier in the machine's order, such as a
   * change request from ReadyToMerge as from AwaitingCi: drawn only while one of its ends is in focus.
   */
  repeat: boolean;
}

export interface Diagram {
  nodes: Placed[];
  edges: Edge[];
  /** Every state not placed by this file. */
  unplaced: string[];
}

/** The diagram from the machine: boxes where this file places them, arrows from the transitions. */
export function diagramOf(graph: MachineGraph): Diagram {
  const order = new Map(graph.states.map((state, index) => [state.name, index]));
  const unplaced = graph.states.filter((state) => PLACES[state.name] === undefined).map((state) => state.name);
  const nodes = graph.states.map((state): Placed => {
    const place = PLACES[state.name];
    if (place) return { ...state, ...place, unplaced: false };
    const index = unplaced.indexOf(state.name);
    return { ...state, x: 570 + index * 160, y: 600, unplaced: true };
  });
  const sessionStates = new Set(graph.states.filter((state) => state.session).map((state) => state.name));
  const edges = new Map<string, Edge>();
  for (const move of graph.transitions) {
    if (!order.has(move.to)) continue;
    // Rules bound to groups of states are drawn only where they lead somewhere new, such as a merge
    // on the code host into Merged; parks, cancels, and label changes would be an arrow from every box.
    if (move.shared && (move.from === move.to || move.to === 'NeedsHuman' || move.to === 'Cancelled')) continue;
    // Staying put is drawn only for a capped loop that runs a session, such as a build repair.
    if (move.from === move.to && (move.counter === null || !sessionStates.has(move.from))) continue;
    const key = `${move.from}>${move.to}`;
    const edge = edges.get(key) ?? {
      from: move.from,
      to: move.to,
      events: [],
      counters: [],
      loop: move.from === move.to || order.get(move.to)! < order.get(move.from)!,
      park: move.to === 'NeedsHuman' || move.to === 'Cancelled',
      // A shared move, such as a merge by hand from any open pull request, shows only while in focus.
      repeat: move.shared,
    };
    if (!move.shared) edge.repeat = false;
    if (!edge.events.includes(move.event)) edge.events.push(move.event);
    if (move.counter && !edge.counters.includes(move.counter)) edge.counters.push(move.counter);
    edges.set(key, edge);
  }
  const all = [...edges.values()];
  const toured = new Set(TOUR.slice(1).map((stop, index) => `${TOUR[index]!.state}>${stop.state}`));
  for (const edge of all) {
    // The tour's own path is always drawn.
    edge.repeat =
      !toured.has(`${edge.from}>${edge.to}`) &&
      (edge.repeat || all.some((other) => other !== edge && other.to === edge.to && order.get(other.from)! < order.get(edge.from)! && edge.events.every((event) => other.events.includes(event))));
  }
  return { nodes, edges: all, unplaced };
}

/** The hops of the tour the machine has no transition for, as `From → To`. */
export function brokenHops(graph: MachineGraph): string[] {
  const moves = new Set(graph.transitions.map((move) => `${move.from}>${move.to}`));
  return TOUR.slice(1)
    .map((stop, index) => [TOUR[index]!.state, stop.state] as const)
    .filter(([from, to]) => !moves.has(`${from}>${to}`))
    .map(([from, to]) => `${from} → ${to}`);
}

/** Where a box's border meets the line from its center toward a point. */
function border(node: { x: number; y: number }, toward: { x: number; y: number }) {
  const dx = toward.x - node.x;
  const dy = toward.y - node.y;
  if (dx === 0 && dy === 0) return { x: node.x, y: node.y };
  const scale = Math.min(BOX.width / 2 / Math.abs(dx || 1e-9), BOX.height / 2 / Math.abs(dy || 1e-9));
  return { x: node.x + dx * scale, y: node.y + dy * scale };
}

/** The SVG path of an arrow between two boxes, a small loop above a box that repeats itself. */
export function pathOf(from: { x: number; y: number }, to: { x: number; y: number }, loop: boolean): string {
  if (from.x === to.x && from.y === to.y) {
    const top = from.y - BOX.height / 2;
    return `M ${from.x - 22} ${top} C ${from.x - 30} ${top - 34}, ${from.x + 30} ${top - 34}, ${from.x + 22} ${top}`;
  }
  // A loop back bends away from the straight line, so it does not run over the boxes between.
  const bend = loop ? Math.min(140, 40 + Math.hypot(to.x - from.x, to.y - from.y) / 6) : 0;
  const mid = { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 };
  const length = Math.hypot(to.x - from.x, to.y - from.y);
  const normal = { x: -(to.y - from.y) / length, y: (to.x - from.x) / length };
  const control = { x: mid.x + normal.x * bend, y: mid.y + normal.y * bend };
  const start = border(from, loop ? control : to);
  const end = border(to, loop ? control : from);
  return `M ${start.x} ${start.y} Q ${control.x} ${control.y} ${end.x} ${end.y}`;
}
