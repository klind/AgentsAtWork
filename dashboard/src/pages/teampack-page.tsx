import { FileText } from 'lucide-react';
import { lazy, Suspense, useEffect, useState } from 'react';
import { PageHeader } from '@/components/app-shell';
import { Notice } from '@/components/notice';
import { SettingCards } from '@/components/setting-cards';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { usePoll } from '@/hooks/use-poll';
import type { TeampackFile, TeampackView } from '@/lib/api';
import { plural } from '@/lib/format';

// The Markdown library is about a third of the dashboard's size, so it loads only when a file is
// first shown formatted.
const Markdown = lazy(() => import('@/components/markdown').then((module) => ({ default: module.Markdown })));

/** How a Markdown file is shown: formatted, or as written, which is what an agent is given. */
type View = 'formatted' | 'raw';

/** Whether a file is Markdown, which the panel can show formatted. */
function isMarkdown(file: TeampackFile): boolean {
  return /\.(md|markdown)$/i.test(file.path);
}

/** The files grouped by the folder at the top of the teampack, files at its top under none. */
function byFolder(files: readonly TeampackFile[]): [string | null, TeampackFile[]][] {
  const groups = new Map<string | null, TeampackFile[]>();
  for (const file of files) {
    const slash = file.path.indexOf('/');
    const folder = slash === -1 ? null : file.path.slice(0, slash);
    groups.set(folder, [...(groups.get(folder) ?? []), file]);
  }
  return [...groups.entries()].sort(([a], [b]) => (a === null ? -1 : b === null ? 1 : a.localeCompare(b)));
}

/**
 * The TeamPack page (asked for by Kristian, 2026-11-29): the settings in the teampack's
 * teampack.yaml, read only, then every file in the teampack by folder, each opening beside the
 * page with its text.
 */
export function TeampackPage() {
  const { data, error } = usePoll<TeampackView>('/teampack', 30000);
  const [open, setOpen] = useState<TeampackFile | null>(null);
  // Kept from one file to the next, so someone checking the raw text of several need not switch back each time.
  const [view, setView] = useState<View>('formatted');

  useEffect(() => {
    document.title = 'TeamPack · AgentsAtWork';
  }, []);

  return (
    <>
      <PageHeader>
        <span className="font-medium">TeamPack</span>
      </PageHeader>
      <div className="flex flex-col gap-4 p-4 md:p-6">
        {error && <Notice tone="bad">Cannot read the teampack: {error}</Notice>}
        {!data && !error && <p className="text-sm text-muted-foreground">Loading.</p>}
        {data && (
          <>
            <div>
              <h1 className="text-xl font-semibold">TeamPack</h1>
              <p className="mt-1 text-sm text-muted-foreground">
                The teampack in <span className="font-mono text-foreground">{data.dir}</span>, as it is on disk: its <span className="font-mono">teampack.yaml</span>, then every file in it. The runtime reads it when it starts or brings it up to date before a job, so a job already running may use an older copy.
              </p>
            </div>
            <SettingCards settings={data.settings} />
            <Card className="gap-2">
              <CardHeader>
                <CardTitle className="text-link">Files</CardTitle>
                <CardDescription>{plural(data.files.length, 'file', 'files')}; open one to read it</CardDescription>
              </CardHeader>
              <CardContent className="flex flex-col gap-4">
                {byFolder(data.files).map(([folder, files]) => (
                  <div key={folder ?? ''}>
                    <h3 className="mb-1 text-sm font-medium">{folder === null ? 'At the top' : `${folder}/`}</h3>
                    <ul className="flex flex-col">
                      {files.map((file) => (
                        <li key={file.path}>
                          <button type="button" onClick={() => setOpen(file)} className="-mx-1.5 flex w-full items-center gap-2 rounded px-1.5 py-1 text-left font-mono text-xs text-muted-foreground hover:bg-muted/60 hover:text-foreground">
                            <FileText className="size-3.5 shrink-0" />
                            <span className="truncate">{folder === null ? file.path : file.path.slice(folder.length + 1)}</span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  </div>
                ))}
              </CardContent>
            </Card>
          </>
        )}
      </div>
      <Sheet open={open !== null} onOpenChange={(value) => !value && setOpen(null)}>
        <SheetContent className="w-full gap-0 sm:max-w-3xl">
          {open && (
            <>
              <SheetHeader>
                <SheetTitle className="font-mono text-sm">{open.path}</SheetTitle>
                <SheetDescription>{open.bytes.toLocaleString()} bytes</SheetDescription>
              </SheetHeader>
              {open.text !== null && isMarkdown(open) && (
                <Tabs value={view} onValueChange={(value) => setView(value as View)} className="px-4 pb-3">
                  <TabsList>
                    <TabsTrigger value="formatted">Formatted</TabsTrigger>
                    <TabsTrigger value="raw">Raw</TabsTrigger>
                  </TabsList>
                </Tabs>
              )}
              <div className="min-h-0 flex-1 overflow-auto px-4 pb-4">
                {open.text === null ? (
                  <p className="text-sm text-muted-foreground">Too large to show here.</p>
                ) : isMarkdown(open) && view === 'formatted' ? (
                  <Suspense fallback={<p className="text-sm text-muted-foreground">Loading.</p>}>
                    <Markdown text={open.text} />
                  </Suspense>
                ) : (
                  // As written, line for line: the panel is wide enough for the 100-character lines
                  // the files keep to, and a longer line scrolls sideways instead of wrapping.
                  <pre className="w-max min-w-full font-mono text-xs leading-relaxed whitespace-pre">{open.text}</pre>
                )}
              </div>
            </>
          )}
        </SheetContent>
      </Sheet>
    </>
  );
}
