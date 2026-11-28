import type { Job, LedgerEntry } from '@/lib/api';
import { progressOf, stagesOf } from '@/lib/stages';
import { cn } from 'cn';

/**
 * The stages a job goes through as dots on a line (asked for by Kristian, 2026-11-28). The line and
 * the dots turn blue up to the stage the job is at. That dot is ringed while the job works there,
 * red when it waits there for a person, gray when it was cancelled there.
 */
export function StageBar({ job, ledger }: { job: Pick<Job, 'state' | 'approvalRequired'>; ledger: readonly LedgerEntry[] }) {
  const stages = stagesOf(job);
  const { at, how } = progressOf(job, ledger);
  return (
    <ol aria-label="Stages" className="flex w-full">
      {stages.map((stage, index) => {
        const reached = index <= at;
        const current = index === at;
        const dot = !current
          ? reached
            ? 'bg-primary'
            : 'bg-border'
          : how === 'parked'
            ? 'bg-status-bad ring-4 ring-status-bad/25'
            : how === 'cancelled'
              ? 'bg-muted-foreground'
              : how === 'done'
                ? 'bg-primary'
                : 'bg-primary ring-4 ring-primary/25';
        return (
          <li key={stage.label} aria-current={current ? 'step' : undefined} className="flex min-w-0 flex-1 flex-col items-center gap-2">
            <div className="flex w-full items-center">
              <span aria-hidden className={cn('h-0.5 flex-1', index === 0 ? 'invisible' : reached ? 'bg-primary' : 'bg-border')} />
              <span aria-hidden className={cn('size-2.5 shrink-0 rounded-full', dot)} />
              <span aria-hidden className={cn('h-0.5 flex-1', index === stages.length - 1 ? 'invisible' : index < at ? 'bg-primary' : 'bg-border')} />
            </div>
            <span className={cn('px-0.5 text-center text-[11px] leading-tight', current ? 'font-medium text-foreground' : 'hidden text-muted-foreground sm:block')}>{stage.label}</span>
          </li>
        );
      })}
    </ol>
  );
}
