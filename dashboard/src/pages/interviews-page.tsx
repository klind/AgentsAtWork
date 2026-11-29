import { Plus } from 'lucide-react';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { PageHeader } from '@/components/app-shell';
import { InterviewStatus, flowName } from '@/components/interview-status';
import { Notice } from '@/components/notice';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { usePoll } from '@/hooks/use-poll';
import { MAX_PRD_BYTES, postJson, type Interview, type InterviewList } from '@/lib/api';
import { ago, money, plural, time } from '@/lib/format';

/**
 * The Interviews page (DESIGN.md section 14, item 122, decision (h)): every interview, and the form
 * that starts one from a PRD. Refreshed from `GET /interviews` every three seconds.
 */
export function InterviewsPage() {
  const { data, error } = usePoll<InterviewList>('/interviews', 3000);
  const [starting, setStarting] = useState(false);
  const interviews = data?.interviews ?? [];

  return (
    <>
      <PageHeader>
        <span className="font-medium">Interviews</span>
      </PageHeader>
      <div className="flex flex-col gap-4 p-4 md:p-6">
        {error && <Notice tone="bad">Cannot reach the runtime: {error}</Notice>}
        {data?.dryRun && <Notice tone="warn">Dry run: interviews run, but the "File the issue" button files nothing.</Notice>}
        {/* No interviewer role in the teampack: interviews are off (DESIGN.md section 14, item 122, decision (aa)). */}
        {data?.off && <Notice tone="warn">{sentence(data.off)}</Notice>}

        {data?.off ? null : starting && data ? (
          <NewInterview choices={data.choices} close={() => setStarting(false)} />
        ) : (
          <div>
            <Button onClick={() => setStarting(true)} disabled={!data}>
              <Plus />
              New interview
            </Button>
          </div>
        )}

        <Card className="gap-0 overflow-hidden py-0">
          <CardHeader className="border-b py-4">
            <CardTitle>All interviews</CardTitle>
            <CardDescription>{data ? plural(interviews.length, 'interview', 'interviews') : 'Loading.'}</CardDescription>
          </CardHeader>
          <Table>
            <TableHeader className="bg-muted">
              <TableRow>
                <TableHead className="pl-6">PRD</TableHead>
                <TableHead>For</TableHead>
                <TableHead>Repo</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="text-right">Cost</TableHead>
                <TableHead>Updated</TableHead>
                <TableHead className="pr-6">Issue</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {interviews.map((interview) => (
                <TableRow key={interview.id}>
                  <TableCell className="max-w-72 pl-6 whitespace-normal">
                    <Link to={`/interviews/${encodeURIComponent(interview.id)}`} className="font-medium text-link hover:underline">
                      {interview.prdName}
                    </Link>
                    <div className="text-xs text-muted-foreground">{flowName(interview.flow)}</div>
                  </TableCell>
                  <TableCell>{who(interview)}</TableCell>
                  <TableCell className="text-muted-foreground">{interview.repo}</TableCell>
                  <TableCell>
                    <InterviewStatus interview={interview} off={data?.off != null} />
                  </TableCell>
                  <TableCell className="text-right tabular-nums">{money(interview.spend.costUsd)}</TableCell>
                  <TableCell className="text-muted-foreground" title={time(interview.updatedAt)}>
                    {ago(interview.updatedAt)} ago
                  </TableCell>
                  <TableCell className="pr-6">
                    {interview.issueUrl ? (
                      <a href={interview.issueUrl} target="_blank" rel="noreferrer" className="text-link hover:underline">
                        #{interview.issueNumber}
                      </a>
                    ) : (
                      <span className="text-muted-foreground">not filed</span>
                    )}
                  </TableCell>
                </TableRow>
              ))}
              {data && interviews.length === 0 && (
                <TableRow>
                  <TableCell colSpan={7} className="py-10 text-center text-muted-foreground">
                    {data.off ? 'No interviews.' : 'No interviews yet. Start one from a PRD with New interview.'}
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </Card>
      </div>
    </>
  );
}

/** Whom an interview is for: their GitHub login, or their email once they are off the list. */
/** The runtime's reason as a sentence on the page: its first letter in capitals. */
export function sentence(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export function who(interview: Interview): string {
  return interview.github ? `@${interview.github}` : interview.person;
}

const FIELD = 'h-9 w-full rounded-md border border-input bg-transparent px-3 text-sm shadow-xs outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 dark:bg-input/30';

/**
 * The start of an interview (decisions (b), (f), and (m)): whom it is for, the repository, whether it
 * is something new or a change to existing code, and the PRD as a Markdown file of at most 256 KB.
 */
function NewInterview({ choices, close }: { choices: InterviewList['choices']; close: () => void }) {
  const navigate = useNavigate();
  const [person, setPerson] = useState('');
  const [repo, setRepo] = useState(choices.repos.length === 1 ? choices.repos[0]! : '');
  const [flow, setFlow] = useState<Interview['flow'] | ''>('');
  const [file, setFile] = useState<File | null>(null);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const tooBig = file !== null && file.size > MAX_PRD_BYTES;
  const ready = person !== '' && repo !== '' && flow !== '' && file !== null && !tooBig;

  const start = async () => {
    if (!ready) return;
    setBusy(true);
    setRefusal(null);
    try {
      const answer = await postJson<{ interview: Interview }>('/interviews', { person, repo, flow, prdName: file.name, prd: await file.text() });
      if (answer.ok) navigate(`/interviews/${encodeURIComponent(answer.body.interview.id)}`);
      else setRefusal(answer.why);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>New interview</CardTitle>
        <CardDescription>Upload a PRD and get interviewed on it. The result is a TRD you file as a GitHub issue, which becomes a job.</CardDescription>
      </CardHeader>
      <CardContent className="grid gap-4 md:grid-cols-2">
        <label className="flex flex-col gap-1.5 text-sm">
          <span className="font-medium">Who are you?</span>
          <select className={FIELD} value={person} onChange={(event) => setPerson(event.target.value)}>
            <option value="">Pick your name</option>
            {choices.people.map((one) => (
              <option key={one.email} value={one.email}>
                @{one.github} ({one.email})
              </option>
            ))}
          </select>
          <span className="text-xs text-muted-foreground">The interview and its job run on your agent logins.</span>
        </label>
        <label className="flex flex-col gap-1.5 text-sm">
          <span className="font-medium">Repository</span>
          <select className={FIELD} value={repo} onChange={(event) => setRepo(event.target.value)}>
            <option value="">Pick the repository</option>
            {choices.repos.map((one) => (
              <option key={one} value={one}>
                {one}
              </option>
            ))}
          </select>
        </label>
        <fieldset className="flex flex-col gap-1.5 text-sm">
          <legend className="mb-1.5 font-medium">What is it?</legend>
          <label className="flex items-center gap-2">
            <input type="radio" name="flow" checked={flow === 'greenfield'} onChange={() => setFlow('greenfield')} />
            Something new: a new service or module
          </label>
          <label className="flex items-center gap-2">
            <input type="radio" name="flow" checked={flow === 'brownfield'} onChange={() => setFlow('brownfield')} />
            A change to existing code
          </label>
        </fieldset>
        <label className="flex flex-col gap-1.5 text-sm">
          <span className="font-medium">PRD</span>
          <Input type="file" accept=".md,.markdown,text/markdown" onChange={(event) => setFile(event.target.files?.[0] ?? null)} />
          <span className={tooBig ? 'text-xs text-status-bad' : 'text-xs text-muted-foreground'}>
            {tooBig ? `This file is ${Math.ceil(file.size / 1024)} KB, and the largest the dashboard takes is ${MAX_PRD_BYTES / 1024} KB.` : 'A Markdown file of at most 256 KB.'}
          </span>
        </label>
        {refusal && (
          <div className="md:col-span-2">
            <Notice tone="bad" onClose={() => setRefusal(null)}>
              <span className="whitespace-pre-wrap">{refusal}</span>
            </Notice>
          </div>
        )}
      </CardContent>
      <CardFooter className="gap-2">
        <Button onClick={() => void start()} disabled={!ready || busy}>
          Start the interview
        </Button>
        <Button variant="outline" onClick={close}>
          Cancel
        </Button>
      </CardFooter>
    </Card>
  );
}
