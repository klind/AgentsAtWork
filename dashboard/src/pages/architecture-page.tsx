import { Gauge, Pause, Play, RotateCcw } from 'lucide-react';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { PageHeader } from '@/components/app-shell';
import { Notice } from '@/components/notice';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { usePoll } from '@/hooks/use-poll';
import {
  ALLOWED_CROSSINGS,
  BOX_HEIGHT,
  CANVAS,
  COMPONENTS,
  HEADINGS,
  JOURNEYS,
  MEANING,
  PARKS_NOTE,
  brokenHops,
  componentsOf,
  diagramOf,
  routeOf,
  type ComponentKey,
  type Diagram,
  type MachineGraph,
  type Placed,
} from '@/lib/architecture';
import { cn } from 'cn';

const reducedMotion = () => typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/**
 * The Architecture page (asked for by Kristian, 2026-11-29; redrawn the same day after the style of
 * an animation he had built in another project): the job's state machine, read from the runtime's
 * own transition table, drawn with straight runs that do not cross, and dots that play out a few
 * jobs at once, loops included. A state lights up while a dot rests on it, the arrow a dot travels
 * marches, and the parts of the system the lit states use light up above the drawing.
 */
export function ArchitecturePage() {
  const { data: polled, error } = usePoll<MachineGraph>('/machine', 60000);
  // Each read is a new object; the drawing and the dots start over only when the machine changed.
  const same = polled ? JSON.stringify(polled) : null;
  const data = useMemo(() => (same ? (JSON.parse(same) as MachineGraph) : null), [same]);
  const diagram = useMemo(() => (data ? diagramOf(data) : null), [data]);
  const broken = useMemo(() => (data ? brokenHops(data) : []), [data]);
  const plan = useMemo(() => (diagram ? planOf(diagram) : null), [diagram]);
  const svg = useRef<SVGSVGElement>(null);
  const engine = useRef<Engine | null>(null);
  const [reduced] = useState(reducedMotion);
  const [playing, setPlaying] = useState(!reduced);
  const [fast, setFast] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [hot, setHot] = useState<string[]>([]);
  const [active, setActive] = useState<number[]>([]);

  useEffect(() => {
    document.title = 'Architecture · AgentsAtWork';
  }, []);

  // The engine moves the dots by hand, outside React, and reports only when a state lights up or
  // goes dark, or a journey starts or ends.
  // A new engine, after the machine changed, keeps the buttons' play and speed.
  const settings = useRef({ playing, fast });
  useEffect(() => {
    settings.current = { playing, fast };
  }, [playing, fast]);
  useEffect(() => {
    if (!svg.current || !plan) return;
    const running = startEngine(svg.current, plan, settings.current.playing, (states, journeys) => {
      setHot(states);
      setActive(journeys);
    });
    running.setSpeed(settings.current.fast ? 2 : 1);
    engine.current = running;
    return () => {
      running.destroy();
      engine.current = null;
    };
  }, [plan]);

  const select = useCallback((name: string) => setSelected((now) => (now === name ? null : name)), []);
  const nodes = useMemo(() => new Map((diagram?.nodes ?? []).map((node) => [node.name, node])), [diagram]);
  const focused = selected ? (nodes.get(selected) ?? null) : null;
  const lit = useMemo(() => {
    const parts = new Set<ComponentKey>();
    for (const name of focused ? [focused.name] : hot) {
      const node = nodes.get(name);
      if (node) for (const part of componentsOf(node)) parts.add(part);
    }
    return parts;
  }, [focused, hot, nodes]);

  const togglePlay = () => {
    const next = !playing;
    setPlaying(next);
    engine.current?.setPlaying(next);
  };
  const toggleSpeed = () => {
    const next = !fast;
    setFast(next);
    engine.current?.setSpeed(next ? 2 : 1);
  };
  const restart = () => {
    engine.current?.restart();
    setPlaying(true);
  };

  return (
    <>
      <PageHeader>
        <span className="font-medium">Architecture</span>
      </PageHeader>
      <div className="flex flex-col gap-4 p-4 md:p-6">
        {error && <Notice tone="bad">Cannot read the state machine: {error}</Notice>}
        {!data && !error && <p className="text-sm text-muted-foreground">Loading.</p>}
        {diagram && plan && (
          <>
            <div>
              <h1 className="text-xl font-semibold">How a job flows</h1>
              <p className="mt-1 max-w-3xl text-sm text-muted-foreground">
                Every box is a state of the runtime’s state machine and every arrow a transition, read from the machine itself. Code decides what comes next; agents only work inside a state. The dots play out a few jobs at once. Amber dashed arrows go back: loops, each bounded by a cap. Click a state to see what it does.
              </p>
            </div>

            {diagram.unplaced.length > 0 && <Notice tone="warn">New states the drawing does not place yet, shown along the bottom: {diagram.unplaced.join(', ')}.</Notice>}
            {diagram.unrouted.length > 0 && <Notice tone="warn">Transitions the drawing has no route for yet, not drawn: {diagram.unrouted.join(', ')}.</Notice>}
            {broken.length > 0 && <Notice tone="warn">Some journeys stopped playing: the machine no longer has {broken.join(', ')}.</Notice>}

            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-6">
              {COMPONENTS.map((part) => (
                <div key={part.key} className={cn('rounded-lg border bg-card px-3 py-2 transition-[border-color,opacity] duration-300', lit.has(part.key) ? 'border-primary' : 'opacity-60')}>
                  <div className={cn('text-sm font-medium transition-colors duration-300', lit.has(part.key) && 'text-link')}>{part.label}</div>
                  <div className="mt-0.5 text-xs leading-snug text-muted-foreground">{part.detail}</div>
                </div>
              ))}
            </div>

            <Card className="gap-3 py-4">
              <CardContent className="flex flex-col gap-3 px-4">
                <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Playback">
                  <Button size="sm" variant="outline" onClick={togglePlay} aria-pressed={playing}>
                    {playing ? <Pause /> : <Play />}
                    {playing ? 'Pause' : 'Play'}
                  </Button>
                  <Button size="sm" variant={fast ? 'secondary' : 'ghost'} onClick={toggleSpeed} aria-pressed={fast}>
                    <Gauge />2× speed
                  </Button>
                  <Button size="sm" variant="ghost" onClick={restart}>
                    <RotateCcw />
                    Restart
                  </Button>
                  {reduced && <span className="text-xs text-muted-foreground">Paused because your system prefers reduced motion. Press Play to watch.</span>}
                </div>
                <div className="overflow-x-auto">
                  <Drawing ref={svg} diagram={diagram} selected={selected} onSelect={select} />
                </div>
                <Key active={active} playable={plan.journeys.map((journey) => journey.index)} />
              </CardContent>
            </Card>

            {focused && data ? (
              <StateCard state={focused} graph={data} />
            ) : (
              <p className="text-sm text-muted-foreground">Click a state for what it does and every way out of it, parks and cancels included.</p>
            )}
          </>
        )}
      </div>
    </>
  );
}

// ---- The drawing --------------------------------------------------------------------------------

/** The route drawn over the one crossing the machine forces, with a gap under it. */
const OVER = new Set(ALLOWED_CROSSINGS.map(([over]) => over));

interface DrawnRoute {
  key: string;
  loop: boolean;
  title: string;
}

/** The routes to draw, one per route key, with what travels them. */
function drawnRoutes(diagram: Diagram): DrawnRoute[] {
  const byRoute = new Map<string, DrawnRoute>();
  for (const edge of diagram.edges) {
    if (!edge.route) continue;
    const line = `${edge.from} → ${edge.to}: ${edge.events.join(', ')}${edge.counters.length ? ` (spends ${edge.counters.join(', ')})` : ''}`;
    const drawn = byRoute.get(edge.route);
    if (drawn) {
      drawn.loop ||= edge.loop;
      drawn.title += `\n${line}`;
    } else byRoute.set(edge.route, { key: edge.route, loop: edge.loop, title: line });
  }
  return [...byRoute.values()].sort((a, b) => Number(OVER.has(a.key)) - Number(OVER.has(b.key)));
}

/**
 * The static drawing. The engine finds its parts by their data attributes and changes their
 * classes directly, so this renders only when the machine or the selection changes.
 */
const Drawing = memo(function Drawing({ ref, diagram, selected, onSelect }: { ref: React.Ref<SVGSVGElement>; diagram: Diagram; selected: string | null; onSelect: (name: string) => void }) {
  const routes = useMemo(() => drawnRoutes(diagram), [diagram]);
  const chosen = selected ? diagram.nodes.find((node) => node.name === selected) : undefined;
  return (
    <svg ref={ref} viewBox={`0 0 ${CANVAS.width} ${CANVAS.height}`} className="arch w-full min-w-[900px]" role="img" aria-label="The job state machine, with jobs moving through it">
      <defs>
        <Marker id="arch-tip" kind="" />
        <Marker id="arch-tip-loop" kind="loop" />
        <Marker id="arch-tip-live" kind="live" />
      </defs>

      <g>
        {HEADINGS.map((heading) => (
          <text key={heading.text} x={heading.x} y={heading.y} className={cn('arch-heading', heading.band)}>
            {heading.text}
          </text>
        ))}
      </g>

      <g>
        {routes.map((drawn) => {
          const route = routeOf(drawn.key)!;
          const marker = `url(#${drawn.loop ? 'arch-tip-loop' : 'arch-tip'})`;
          return (
            <g key={drawn.key}>
              {OVER.has(drawn.key) && <path d={route.d} className="arch-gap" aria-hidden="true" />}
              <path data-route={drawn.key} data-marker={marker} d={route.d} className={cn('arch-edge', drawn.loop && 'loop')} markerEnd={marker} markerStart={route.both ? marker : undefined}>
                <title>{drawn.title}</title>
              </path>
            </g>
          );
        })}
      </g>

      <g>
        {routes.map((drawn) => {
          const label = routeOf(drawn.key)!.label;
          return (
            label && (
              <text key={drawn.key} data-label={drawn.key} x={label.x} y={label.y} textAnchor={label.anchor ?? 'middle'} className="arch-label">
                {label.text}
              </text>
            )
          );
        })}
      </g>

      <g>
        {diagram.nodes.map((node) => (
          <StateBox key={node.name} node={node} onSelect={onSelect} />
        ))}
        <text x={PARKS_NOTE.x} y={PARKS_NOTE.y} textAnchor="middle" className="arch-label">
          {PARKS_NOTE.text}
        </text>
        {chosen && <rect x={chosen.x - chosen.w / 2 - 4} y={chosen.y - BOX_HEIGHT / 2 - 4} width={chosen.w + 8} height={BOX_HEIGHT + 8} rx={13} className="arch-chosen" />}
      </g>

      <g data-particles="" />
    </svg>
  );
});

function Marker({ id, kind }: { id: string; kind: string }) {
  return (
    <marker id={id} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M 0 0 L 10 5 L 0 10 z" className={cn('arch-tip', kind)} />
    </marker>
  );
}

function StateBox({ node, onSelect }: { node: Placed; onSelect: (name: string) => void }) {
  const left = node.x - node.w / 2;
  const top = node.y - BOX_HEIGHT / 2;
  return (
    <g
      data-state={node.name}
      role="button"
      tabIndex={0}
      aria-label={`${node.name}: ${node.sub}`}
      onClick={() => onSelect(node.name)}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onSelect(node.name);
        }
      }}
      className={cn('arch-box', node.band, node.name === 'NeedsHuman' && 'parked', node.unplaced && 'unplaced')}
    >
      <rect x={left} y={top} width={node.w} height={BOX_HEIGHT} rx={10} className="frame" />
      {/* An agent session may run here. */}
      {node.session && <rect x={left + 6} y={top + 12} width={3} height={BOX_HEIGHT - 24} rx={1.5} className="session" />}
      <text x={node.x} y={node.y - 7} textAnchor="middle" dominantBaseline="middle" className="title">
        {node.name}
      </text>
      <text x={node.x} y={node.y + 12} textAnchor="middle" dominantBaseline="middle" className="sub">
        {node.sub}
      </text>
    </g>
  );
}

const BANDS = [
  { band: 'build', text: 'build and check, before anything is pushed' },
  { band: 'pr', text: 'the pull request is open' },
  { band: 'merge', text: 'approve and merge' },
  { band: 'park', text: 'parked or ended, from any state' },
] as const;

function Key({ active, playable }: { active: number[]; playable: number[] }) {
  return (
    <div className="flex flex-col gap-2 text-xs text-muted-foreground">
      <div className="flex flex-wrap gap-x-5 gap-y-1">
        {BANDS.map((entry) => (
          <span key={entry.band} className="flex items-center gap-1.5">
            <span className={cn('arch-swatch size-3 rounded-sm border-2', entry.band)} />
            {entry.text}
          </span>
        ))}
        <span className="flex items-center gap-1.5">
          <span className="h-3 w-[3px] rounded bg-primary" /> an agent session may run here
        </span>
        <span className="flex items-center gap-1.5">
          <svg width="26" height="6" aria-hidden="true">
            <line x1="0" y1="3" x2="26" y2="3" className="stroke-status-warn" strokeWidth="1.5" strokeDasharray="5 4" />
          </svg>
          goes back, bounded by a cap
        </span>
      </div>
      <div className="flex flex-wrap gap-x-5 gap-y-1">
        <span>The jobs playing:</span>
        {JOURNEYS.map((journey, index) =>
          playable.includes(index) ? (
            <span key={journey.name} className={cn('flex items-center gap-1.5 transition-opacity duration-300', !active.includes(index) && 'opacity-50')}>
              <span className={cn('arch-journey size-2.5 rounded-full', `j${index}`)} />
              {journey.name}
            </span>
          ) : null,
        )}
      </div>
    </div>
  );
}

// ---- The engine ---------------------------------------------------------------------------------

interface Hop {
  route: string;
  reverse: boolean;
  to: string;
}

interface Plan {
  journeys: { index: number; first: string; hops: Hop[] }[];
  sessions: Set<string>;
}

/** Each journey as arrows to travel, leaving out a journey the drawing cannot play in full. */
function planOf(diagram: Diagram): Plan {
  const edges = new Map(diagram.edges.map((edge) => [`${edge.from}>${edge.to}`, edge]));
  const journeys: Plan['journeys'] = [];
  JOURNEYS.forEach((journey, index) => {
    const hops: Hop[] = [];
    for (let i = 1; i < journey.states.length; i++) {
      const edge = edges.get(`${journey.states[i - 1]}>${journey.states[i]}`);
      if (!edge?.route) return;
      hops.push({ route: edge.route, reverse: edge.reverse, to: edge.to });
    }
    journeys.push({ index, first: journey.states[0]!, hops });
  });
  return { journeys, sessions: new Set(diagram.nodes.filter((node) => node.session).map((node) => node.name)) };
}

/** Pixels a second at 1×, and the longest one arrow may take, in seconds. */
const SPEED_PX = 380;
const LONGEST_HOP_S = 2.6;
/** How long a dot rests on a state, in milliseconds at 1×. */
const REST_SESSION = 1300;
const REST = 550;
const REST_END = 1600;

interface Run {
  journey: number;
  hops: Hop[];
  i: number;
  t: number;
  wait: number;
  at: string;
  moving: boolean;
  el: SVGGElement;
}

interface Engine {
  setPlaying(on: boolean): void;
  setSpeed(speed: number): void;
  restart(): void;
  destroy(): void;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

function startEngine(svg: SVGSVGElement, plan: Plan, startPlaying: boolean, report: (hot: string[], active: number[]) => void): Engine {
  const particles = svg.querySelector<SVGGElement>('[data-particles]')!;
  const paths = new Map<string, { path: SVGPathElement; label: SVGTextElement | null; len: number; live: number; both: boolean }>();
  for (const path of svg.querySelectorAll<SVGPathElement>('path[data-route]')) {
    const key = path.dataset.route!;
    paths.set(key, { path, label: svg.querySelector<SVGTextElement>(`text[data-label="${CSS.escape(key)}"]`), len: path.getTotalLength(), live: 0, both: path.hasAttribute('marker-start') });
  }
  const boxes = new Map<string, SVGGElement>();
  for (const box of svg.querySelectorAll<SVGGElement>('g[data-state]')) boxes.set(box.dataset.state!, box);

  let playing = startPlaying;
  let speed = 1;
  let clock = 0;
  let last = performance.now();
  let frame = 0;
  let runs: Run[] = [];
  const hotCount = new Map<string, number>();
  const lanes = plan.journeys.map((journey, order) => ({ journey, next: 300 + order * 6500 }));

  const send = () =>
    report(
      [...hotCount.entries()].filter(([, count]) => count > 0).map(([name]) => name),
      runs.map((run) => run.journey),
    );
  const setLive = (key: string, on: boolean) => {
    const drawn = paths.get(key);
    if (!drawn) return;
    drawn.live += on ? 1 : -1;
    const live = drawn.live > 0;
    drawn.path.classList.toggle('live', live);
    drawn.label?.classList.toggle('live', live);
    const marker = live ? 'url(#arch-tip-live)' : drawn.path.dataset.marker!;
    drawn.path.setAttribute('marker-end', marker);
    if (drawn.both) drawn.path.setAttribute('marker-start', marker);
  };
  const setHot = (name: string, on: boolean) => {
    const count = (hotCount.get(name) ?? 0) + (on ? 1 : -1);
    hotCount.set(name, count);
    boxes.get(name)?.classList.toggle('hot', count > 0);
  };
  const rest = (name: string) => (plan.sessions.has(name) ? REST_SESSION : REST);
  const place = (run: Run, key: string, along: number) => {
    const point = paths.get(key)!.path.getPointAtLength(along);
    run.el.setAttribute('transform', `translate(${point.x} ${point.y})`);
  };

  const spawn = (lane: (typeof lanes)[number]) => {
    const el = document.createElementNS(SVG_NS, 'g');
    el.setAttribute('class', `arch-particle j${lane.journey.index}`);
    for (const [r, cls] of [
      [11, 'halo'],
      [6, 'core'],
    ] as const) {
      const circle = document.createElementNS(SVG_NS, 'circle');
      circle.setAttribute('r', String(r));
      circle.setAttribute('class', cls);
      el.appendChild(circle);
    }
    particles.appendChild(el);
    const run: Run = { journey: lane.journey.index, hops: lane.journey.hops, i: 0, t: 0, wait: rest(lane.journey.first), at: lane.journey.first, moving: false, el };
    place(run, run.hops[0]!.route, run.hops[0]!.reverse ? paths.get(run.hops[0]!.route)!.len : 0);
    setHot(run.at, true);
    runs.push(run);
    send();
  };

  const finish = (run: Run) => {
    setHot(run.at, false);
    run.el.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 300, fill: 'forwards' }).onfinish = () => run.el.remove();
    runs = runs.filter((other) => other !== run);
    const lane = lanes.find((candidate) => candidate.journey.index === run.journey)!;
    lane.next = clock + 5000 + Math.random() * 4000;
    send();
  };

  const tick = (now: number) => {
    const dt = Math.min(0.05, (now - last) / 1000) * speed;
    last = now;
    if (playing) {
      clock += dt * 1000;
      for (const lane of lanes) {
        if (lane.next >= 0 && clock >= lane.next && !runs.some((run) => run.journey === lane.journey.index)) {
          lane.next = -1;
          spawn(lane);
        }
      }
      for (const run of [...runs]) {
        if (!run.moving) {
          run.wait -= dt * 1000;
          if (run.wait > 0) continue;
          if (run.i >= run.hops.length) {
            finish(run);
            continue;
          }
          setHot(run.at, false);
          setLive(run.hops[run.i]!.route, true);
          run.moving = true;
          run.t = 0;
          send();
        }
        const hop = run.hops[run.i]!;
        const len = paths.get(hop.route)!.len;
        run.t += dt * Math.max(SPEED_PX, len / LONGEST_HOP_S);
        const along = Math.min(run.t, len);
        place(run, hop.route, hop.reverse ? len - along : along);
        if (run.t >= len) {
          setLive(hop.route, false);
          run.moving = false;
          run.at = hop.to;
          run.i += 1;
          run.wait = run.i >= run.hops.length ? REST_END : rest(run.at);
          setHot(run.at, true);
          send();
        }
      }
    }
    frame = requestAnimationFrame(tick);
  };

  const reset = () => {
    for (const run of runs) run.el.remove();
    runs = [];
    for (const drawn of paths.values()) setLiveOff(drawn);
    for (const name of boxes.keys()) {
      hotCount.set(name, 0);
      boxes.get(name)!.classList.remove('hot');
    }
    clock = 0;
    lanes.forEach((lane, order) => (lane.next = 300 + order * 6500));
    send();
  };
  const setLiveOff = (drawn: { path: SVGPathElement; label: SVGTextElement | null; live: number; both: boolean }) => {
    drawn.live = 0;
    drawn.path.classList.remove('live');
    drawn.label?.classList.remove('live');
    drawn.path.setAttribute('marker-end', drawn.path.dataset.marker!);
    if (drawn.both) drawn.path.setAttribute('marker-start', drawn.path.dataset.marker!);
  };

  frame = requestAnimationFrame(tick);
  return {
    setPlaying(on) {
      playing = on;
    },
    setSpeed(next) {
      speed = next;
    },
    restart() {
      reset();
      playing = true;
    },
    destroy() {
      cancelAnimationFrame(frame);
      reset();
    },
  };
}

// ---- The panel ----------------------------------------------------------------------------------

/** What a state does and every way out of it, read from the machine. */
function StateCard({ state, graph }: { state: Placed; graph: MachineGraph }) {
  const own = graph.transitions.filter((move) => move.from === state.name && !move.shared);
  const shared = [...new Set(graph.transitions.filter((move) => move.from === state.name && move.shared).map((move) => move.event))];
  return (
    <Card className="gap-3">
      <CardHeader>
        <CardTitle className="text-link">{state.name}</CardTitle>
        <CardDescription>{MEANING[state.name] ?? 'A state the drawing has no words for yet.'}</CardDescription>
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
                <li key={index} className="font-mono text-xs break-words">
                  <span className="text-foreground">{move.event}</span>
                  {move.when.length > 0 && <span className="text-muted-foreground"> if {move.when.join(' and ')}</span>}
                  <span className="text-muted-foreground"> → </span>
                  <span className={cn(move.to === 'NeedsHuman' ? 'text-status-bad' : 'text-link')}>{move.to === 'resume' ? 'where it parked' : move.to === 'back' ? 'where the question came from' : move.to}</span>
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
