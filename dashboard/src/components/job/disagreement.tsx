import { Prose } from '@/components/prose';
import type { Finding } from '@/lib/api';

/**
 * The findings the engineer declined twice while the reviewer kept them open, one block each: the
 * finding, the engineer's reason, and the reviewer's reply (asked for by Kristian, 2026-11-29). The
 * same words as the park's reason, which runs them together into one paragraph.
 */
export function Disagreement({ findings }: { findings: readonly Finding[] }) {
  return (
    <ol className="flex flex-col gap-4 text-sm">
      {findings.map((finding, index) => (
        <li key={finding.id} className="flex gap-3">
          <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-accent text-xs font-semibold text-accent-foreground">{index + 1}</span>
          <div className="flex min-w-0 flex-1 flex-col gap-1.5 pt-0.5">
            <div className="font-medium">
              <Prose text={finding.title} /> <span className="font-mono text-xs font-normal text-muted-foreground">{finding.id}</span>
            </div>
            {finding.answerReason && (
              <p className="leading-relaxed whitespace-pre-wrap text-muted-foreground">
                <span className="font-medium text-foreground">Engineer: </span>
                <Prose text={finding.answerReason} />
              </p>
            )}
            {finding.reply && (
              <p className="leading-relaxed whitespace-pre-wrap text-muted-foreground">
                <span className="font-medium text-foreground">Reviewer: </span>
                <Prose text={finding.reply} />
              </p>
            )}
          </div>
        </li>
      ))}
    </ol>
  );
}
