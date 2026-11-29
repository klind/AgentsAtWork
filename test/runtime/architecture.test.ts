import { describe, expect, it } from 'vitest';
import { brokenHops, diagramOf, MEANING } from '../../dashboard/src/lib/architecture.js';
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

  it('walks a tour the machine can take, hop by hop', () => {
    expect(brokenHops(graph)).toEqual([]);
  });

  it('draws the loops back as loops, and the repeated side trips only once', () => {
    const edges = diagramOf(graph).edges;
    const edge = (from: string, to: string) => edges.find((one) => one.from === from && one.to === to);
    expect(edge('Fixing', 'BuildGate')).toMatchObject({ loop: true, repeat: false });
    expect(edge('BuildGate', 'BuildGate')).toMatchObject({ loop: true, counters: ['build_repairs'] });
    expect(edge('AwaitingCi', 'AddressingReview')).toMatchObject({ repeat: false });
    expect(edge('ReadyToMerge', 'AddressingReview')).toMatchObject({ repeat: true });
    expect(edge('Merging', 'Merged')).toMatchObject({ repeat: false });
    expect(edge('AwaitingCi', 'Merged')).toMatchObject({ repeat: true });
    expect(edge('AwaitingCi', 'AwaitingCi')).toBeUndefined();
  });

  it('draws a state the layout does not know, rather than dropping it', () => {
    const extra = { ...graph, states: [...graph.states, { name: 'Somewhere', terminal: false, session: false, pullRequest: false, entry: [] }] };
    const diagram = diagramOf(extra);
    expect(diagram.unplaced).toEqual(['Somewhere']);
    expect(diagram.nodes.find((node) => node.name === 'Somewhere')).toMatchObject({ unplaced: true });
  });
});
