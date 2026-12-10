import { ChevronRight } from 'lucide-react';
import { useState } from 'react';
import { Explanation } from '@/components/job/explanation';
import { Button } from '@/components/ui/button';
import type { JobDetail, LedgerEntry } from '@/lib/api';
import { clock, time, webUrl } from '@/lib/format';
import { handOverReason, parkReason, timeline, workSaid, workSessions, type TriageDetail } from '@/lib/ledger';
import { stateName } from '@/lib/states';
import { cn } from 'cn';

interface TimelineProps {
  data: JobDetail;
  openSession: (number: number) => void;
  openRound: (round: number) => void;
}

/**
 * The timeline: the state changes as the main line, the work each one did folded under it. A
 * session row opens its transcript, a review row its round; parks and failures are shown open.
 */
export function Timeline({ data, openSession, openRound }: TimelineProps) {
  const [order, setOrder] = useLedgerOrder();
  const oldestFirst = timeline(data.ledger);
  // Newest first turns both the state changes and the work under each around.
  const groups = order === 'oldest' ? oldestFirst : [...oldestFirst].reverse().map((group) => ({ ...group, work: [...group.work].reverse() }));
  return (
    <div className="flex flex-col gap-3">
      <div className="flex justify-end">
        <div role="group" aria-label="Order of the ledger" className="inline-flex rounded-md border p-0.5 text-xs">
          {(['oldest', 'newest'] as const).map((one) => (
            <button
              key={one}
              type="button"
              aria-pressed={order === one}
              onClick={() => setOrder(one)}
              className={cn('rounded px-2 py-0.5 text-muted-foreground hover:text-foreground', order === one && 'bg-muted text-foreground')}
            >
              {one === 'oldest' ? 'Oldest first' : 'Newest first'}
            </button>
          ))}
        </div>
      </div>
      <TimelineList groups={groups} data={data} openSession={openSession} openRound={openRound} />
    </div>
  );
}

type Order = 'oldest' | 'newest';
const ORDER_KEY = 'agentsatwork-ledger-order';

/** The order the person chose, remembered in this browser; oldest first until they choose. */
function useLedgerOrder(): [Order, (order: Order) => void] {
  const [order, setOrder] = useState<Order>(() => {
    try {
      return localStorage.getItem(ORDER_KEY) === 'newest' ? 'newest' : 'oldest';
    } catch {
      return 'oldest';
    }
  });
  const choose = (next: Order) => {
    setOrder(next);
    try {
      localStorage.setItem(ORDER_KEY, next);
    } catch {
      // A browser that keeps nothing still shows the order chosen until the page is left.
    }
  };
  return [order, choose];
}

function TimelineList({ groups, data, openSession, openRound }: { groups: ReturnType<typeof timeline> } & TimelineProps) {
  return (
    <ol className="relative flex flex-col">
      {groups.map(({ change, work }, index) => {
        const parked = change.to === 'NeedsHuman';
        const merged = change.to === 'Merged';
        const reason = parkReason(change);
        const handedOver = handOverReason(change);
        const last = index === groups.length - 1;
        return (
          <li key={change.seq} className="relative flex gap-3 pb-2 text-sm last:pb-0">
            {!last && <span aria-hidden className="absolute top-3 bottom-0 left-[4px] w-px bg-border" />}
            <span aria-hidden className={cn('relative mt-[5px] size-[9px] shrink-0 rounded-full', parked ? 'bg-status-bad' : merged ? 'bg-status-good' : 'bg-muted-foreground/60')} />
            <div className="min-w-0 flex-1">
              <div className="flex min-w-0 items-baseline gap-2">
                <span className="w-20 shrink-0 text-xs whitespace-nowrap text-muted-foreground tabular-nums" title={time(change.at)}>
                  {clock(change.at)}
                </span>
                <span className={cn('truncate font-medium', parked && 'text-status-bad')}>
                  {change.kind === 'JobReceived' ? 'Received' : `${stateName(change.from ?? '')} to ${stateName(change.to ?? '')}`}
                </span>
                {change.kind === 'Transition' && change.eventType && <span className="hidden truncate font-mono text-xs text-muted-foreground sm:inline">{change.eventType}</span>}
              </div>
              {reason && <p className="ml-22 text-status-bad">{reason}</p>}
              {handedOver && <p className="ml-22 text-status-warn">{handedOver}</p>}
              {work.map((entry) => (
                <WorkRow key={entry.seq} entry={entry} data={data} openSession={openSession} openRound={openRound} />
              ))}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

function WorkRow({ entry, data, openSession, openRound }: { entry: LedgerEntry } & TimelineProps) {
  const said = workSaid(entry);
  const detail = entry.detail;
  const triage = detail.kind === 'triage' && (detail.triage || detail.failure) ? (detail as TriageDetail) : null;
  const sessions = workSessions(entry)
    .map((run) => ({ run, number: data.sessions.findIndex((one) => one.transcriptPath === run.transcriptPath) + 1 }))
    .filter((one) => one.number > 0);
  return (
    <details open={said.bad || triage !== null} className="group">
      <summary className={cn('-mx-1.5 flex cursor-pointer list-none items-center gap-2 rounded px-1.5 text-muted-foreground hover:bg-muted/60 hover:text-foreground [&::-webkit-details-marker]:hidden', said.bad && 'text-status-bad hover:text-status-bad')}>
        <span className="w-20 shrink-0 text-xs whitespace-nowrap tabular-nums">{clock(entry.at)}</span>
        <ChevronRight className="size-3.5 shrink-0 transition-transform group-open:rotate-90" />
        <span className="min-w-0 flex-1 truncate">{said.words}</span>
      </summary>
      <div className="my-1.5 ml-22 flex flex-col gap-3 rounded-md border bg-card px-3 py-3">
        {said.links.length > 0 && (
          <ul className="flex flex-col gap-1">
            {said.links.map((link, index) => (
              <li key={index}>
                {webUrl(link.url) ? (
                  <a className="text-link hover:underline" href={webUrl(link.url)!} rel="noreferrer" target="_blank">
                    {link.label}
                  </a>
                ) : (
                  link.label
                )}
              </li>
            ))}
          </ul>
        )}
        {(sessions.length > 0 || (detail.kind === 'review' && typeof detail.round === 'number')) && (
          <div className="flex flex-wrap gap-2">
            {sessions.map(({ run, number }) => (
              <Button key={number} variant="outline" size="xs" onClick={() => openSession(number)}>
                Transcript of {run.label}
              </Button>
            ))}
            {detail.kind === 'review' && typeof detail.round === 'number' && (
              <Button variant="outline" size="xs" onClick={() => openRound(detail.round as number)}>
                Open round {detail.round}
              </Button>
            )}
          </div>
        )}
        {triage && (
          <div className="rounded-md border-l-2 border-primary pl-3">
            <Explanation detail={triage} />
          </div>
        )}
        <details className="group/raw">
          <summary className="w-fit cursor-pointer text-xs text-muted-foreground hover:text-foreground">The ledger entry as kept</summary>
          <pre className="mt-2 max-h-96 overflow-auto rounded-md bg-muted p-3 font-mono text-xs leading-relaxed break-words whitespace-pre-wrap">{JSON.stringify(detail, null, 2)}</pre>
        </details>
      </div>
    </details>
  );
}
