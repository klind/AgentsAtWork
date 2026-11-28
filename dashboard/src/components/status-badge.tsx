import { LoaderCircle } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { isWorking, stateName, stateTone, type Tone } from '@/lib/states';
import { cn } from 'cn';

const DOT: Record<Tone, string> = {
  bad: 'bg-status-bad',
  good: 'bg-status-good',
  warn: 'bg-status-warn',
  idle: 'bg-status-idle',
};

/**
 * An outline badge with a dot in the tone's color, as in the shadcn dashboard block. While the
 * runtime is at work on the job, a turning ring takes the dot's place.
 */
export function ToneBadge({ tone, working = false, children, className }: { tone: Tone; working?: boolean; children: React.ReactNode; className?: string }) {
  return (
    <Badge variant="outline" className={cn('gap-1.5 rounded-md', className)}>
      {working ? <LoaderCircle aria-label="at work" className="size-3 animate-spin text-muted-foreground" /> : <span aria-hidden className={cn('size-1.5 rounded-full', DOT[tone])} />}
      {children}
    </Badge>
  );
}

export function StateBadge({ state, dryRunEnded = false }: { state: string; dryRunEnded?: boolean }) {
  return (
    <ToneBadge tone={stateTone(state)} working={isWorking(state, dryRunEnded)}>
      {stateName(state)}
    </ToneBadge>
  );
}

/** A plain outline badge for a fact: the repo, the flow, approval. */
export function FactBadge({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <Badge variant="outline" className={cn('rounded-md text-muted-foreground', className)}>
      {children}
    </Badge>
  );
}
