import { X } from 'lucide-react';
import type { Tone } from '@/lib/states';
import { cn } from 'cn';

const TONE: Record<Exclude<Tone, 'good'>, string> = {
  bad: 'border-status-bad/40 bg-status-bad/10 text-status-bad',
  warn: 'border-status-warn/40 bg-status-warn/10 text-status-warn',
  idle: 'border-border bg-muted text-muted-foreground',
};

/** A line across the page: the runtime cannot be reached, it runs dry, an action was refused. */
export function Notice({ tone, children, onClose }: { tone: Exclude<Tone, 'good'>; children: React.ReactNode; onClose?: () => void }) {
  return (
    <div role={tone === 'bad' ? 'alert' : 'status'} className={cn('flex items-start gap-3 rounded-lg border px-4 py-2.5 text-sm', TONE[tone])}>
      <div className="min-w-0 flex-1">{children}</div>
      {onClose && (
        <button type="button" aria-label="Dismiss" className="opacity-70 hover:opacity-100" onClick={onClose}>
          <X className="size-4" />
        </button>
      )}
    </div>
  );
}
