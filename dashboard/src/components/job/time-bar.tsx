import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import type { Job, LedgerEntry } from '@/lib/api';
import { clock, span, took } from '@/lib/format';
import { TIME_KINDS, timeSplit, type TimeKind, type TimeSegment } from '@/lib/time-split';
import { cn } from 'cn';

/**
 * The status tokens are tuned for text, and in dark mode they are too bright as large blocks. The
 * bar fills its waits with darker fixed shades instead (Kristian, 2026-11-29).
 */
const LOOK: Record<TimeKind, { name: string; short: string; color: string; text: string }> = {
  working: { name: 'Working', short: 'Work', color: 'bg-primary', text: 'text-primary-foreground' },
  review: { name: 'In review', short: 'R', color: 'bg-chart-1', text: 'text-blue-950' },
  ci: { name: 'Waiting on CI', short: 'CI', color: 'bg-gray-500', text: 'text-white' },
  person: { name: 'Waiting on a person', short: 'Person', color: 'bg-amber-600', text: 'text-amber-950' },
  merge: { name: 'Merging', short: 'Merge', color: 'bg-green-700', text: 'text-white' },
};

/** The words inside a stretch: "R2" for a review round, "CI 4 min 53 s" for the rest. */
function label(segment: TimeSegment): string {
  if (segment.kind === 'review') return `R${segment.round}`;
  return `${LOOK[segment.kind].short} ${span(segment.end - segment.start)}`;
}

/**
 * Where the job's time went (asked for by Kristian, 2026-11-29): one bar from its arrival to its
 * end, or to now while it runs, in stretches of working, review, CI, a person, and merging. A
 * stretch too narrow for its words keeps them in its tooltip.
 */
export function TimeBar({ job, ledger }: { job: Pick<Job, 'createdAt' | 'endedAt' | 'state'>; ledger: readonly LedgerEntry[] }) {
  const split = timeSplit(job, ledger);
  const whole = split.end - split.start;
  if (whole <= 0 || split.segments.length === 0) return null;
  const kinds = TIME_KINDS.filter((kind) => split.totals[kind] > 0);
  const ending = job.endedAt === null ? 'now' : job.state === 'Merged' ? 'merged' : 'ended';

  return (
    <Card className="gap-4">
      <CardHeader className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2">
        <CardTitle>Where the {took(job.createdAt, job.endedAt)} went</CardTitle>
        <ul className="flex flex-wrap gap-x-4 gap-y-1 text-sm text-muted-foreground">
          {kinds.map((kind) => (
            <li key={kind} className="flex items-center gap-1.5">
              <span aria-hidden className={cn('size-2.5 rounded-sm', LOOK[kind].color)} />
              {LOOK[kind].name} <span className="text-foreground tabular-nums">{span(split.totals[kind])}</span>
            </li>
          ))}
        </ul>
      </CardHeader>
      <CardContent className="flex flex-col gap-2">
        <div className="flex h-8 w-full gap-0.5 overflow-hidden rounded-md">
          {split.segments.map((segment) => {
            const share = (segment.end - segment.start) / whole;
            if (share <= 0) return null;
            const words = label(segment);
            return (
              <div
                key={`${segment.kind}-${segment.start}`}
                title={`${LOOK[segment.kind].name}${segment.round === null ? '' : ` (round ${segment.round})`}: ${span(segment.end - segment.start)}, from ${clock(new Date(segment.start).toISOString())}`}
                style={{ flexGrow: share, flexBasis: 0 }}
                className={cn('flex min-w-1 items-center overflow-hidden px-2 text-xs font-medium whitespace-nowrap', LOOK[segment.kind].color, LOOK[segment.kind].text)}
              >
                {/* Words only where they are likely to fit; a narrow stretch is left plain, its tooltip says it. */}
                {share >= (segment.kind === 'review' ? 0.02 : 0.1) && <span className="truncate">{words}</span>}
              </div>
            );
          })}
        </div>
        <div className="flex justify-between text-sm text-muted-foreground tabular-nums">
          <span>{clock(new Date(split.start).toISOString())} received</span>
          <span>
            {ending === 'now' ? 'now' : `${clock(new Date(split.end).toISOString())} ${ending}`}
          </span>
        </div>
      </CardContent>
    </Card>
  );
}
