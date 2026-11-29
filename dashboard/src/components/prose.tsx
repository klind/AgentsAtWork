import { codeSpans } from '@/lib/code-spans';

/** Text an agent wrote, with its `backticked` spans shown as code instead of with the backticks. */
export function Prose({ text }: { text: string }) {
  return (
    <>
      {codeSpans(text).map((span, index) =>
        span.code ? (
          <code key={index} className="rounded bg-muted px-1 py-0.5 font-mono text-[0.85em] text-foreground">
            {span.text}
          </code>
        ) : (
          span.text
        ),
      )}
    </>
  );
}
