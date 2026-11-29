import { describe, expect, it } from 'vitest';
import { brokenHops, crossings, diagramOf, MEANING, routeKeys, segmentsOf } from '../../dashboard/src/lib/architecture.js';
import { machineGraph } from '../../src/runtime/machine/graph.js';
import { STATES } from '../../src/runtime/machine/states.js';

/**
 * The Architecture page draws the state machine from the runtime's own table; what it writes by hand
 * (where a state sits, its words, the dot's tour) must keep up with the machine, or these fail.
 */
describe('the architecture diagram against the state machine', () => {
  const graph = machineGraph();

  it('serves every state, and every transition of the table with its guards, counter, and whether it is shared', () => {
    expect(graph.states.map((state) => state.name)).toEqual([...STATES]);
    expect(graph.transitions).toContainEqual({ from: 'BuildGate', event: 'BuildFailed', to: 'BuildGate', when: ['build_repairs under cap'], counter: 'build_repairs', shared: false });
    expect(graph.transitions).toContainEqual({ from: 'NeedsHuman', event: 'ResumeRequested', to: 'resume', when: [], counter: null, shared: false });
    expect(graph.transitions).toContainEqual(expect.objectContaining({ from: 'Merging', event: 'PullRequestMerged', to: 'Merged', shared: true }));
    expect(graph.states.find((state) => state.name === 'Implementing')).toEqual({ name: 'Implementing', terminal: false, session: true, pullRequest: false, entry: ['session:implement'] });
  });

  it('places every state and has words for each', () => {
    expect(diagramOf(graph).unplaced).toEqual([]);
    expect(STATES.filter((state) => MEANING[state] === undefined)).toEqual([]);
  });

  it('has a route for every arrow it draws, and no route left over', () => {
    const diagram = diagramOf(graph);
    expect(diagram.unrouted).toEqual([]);
    const used = new Set(diagram.edges.map((edge) => edge.route));
    expect(routeKeys().filter((key) => !used.has(key))).toEqual([]);
  });

  it('crosses no line but the one the machine forces, runs no line through a box, and overlaps no boxes', () => {
    expect(crossings(diagramOf(graph))).toEqual([]);
  });

  it('plays journeys the machine can take, hop by hop', () => {
    expect(brokenHops(graph)).toEqual([]);
  });

  it('draws loops as loops, a move both ways on one line, and leaves out parks and repeated side trips', () => {
    const edges = diagramOf(graph).edges;
    const edge = (from: string, to: string) => edges.find((one) => one.from === from && one.to === to);
    expect(edge('Fixing', 'BuildGate')).toMatchObject({ loop: true, route: 'Fixing>BuildGate', reverse: false });
    expect(edge('BuildGate', 'BuildGate')).toMatchObject({ loop: true, counters: expect.arrayContaining(['build_repairs']) });
    expect(edge('Approving', 'Reviewing')).toMatchObject({ route: 'Reviewing>Approving', reverse: true });
    expect(edge('Merging', 'Merged')).toBeDefined();
    expect(edge('AwaitingCi', 'AddressingReview')).toBeDefined();
    expect(edge('ReadyToMerge', 'AddressingReview')).toBeUndefined();
    expect(edge('AwaitingCi', 'AwaitingCi')).toBeUndefined();
    expect(edges.filter((one) => one.to === 'NeedsHuman' || one.to === 'Cancelled')).toEqual([]);
  });

  it('finds a line through a box, overlapping boxes, and a route that uses more than straight runs', () => {
    const diagram = diagramOf(graph);
    expect(segmentsOf('M 0 0 H 10 V 20')).toEqual([
      { x1: 0, y1: 0, x2: 10, y2: 0 },
      { x1: 10, y1: 0, x2: 10, y2: 20 },
    ]);
    expect(() => segmentsOf('M 0 0 L 10 10')).toThrow(/only use M, H, and V/);
    const movedTo = (y: number) => crossings({ ...diagram, nodes: diagram.nodes.map((node) => (node.name === 'Fixing' ? { ...node, y } : node)) });
    expect(movedTo(375)).toEqual(expect.arrayContaining(['CoverageGate>BuildGate runs through Fixing']));
    expect(movedTo(240).filter((problem) => problem.includes('overlaps'))).toEqual(['Reviewing overlaps Fixing']);
  });

  it('draws a state the layout does not know, rather than dropping it', () => {
    const extra = { ...graph, states: [...graph.states, { name: 'Somewhere', terminal: false, session: false, pullRequest: false, entry: [] }] };
    const diagram = diagramOf(extra);
    expect(diagram.unplaced).toEqual(['Somewhere']);
    expect(diagram.nodes.find((node) => node.name === 'Somewhere')).toMatchObject({ unplaced: true });
  });
});
