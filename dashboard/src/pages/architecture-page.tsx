import { Pause, Play, RotateCcw, SkipBack, SkipForward } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { PageHeader } from '@/components/app-shell';
import { Notice } from '@/components/notice';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { usePoll } from '@/hooks/use-poll';
import { BANDS, BOX, CANVAS, COMPONENTS, MEANING, TOUR, brokenHops, componentsOf, diagramOf, pathOf, type Edge, type MachineGraph, type Placed } from '@/lib/architecture';
import { cn } from 'cn';

/** How long the dot takes along one arrow, and how long it rests on a state, in milliseconds. */
const MOVE_MS = 1100;
const REST_MS = 900;
const END_MS = 2600;

const reducedMotion = () => typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/**
 * The Architecture page (asked for by Kristian, 2026-11-29): the job's state machine drawn from the
 * runtime's own transition table, with a dot that walks a job from the issue to the merge, loops
 * included. A state opens what it does and where it can go; the parts of the system its work uses
 * light up above the drawing.
 */
export function ArchitecturePage() {
  const { data, error } = usePoll<MachineGraph>('/machine', 60000);
  const diagram = useMemo(() => (data ? diagramOf(data) : null), [data]);
  const broken = useMemo(() => (data ? brokenHops(data) : []), [data]);
  const [step, setStep] = useState(0);
  const [playing, setPlaying] = useState(() => !reducedMotion());
  const [parks, setParks] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [dot, setDot] = useState<{ x: number; y: number } | null>(null);
  const paths = useRef(new Map<string, SVGPathElement>());

  useEffect(() => {
    document.title = 'Architecture · AgentsAtWork';
  }, []);

  const nodes = useMemo(() => new Map((diagram?.nodes ?? []).map((node) => [node.name, node])), [diagram]);
  const tourOk = diagram !== null && broken.length === 0 && TOUR.every((stop) => nodes.has(stop.state));
  const here = TOUR[step]!;
  const hop = step > 0 ? `${TOUR[step - 1]!.state}>${here.state}` : null;

  // The dot moves along the arrow into the tour's current state, rests there, then the tour goes on.
  useEffect(() => {
    if (!tourOk) return;
    const target = nodes.get(here.state)!;
    const path = hop ? paths.current.get(hop) : undefined;
    if (!path || reducedMotion()) {
      setDot({ x: target.x, y: target.y });
    } else {
      let frame = 0;
      const start = performance.now();
      const total = path.getTotalLength();
      const move = (now: number) => {
        const t = Math.min(1, (now - start) / MOVE_MS);
        const eased = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
        const point = path.getPointAtLength(total * eased);
        setDot({ x: point.x, y: point.y });
        if (t < 1) frame = requestAnimationFrame(move);
        else setDot({ x: target.x, y: target.y });
      };
      frame = requestAnimationFrame(move);
      return () => cancelAnimationFrame(frame);
    }
  }, [step, tourOk, nodes, here.state, hop]);

  useEffect(() => {
    if (!playing || !tourOk) return;
    const last = step === TOUR.length - 1;
    const timer = setTimeout(() => setStep(last ? 0 : step + 1), last ? END_MS : (step === 0 ? 0 : MOVE_MS) + REST_MS);
    return () => clearTimeout(timer);
  }, [playing, step, tourOk]);

  const focus = selected ?? (tourOk ? here.state : null);
  const focused = focus ? (nodes.get(focus) ?? null) : null;
  const lit = focused ? componentsOf(focused) : new Set<string>();
  const shown = (diagram?.edges ?? []).filter((edge) => (parks || !edge.park) && (!edge.repeat || edge.from === focus || edge.to === focus));

  const go = (to: number) => {
    setPlaying(false);
    setStep((to + TOUR.length) % TOUR.length);
  };

  return (
    <>
      <PageHeader>
        <span className="font-medium">Architecture</span>
      </PageHeader>
      <div className="flex flex-col gap-4 p-4 md:p-6">
        {error && <Notice tone="bad">Cannot read the state machine: {error}</Notice>}
        {!data && !error && <p className="text-sm text-muted-foreground">Loading.</p>}
        {diagram && (
          <>
            <div>
              <h1 className="text-xl font-semibold">How a job flows</h1>
              <p className="mt-1 max-w-3xl text-sm text-muted-foreground">
                Every box is a state of the runtime’s state machine, and every arrow a transition, read from the machine itself. No AI decides what comes next: code does, and agents only work inside a state. Dashed amber arrows are loops back. Click a state to see what it does.
              </p>
            </div>

            {diagram.unplaced.length > 0 && <Notice tone="warn">New states the diagram does not place yet, drawn at the bottom: {diagram.unplaced.join(', ')}.</Notice>}
            {broken.length > 0 && <Notice tone="warn">The tour stops: the machine no longer has {broken.join(', ')}.</Notice>}

            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-6">
              {COMPONENTS.map((part) => (
                <div
                  key={part.key}
                  className={cn('rounded-lg border bg-card px-3 py-2 transition-colors duration-300', lit.has(part.key) ? 'border-primary bg-primary/10' : 'opacity-60')}
                >
                  <div className={cn('text-sm font-medium', lit.has(part.key) && 'text-primary')}>
                    {part.label}
                    {part.key === 'database' && lit.has(part.key) && <span key={step} className="ml-2 inline-block size-1.5 animate-ping rounded-full bg-primary align-middle motion-reduce:hidden" />}
                  </div>
                  <div className="mt-0.5 text-xs leading-snug text-muted-foreground">{part.detail}</div>
                </div>
              ))}
            </div>

            <Card className="gap-3 py-4">
              <CardContent className="flex flex-col gap-3 px-4">
                <div className="flex flex-wrap items-center gap-2">
                  <Button size="sm" variant="outline" onClick={() => setPlaying(!playing)} disabled={!tourOk} aria-label={playing ? 'Pause' : 'Play'}>
                    {playing ? <Pause /> : <Play />}
                    {playing ? 'Pause' : 'Play'}
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => go(step - 1)} disabled={!tourOk} aria-label="Step back">
                    <SkipBack />
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => go(step + 1)} disabled={!tourOk} aria-label="Step forward">
                    <SkipForward />
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => go(0)} disabled={!tourOk} aria-label="Start again">
                    <RotateCcw />
                  </Button>
                  {tourOk && (
                    <p className="order-last w-full min-w-0 text-sm break-words sm:order-none sm:w-auto sm:flex-1">
                      <span className="mr-2 font-mono text-xs text-muted-foreground tabular-nums">
                        {step + 1}/{TOUR.length}
                      </span>
                      <span className="font-medium">{here.state}</span>
                      <span className="text-muted-foreground">: {here.says}</span>
                      {hop && <span className="ml-2 font-mono text-xs text-muted-foreground">on {edgeEvents(diagram.edges, hop)}</span>}
                    </p>
                  )}
                  <label className="ml-auto flex items-center gap-2 text-sm text-muted-foreground">
                    <input type="checkbox" checked={parks} onChange={(event) => setParks(event.target.checked)} className="accent-[var(--primary)]" />
                    Show parks and cancels
                  </label>
                </div>
                <div className="overflow-x-auto">
                  <svg viewBox={`0 0 ${CANVAS.width} ${CANVAS.height}`} className="w-full min-w-[960px]" role="img" aria-label="The job state machine">
                    <defs>
                      <marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                        <path d="M 0 0 L 10 5 L 0 10 z" className="fill-muted-foreground" />
                      </marker>
                      <marker id="arrow-loop" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                        <path d="M 0 0 L 10 5 L 0 10 z" className="fill-status-warn" />
                      </marker>
                      <marker id="arrow-live" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                        <path d="M 0 0 L 10 5 L 0 10 z" className="fill-primary" />
                      </marker>
                    </defs>

                    {BANDS.map((band) => (
                      <g key={band.label}>
                        <rect x={6} y={band.y + 4} width={CANVAS.width - 12} height={band.height} rx={14} className="fill-muted/30 stroke-border" strokeDasharray="4 6" />
                        <text x={22} y={band.y + 24} className="fill-muted-foreground text-[12px]">
                          {band.label}
                        </text>
                      </g>
                    ))}

                    {shown.map((edge) => {
                      const key = `${edge.from}>${edge.to}`;
                      const live = key === hop;
                      const touches = focus !== null && (edge.from === focus || edge.to === focus);
                      return (
                        <path
                          key={key}
                          ref={(element) => {
                            if (element) paths.current.set(key, element);
                            else paths.current.delete(key);
                          }}
                          d={pathOf(nodes.get(edge.from)!, nodes.get(edge.to)!, edge.loop)}
                          fill="none"
                          strokeWidth={live ? 2.5 : touches ? 1.8 : 1.2}
                          strokeDasharray={edge.loop && !live ? '5 4' : undefined}
                          markerEnd={`url(#${live ? 'arrow-live' : edge.loop ? 'arrow-loop' : 'arrow'})`}
                          className={cn('transition-[stroke,opacity] duration-300', live ? 'stroke-primary' : edge.loop ? 'stroke-status-warn' : 'stroke-muted-foreground', !live && !touches && (focus ? 'opacity-45' : 'opacity-70'))}
                        >
                          <title>{`${edge.from} → ${edge.to}: ${edge.events.join(', ')}${edge.counters.length ? ` (capped by ${edge.counters.join(', ')})` : ''}`}</title>
                        </path>
                      );
                    })}

                    {diagram.nodes.map((node) => (
                      <StateBox key={node.name} node={node} current={tourOk && node.name === here.state} selected={node.name === selected} onSelect={() => setSelected(node.name === selected ? null : node.name)} />
                    ))}

                    {tourOk && dot && (
                      <g pointerEvents="none">
                        <circle cx={dot.x} cy={dot.y} r={14} className="fill-primary/20 motion-safe:animate-pulse" />
                        <circle cx={dot.x} cy={dot.y} r={6} className="fill-primary" />
                      </g>
                    )}
                  </svg>
                </div>
                <Legend />
              </CardContent>
            </Card>

            {focused && data && <StateCard state={focused} graph={data} pinned={selected !== null} />}
          </>
        )}
      </div>
    </>
  );
}

/** The events of the arrow `from>to`, as the machine names them. */
function edgeEvents(edges: Edge[], key: string): string {
  return edges.find((edge) => `${edge.from}>${edge.to}` === key)?.events.join(' or ') ?? '';
}

function StateBox({ node, current, selected, onSelect }: { node: Placed; current: boolean; selected: boolean; onSelect: () => void }) {
  const left = node.x - BOX.width / 2;
  const top = node.y - BOX.height / 2;
  return (
    <g
      role="button"
      tabIndex={0}
      aria-label={node.name}
      onClick={onSelect}
      onKeyDown={(event) => (event.key === 'Enter' || event.key === ' ') && onSelect()}
      className="cursor-pointer outline-none [&:focus-visible>rect]:stroke-primary"
    >
      <rect
        x={left}
        y={top}
        width={BOX.width}
        height={BOX.height}
        rx={9}
        strokeWidth={current || selected ? 2 : 1}
        strokeDasharray={node.unplaced ? '4 3' : undefined}
        className={cn(
          'transition-[fill,stroke] duration-300',
          current ? 'fill-primary/15 stroke-primary' : 'fill-card stroke-border',
          selected && 'stroke-foreground',
          node.terminal && !current && (node.name === 'Merged' ? 'stroke-status-good' : 'stroke-muted-foreground'),
          node.name === 'NeedsHuman' && !current && 'stroke-status-bad',
        )}
      />
      {/* An agent session may run here. */}
      {node.session && <rect x={left} y={top + 8} width={3} height={BOX.height - 16} rx={1.5} className="fill-primary" />}
      <text x={node.x} y={node.y + 4} textAnchor="middle" className={cn('text-[12px] font-medium', current ? 'fill-primary' : 'fill-foreground')}>
        {node.name}
      </text>
    </g>
  );
}

function Legend() {
  return (
    <div className="flex flex-wrap gap-x-5 gap-y-1 text-xs text-muted-foreground">
      <span className="flex items-center gap-1.5">
        <span className="h-3 w-[3px] rounded bg-primary" /> an agent session may run here
      </span>
      <span className="flex items-center gap-1.5">
        <svg width="26" height="6">
          <line x1="0" y1="3" x2="26" y2="3" className="stroke-muted-foreground" strokeWidth="1.5" />
        </svg>
        moves on
      </span>
      <span className="flex items-center gap-1.5">
        <svg width="26" height="6">
          <line x1="0" y1="3" x2="26" y2="3" className="stroke-status-warn" strokeWidth="1.5" strokeDasharray="5 4" />
        </svg>
        loops back, bounded by a cap
      </span>
      <span>Every state can also park in NeedsHuman on a fault or rate limit, or be cancelled.</span>
    </div>
  );
}

/** What a state does and where it can go, read from the machine. */
function StateCard({ state, graph, pinned }: { state: Placed; graph: MachineGraph; pinned: boolean }) {
  const own = graph.transitions.filter((move) => move.from === state.name && !move.shared);
  const shared = [...new Set(graph.transitions.filter((move) => move.from === state.name && move.shared).map((move) => move.event))];
  return (
    <Card className="gap-3">
      <CardHeader>
        <CardTitle className="text-primary">{state.name}</CardTitle>
        <CardDescription>{MEANING[state.name] ?? 'A state the diagram has no words for yet.'}</CardDescription>
        {!pinned && <CardDescription className="text-xs">Follows the tour. Click a state to keep it here.</CardDescription>}
      </CardHeader>
      <CardContent className="flex flex-col gap-3 text-sm">
        <div className="flex flex-wrap gap-1.5 text-xs">
          {state.session && <span className="rounded-md border px-2 py-0.5">agent session</span>}
          {state.pullRequest && <span className="rounded-md border px-2 py-0.5">pull request may be open</span>}
          {state.terminal && <span className="rounded-md border px-2 py-0.5">ends the job</span>}
          {state.entry.map((work) => (
            <span key={work} className="rounded-md border px-2 py-0.5 font-mono">
              {work}
            </span>
          ))}
        </div>
        {own.length > 0 && (
          <div>
            <div className="mb-1 text-xs text-muted-foreground">Where it goes, first matching rule wins</div>
            <ul className="flex flex-col gap-1">
              {own.map((move, index) => (
                <li key={index} className="font-mono text-xs">
                  <span className="text-foreground">{move.event}</span>
                  {move.when.length > 0 && <span className="text-muted-foreground"> if {move.when.join(' and ')}</span>}
                  <span className="text-muted-foreground"> → </span>
                  <span className={cn(move.to === 'NeedsHuman' ? 'text-status-bad' : 'text-primary')}>{move.to === 'resume' ? 'where it parked' : move.to === 'back' ? 'where the question came from' : move.to}</span>
                  {move.counter && <span className="text-status-warn"> (spends {move.counter})</span>}
                </li>
              ))}
            </ul>
          </div>
        )}
        {shared.length > 0 && <p className="text-xs text-muted-foreground">Also, as in other states: {shared.join(', ')}.</p>}
      </CardContent>
    </Card>
  );
}
