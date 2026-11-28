import { ChevronRight } from 'lucide-react';
import { ToneBadge } from '@/components/status-badge';
import { Button } from '@/components/ui/button';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { usePoll } from '@/hooks/use-poll';
import { jobPath, type JobDetail, type Transcript, type TranscriptStep } from '@/lib/api';
import { money, time } from '@/lib/format';
import { cn } from 'cn';

/** The job's sessions, and the transcript of the one opened. */
export function Sessions({ data, open, select }: { data: JobDetail; open: number | null; select: (number: number) => void }) {
  return (
    <div className="flex flex-col gap-4">
      <div className="overflow-hidden rounded-lg border">
        <Table>
          <TableHeader className="bg-muted">
            <TableRow>
              <TableHead className="w-10 pl-4">#</TableHead>
              <TableHead>Session</TableHead>
              <TableHead>Role</TableHead>
              <TableHead>Tool</TableHead>
              <TableHead>Started</TableHead>
              <TableHead className="text-right">Cost</TableHead>
              <TableHead className="text-right">Turns</TableHead>
              <TableHead className="pr-4" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {data.sessions.map((run, index) => (
              <TableRow key={index} data-state={open === index + 1 ? 'selected' : undefined}>
                <TableCell className="pl-4 text-muted-foreground">{index + 1}</TableCell>
                <TableCell>
                  <div className="flex items-center gap-2">
                    {run.label}
                    {run.isError === true && <ToneBadge tone="bad">failed: {run.errorKind ?? 'error'}</ToneBadge>}
                    {run.endedAt === null && <ToneBadge tone="idle">running</ToneBadge>}
                  </div>
                </TableCell>
                <TableCell className="text-muted-foreground">{run.role}</TableCell>
                <TableCell className="text-muted-foreground">{run.harness}</TableCell>
                <TableCell className="text-muted-foreground">{time(run.startedAt)}</TableCell>
                <TableCell className="text-right tabular-nums">{money(run.costUsd)}</TableCell>
                <TableCell className="text-right tabular-nums">{run.turns}</TableCell>
                <TableCell className="pr-4 text-right">
                  <Button variant="link" size="xs" className="h-auto p-0" onClick={() => select(index + 1)}>
                    Transcript
                  </Button>
                </TableCell>
              </TableRow>
            ))}
            {data.sessions.length === 0 && (
              <TableRow>
                <TableCell colSpan={8} className="py-8 text-center text-muted-foreground">
                  No session has run yet.
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </div>
      {open !== null && data.sessions[open - 1] && <TranscriptPanel data={data} number={open} />}
    </div>
  );
}

/** One session's transcript: one line per step, the whole input and output on a click, read again while it runs. */
function TranscriptPanel({ data, number }: { data: JobDetail; number: number }) {
  const run = data.sessions[number - 1]!;
  const { data: view, error } = usePoll<Transcript>(`${jobPath(data.job.id)}/sessions/${number}/transcript`, 3000, run.endedAt === null);
  return (
    <div className="flex flex-col gap-3 rounded-lg border p-4">
      <div className="font-medium">
        Session {number}: {run.label} <span className="text-muted-foreground">({run.harness})</span>
        {view && !view.ended && <span className="text-muted-foreground">, running</span>}
      </div>
      {error && <p className="text-sm text-status-bad">Cannot read the transcript: {error}</p>}
      {view && (
        <>
          <ContextChart context={view.context} harness={run.harness} />
          <div className="flex flex-col gap-1">
            {view.steps.map((step, index) => (
              <Step key={index} step={step} />
            ))}
            {view.steps.length === 0 && <p className="text-sm text-muted-foreground">Nothing in the transcript yet.</p>}
          </div>
        </>
      )}
    </div>
  );
}

function Step({ step }: { step: TranscriptStep }) {
  if (step.kind === 'message') return <p className="my-1 text-sm whitespace-pre-wrap">{step.title}</p>;
  if (step.kind === 'error') return <p className="my-1 text-sm whitespace-pre-wrap text-status-bad">{step.title}</p>;
  return (
    <details className="group rounded-md border text-sm">
      <summary className={cn('flex cursor-pointer list-none items-center gap-2 px-3 py-1.5 font-mono text-xs [&::-webkit-details-marker]:hidden', step.failed && 'text-status-bad')}>
        <ChevronRight className="size-3.5 shrink-0 text-muted-foreground transition-transform group-open:rotate-90" />
        <span className="min-w-0 flex-1 truncate">
          {step.title}
          {step.failed ? ' (failed)' : ''}
        </span>
      </summary>
      <pre className="max-h-[480px] overflow-auto border-t bg-muted p-3 font-mono text-xs leading-relaxed break-words whitespace-pre-wrap">{step.detail}</pre>
    </details>
  );
}

/**
 * One bar per model call, the height its context; the model's limit as a line when it is known.
 * A limit far above the peak (a million tokens against fifty thousand) would flatten every bar,
 * so the chart then reaches a little above the peak, and the limit is said in words instead.
 */
function ContextChart({ context, harness }: { context: Transcript['context']; harness: string }) {
  if (context === null) return <p className="text-sm text-muted-foreground">{harness} does not report the context each call read.</p>;
  if (context.calls.length === 0) return <p className="text-sm text-muted-foreground">No model call has finished yet.</p>;
  const peak = Math.max(...context.calls);
  const near = context.limit !== null && peak * 4 >= context.limit;
  const top = near ? Math.max(peak, context.limit!) : peak * 1.25;
  const width = 720;
  const height = 120;
  const gap = 1;
  const bar = Math.max(1, (width - gap * context.calls.length) / context.calls.length);
  const limit = !context.limit ? '; the tool does not say the limit of its model.' : near ? ` of ${context.limit.toLocaleString()} (the dashed line).` : ` of ${context.limit.toLocaleString()}, the limit far above this chart.`;
  return (
    <div className="flex flex-col gap-2">
      <p className="text-sm text-muted-foreground">
        Context per model call. Peak {peak.toLocaleString()} tokens{limit}
      </p>
      <svg viewBox={`0 0 ${width} ${height + 4}`} role="img" aria-label={`Context per model call, peak ${peak}`} className="block h-auto w-full max-w-3xl">
        {context.calls.map((count, index) => {
          const h = Math.max(1, (count / top) * height);
          return (
            <rect key={index} x={index * (bar + gap)} y={height + 2 - h} width={bar} height={h} className="fill-chart-2" rx={1}>
              <title>
                Call {index + 1}: {count.toLocaleString()} tokens
              </title>
            </rect>
          );
        })}
        {near && <line x1={0} x2={width} y1={2} y2={2} className="stroke-status-bad" strokeDasharray="4 3" />}
      </svg>
    </div>
  );
}
