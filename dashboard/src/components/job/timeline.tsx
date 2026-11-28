import { ChevronRight } from 'lucide-react';
import { Explanation } from '@/components/job/explanation';
import { Button } from '@/components/ui/button';
import type { JobDetail, LedgerEntry } from '@/lib/api';
import { clock, time, webUrl } from '@/lib/format';
import { parkReason, timeline, workSaid, workSessions, type TriageDetail } from '@/lib/ledger';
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
  const groups = timeline(data.ledger);
  return (
    <ol className="relative flex flex-col">
      {groups.map(({ change, work }, index) => {
        const parked = change.to === 'NeedsHuman';
        const merged = change.to === 'Merged';
        const reason = parked ? parkReason(change) : null;
        const last = index === groups.length - 1;
        return (
          <li key={change.seq} className="relative flex gap-4 pb-5 last:pb-0">
            {!last && <span aria-hidden className="absolute top-4 bottom-0 left-[5px] w-px bg-border" />}
            <span aria-hidden className={cn('relative mt-1.5 size-[11px] shrink-0 rounded-full border-2 border-background', parked ? 'bg-status-bad' : merged ? 'bg-status-good' : 'bg-muted-foreground/60')} />
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-baseline gap-x-2">
                <span className={cn('font-medium', parked && 'text-status-bad')}>
                  {change.kind === 'JobReceived' ? 'Received' : `${stateName(change.from ?? '')} to ${stateName(change.to ?? '')}`}
                </span>
                {change.kind === 'Transition' && change.eventType && <span className="font-mono text-xs text-muted-foreground">{change.eventType}</span>}
                <span className="text-xs text-muted-foreground" title={time(change.at)}>
                  {clock(change.at)}
                </span>
              </div>
              {reason && <p className="mt-1 text-sm text-status-bad">{reason}</p>}
              {work.length > 0 && (
                <div className="mt-2 flex flex-col gap-1">
                  {work.map((entry) => (
                    <WorkRow key={entry.seq} entry={entry} data={data} openSession={openSession} openRound={openRound} />
                  ))}
                </div>
              )}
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
    <details open={said.bad || triage !== null} className="group rounded-md border bg-card text-sm open:shadow-xs">
      <summary className={cn('flex cursor-pointer list-none items-center gap-2 px-3 py-1.5 [&::-webkit-details-marker]:hidden', said.bad && 'text-status-bad')}>
        <ChevronRight className="size-3.5 shrink-0 text-muted-foreground transition-transform group-open:rotate-90" />
        <span className="w-24 shrink-0 text-xs whitespace-nowrap text-muted-foreground tabular-nums">{clock(entry.at)}</span>
        <span className="min-w-0 flex-1 truncate">{said.words}</span>
      </summary>
      <div className="flex flex-col gap-3 border-t px-3 py-3">
        {said.links.length > 0 && (
          <ul className="flex flex-col gap-1">
            {said.links.map((link, index) => (
              <li key={index}>
                {webUrl(link.url) ? (
                  <a className="text-primary hover:underline" href={webUrl(link.url)!} rel="noreferrer" target="_blank">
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
