import { Badge } from '@/components/ui/badge';
import { stateName, stateTone, type Tone } from '@/lib/states';
import { cn } from 'cn';

const DOT: Record<Tone, string> = {
  bad: 'bg-status-bad',
  good: 'bg-status-good',
  warn: 'bg-status-warn',
  idle: 'bg-status-idle',
};

/** An outline badge with a dot in the tone's color, as in the shadcn dashboard block. */
export function ToneBadge({ tone, children, className }: { tone: Tone; children: React.ReactNode; className?: string }) {
  return (
    <Badge variant="outline" className={cn('gap-1.5 rounded-md', className)}>
      <span aria-hidden className={cn('size-1.5 rounded-full', DOT[tone])} />
      {children}
    </Badge>
  );
}

export function StateBadge({ state }: { state: string }) {
  return <ToneBadge tone={stateTone(state)}>{stateName(state)}</ToneBadge>;
}

/** A plain outline badge for a fact: the repo, the flow, approval. */
export function FactBadge({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <Badge variant="outline" className={cn('rounded-md text-muted-foreground', className)}>
      {children}
    </Badge>
  );
}
