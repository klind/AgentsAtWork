import { Prose } from '@/components/prose';
import { webUrl } from '@/lib/format';
import type { TriageDetail } from '@/lib/ledger';

/** A park's explanation, laid out as in the notification and on the issue (decided 2026-11-21). */
export function Explanation({ detail }: { detail: TriageDetail }) {
  if (!detail.triage) {
    return <p className="text-sm text-status-bad">No explanation could be written: {detail.failure ?? detail.skipped ?? 'no reason was kept'}.</p>;
  }
  const { triage } = detail;
  return (
    <div className="flex flex-col gap-3 text-sm">
      <div>
        <div className="font-semibold">
          <Prose text={triage.headline} />
        </div>
        <p className="mt-1 whitespace-pre-wrap leading-relaxed text-muted-foreground">
          <Prose text={triage.summary} />
        </p>
      </div>
      {(triage.steps ?? []).length > 0 && (
        <ol className="flex flex-col gap-3">
          {(triage.steps ?? []).map((step, index) => (
            <li key={index} className="flex gap-3">
              <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-accent text-xs font-semibold text-accent-foreground">{index + 1}</span>
              <div className="min-w-0 flex-1 pt-0.5">
                <span className="text-muted-foreground">{step.kind === 'option' ? (step.recommended ? 'Recommended: ' : 'Or: ') : step.kind === 'check' ? 'Check: ' : ''}</span>
                <span className="font-medium">
                  <Prose text={step.title} />
                </span>
                <span>
                  . <Prose text={step.text} />
                </span>
                {step.commands && step.commands.length > 0 && <pre className="mt-2 overflow-x-auto rounded-md border bg-muted px-3 py-2 font-mono text-xs">{step.commands.join('\n')}</pre>}
                {(step.links ?? []).map((link) => {
                  const href = webUrl(link.url);
                  return (
                    <div key={link.url} className="mt-1">
                      {href ? (
                        <a href={href} rel="noreferrer" target="_blank" className="text-link hover:underline">
                          {link.label}
                        </a>
                      ) : (
                        <span>
                          {link.label} ({link.url})
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
