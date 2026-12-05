import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';

/**
 * Each element styled by hand, since the dashboard has no typography plugin. Sizes stay close to
 * the body text: these are prompts and notes to read, not pages with a title.
 */
const COMPONENTS: Components = {
  h1: ({ node: _node, ...props }) => <h1 className="mt-6 mb-2 text-base font-semibold first:mt-0" {...props} />,
  h2: ({ node: _node, ...props }) => <h2 className="mt-5 mb-2 text-sm font-semibold first:mt-0" {...props} />,
  h3: ({ node: _node, ...props }) => <h3 className="mt-4 mb-1 text-sm font-medium first:mt-0" {...props} />,
  h4: ({ node: _node, ...props }) => <h4 className="mt-3 mb-1 text-sm font-medium text-muted-foreground first:mt-0" {...props} />,
  p: ({ node: _node, ...props }) => <p className="my-2 first:mt-0 last:mb-0" {...props} />,
  ul: ({ node: _node, ...props }) => <ul className="my-2 list-disc pl-5 marker:text-muted-foreground [&_ol]:my-1 [&_ul]:my-1" {...props} />,
  ol: ({ node: _node, ...props }) => <ol className="my-2 list-decimal pl-5 marker:text-muted-foreground [&_ol]:my-1 [&_ul]:my-1" {...props} />,
  li: ({ node: _node, ...props }) => <li className="my-0.5 pl-1" {...props} />,
  a: ({ node: _node, ...props }) => <a className="text-link hover:underline" target="_blank" rel="noreferrer" {...props} />,
  blockquote: ({ node: _node, ...props }) => <blockquote className="my-2 border-l-2 pl-3 text-muted-foreground" {...props} />,
  hr: ({ node: _node, ...props }) => <hr className="my-4 border-border" {...props} />,
  // A fenced block is a `pre` around a `code`; the `pre` gives it the box, so the `code` inside
  // drops the inline look below.
  pre: ({ node: _node, ...props }) => (
    <pre className="my-2 overflow-x-auto rounded-md bg-muted p-3 font-mono text-xs leading-relaxed [&>code]:bg-transparent [&>code]:p-0 [&>code]:text-xs" {...props} />
  ),
  code: ({ node: _node, ...props }) => <code className="rounded bg-muted px-1 py-0.5 font-mono text-[0.85em] text-foreground" {...props} />,
  table: ({ node: _node, ...props }) => (
    <div className="my-2 overflow-x-auto">
      <table className="w-full border-collapse text-xs" {...props} />
    </div>
  ),
  th: ({ node: _node, ...props }) => <th className="border px-2 py-1 text-left font-medium" {...props} />,
  td: ({ node: _node, ...props }) => <td className="border px-2 py-1 align-top" {...props} />,
};

/**
 * A Markdown file shown formatted (asked for by Kristian, 2026-12-05). The hard line breaks the
 * files are written with join into paragraphs, so the text fits any width. HTML in the file, such
 * as a `<!-- Fill in: ... -->` note, is left out; the raw view shows it.
 */
export function Markdown({ text }: { text: string }) {
  return (
    <div className="text-sm leading-relaxed break-words">
      <ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml components={COMPONENTS}>
        {text}
      </ReactMarkdown>
    </div>
  );
}
