import type { Job, LedgerEntry } from '@/lib/api';
import { progressOf, stagesOf } from '@/lib/stages';
import { cn } from 'cn';

/**
 * The stages a job goes through as dots on a line (asked for by Kristian, 2026-11-28). The line and
 * the dots turn blue up to the furthest stage the job has reached, and stay blue when it loops back
 * to an earlier one. The dot it is at now is ringed and pulses while the job works there,
 * red when it waits there for a person, gray when it was cancelled there.
 */
export function StageBar({ job, ledger }: { job: Pick<Job, 'state' | 'approvalRequired'>; ledger: readonly LedgerEntry[] }) {
  const stages = stagesOf(job);
  const { at, how, furthest } = progressOf(job, ledger);
  return (
    <ol aria-label="Stages" className="flex w-full">
      {stages.map((stage, index) => {
        const reached = index <= furthest;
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
              <span aria-hidden className="relative flex size-2.5 shrink-0">
                {/* The dot the job works at pulses, like the spinner on its row. */}
                {current && how === 'working' && <span className="absolute -inset-1.5 animate-breathe rounded-full bg-primary motion-reduce:hidden" />}
                <span className={cn('relative size-2.5 rounded-full', dot)} />
              </span>
              <span aria-hidden className={cn('h-0.5 flex-1', index === stages.length - 1 ? 'invisible' : index < furthest ? 'bg-primary' : 'bg-border')} />
            </div>
            <span className={cn('px-0.5 text-center text-[11px] leading-tight', current ? 'font-medium text-foreground' : 'hidden text-muted-foreground sm:block')}>{stage.label}</span>
          </li>
        );
      })}
    </ol>
  );
}
