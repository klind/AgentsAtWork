import { ChevronLeft, ChevronRight } from 'lucide-react';
import { useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { PageHeader } from '@/components/app-shell';
import { IssueLink } from '@/components/issue-link';
import { JobActions } from '@/components/job-actions';
import { Notice } from '@/components/notice';
import { StateBadge, ToneBadge } from '@/components/status-badge';
import { Button } from '@/components/ui/button';
import { Card, CardAction, CardDescription, CardFooter, CardHeader, CardTitle } from '@/components/ui/card';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { usePoll } from '@/hooks/use-poll';
import type { JobList, ListedJob } from '@/lib/api';
import { clock, money, plural, time, took, webUrl } from '@/lib/format';
import { DRY_RUN_ENDED, isEnded } from '@/lib/states';
import { cn } from 'cn';

/** Why a job is shown as waiting: its reason, or the findings of a merged job that wait for a decision. */
function why(job: ListedJob): string | null {
  if (job.reason) return job.reason;
  if (job.dryRunEnded) return DRY_RUN_ENDED;
  const undecided = job.undecidedFindings;
  return undecided > 0 ? `${plural(undecided, 'unfixed finding', 'unfixed findings')} to file or dismiss` : null;
}

/** How many jobs one page of the table shows, newest first. */
const PAGE_SIZE = 25;

/** "#12 open", linked to the pull request on GitHub; nothing before one is opened. */
function PullRequestLink({ pullRequest }: { pullRequest: ListedJob['pullRequest'] }) {
  if (pullRequest === null) return null;
  const url = webUrl(pullRequest.url);
  const number = `#${pullRequest.number}`;
  return (
    <span className="whitespace-nowrap">
      {url === null ? (
        number
      ) : (
        <a href={url} target="_blank" rel="noreferrer" className="font-medium text-link hover:underline">
          {number}
        </a>
      )}
      <span className="text-muted-foreground"> {pullRequest.state}</span>
    </span>
  );
}

/** The job list (DESIGN.md section 10), refreshed from `GET /jobs` every two seconds. */
export function JobsPage() {
  const { data, error, refresh } = usePoll<JobList>('/jobs', 2000);
  const [refusal, setRefusal] = useState<string | null>(null);
  const jobs = data?.jobs ?? [];
  const parked = jobs.filter((job) => job.state === 'NeedsHuman').length;
  const running = jobs.filter((job) => !isEnded(job.state) && job.state !== 'NeedsHuman' && !job.dryRunEnded).length;
  const merged = jobs.filter((job) => job.state === 'Merged').length;
  const spent = jobs.reduce((sum, job) => sum + job.spend.costUsd, 0);

  // The page is in the address (?page=2), so the back button from a job returns to the same page.
  // The figures above count every job; only the table is split into pages.
  const [params, setParams] = useSearchParams();
  const pages = Math.max(1, Math.ceil(jobs.length / PAGE_SIZE));
  const asked = Number.parseInt(params.get('page') ?? '1', 10);
  const page = Number.isFinite(asked) ? Math.min(Math.max(asked, 1), pages) : 1;
  const first = (page - 1) * PAGE_SIZE;
  const shown = jobs.slice(first, first + PAGE_SIZE);
  const goTo = (next: number) => setParams(next === 1 ? {} : { page: String(next) });

  return (
    <>
      <PageHeader>
        <span className="font-medium text-link">Jobs</span>
      </PageHeader>
      <div className="flex flex-col gap-4 p-4 md:p-6">
        {error && <Notice tone="bad">Cannot reach the runtime: {error}</Notice>}
        {refusal && <Notice tone="bad" onClose={() => setRefusal(null)}>{refusal}</Notice>}
        {data?.dryRun && <Notice tone="warn">Dry run: every outward write is logged in the ledger, not sent.</Notice>}
        {/* A rate limit of the code host stops every call of its account until it ends, which no row would show. */}
        {data?.waiting.map((wait) => (
          <Notice key={`${wait.account}-${wait.limit}`} tone="warn">
            Waiting for the {wait.limit} rate limit of {wait.account} on GitHub until {clock(wait.until)}.
          </Notice>
        ))}

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
          <Figure label="Need a person" value={parked} note={parked === 0 ? 'Nothing waits for you' : 'Open each to see what to do'} tone={parked > 0 ? 'bad' : undefined} />
          <Figure label="In progress" value={running} note="Running or waiting on CI and reviewers" />
          <Figure label="Merged" value={merged} note={plural(jobs.length, 'job', 'jobs') + ' in all'} />
          <Figure label="Spent" value={money(spent)} note="Every job, over its whole life" />
        </div>

        <Card className="gap-0 overflow-hidden py-0">
          <CardHeader className="border-b py-4">
            <CardTitle>All jobs</CardTitle>
            <CardDescription>{data ? plural(jobs.length, 'job', 'jobs') : 'Loading.'}</CardDescription>
          </CardHeader>
          <Table>
            <TableHeader className="bg-muted">
              <TableRow>
                <TableHead className="pl-6">Job</TableHead>
                <TableHead>State</TableHead>
                <TableHead>Pull request</TableHead>
                <TableHead className="text-right">Turns</TableHead>
                <TableHead className="text-right">Duration</TableHead>
                <TableHead className="pr-6" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {shown.map((job) => (
                <TableRow key={job.id}>
                  <TableCell className="max-w-72 pl-6 whitespace-normal">
                    {/* The issue's title; a job from before titles were kept has only its name. */}
                    <Link to={`/jobs/${encodeURIComponent(job.id)}`} className={cn('font-medium text-link hover:underline', job.title === null && 'font-mono text-xs')}>
                      {job.title ?? job.name}
                    </Link>
                    <div className="text-xs text-muted-foreground">
                      {job.repo} · <IssueLink job={job} /> · {job.flow}
                      {job.title !== null && <span className="font-mono"> · {job.name}</span>}
                    </div>
                  </TableCell>
                  <TableCell className="max-w-80 whitespace-normal">
                    <StateBadge state={job.state} dryRunEnded={job.dryRunEnded} />
                    {/* Two lines at most: a park's reason can run to paragraphs, which the job's page shows in full. */}
                    {why(job) !== null && (
                      <div title={why(job) ?? undefined} className={cn('mt-1 line-clamp-2 text-xs', job.state === 'NeedsHuman' ? 'text-status-bad' : 'text-muted-foreground')}>
                        {why(job)}
                      </div>
                    )}
                  </TableCell>
                  <TableCell>
                    <PullRequestLink pullRequest={job.pullRequest} />
                  </TableCell>
                  <TableCell className="text-right tabular-nums">{job.spend.turns}</TableCell>
                  <TableCell
                    className="text-right whitespace-nowrap text-muted-foreground tabular-nums"
                    title={`started ${time(job.createdAt)}${job.endedAt === null ? '' : `, ended ${time(job.endedAt)}`}`}
                  >
                    {took(job.createdAt, job.endedAt)}
                  </TableCell>
                  <TableCell className="pr-6">
                    <div className="flex justify-end">
                      <JobActions
                        job={job}
                        done={(answer, label) => {
                          setRefusal(answer === null ? null : `${label} ${job.name}: ${answer}`);
                          refresh();
                        }}
                      />
                    </div>
                  </TableCell>
                </TableRow>
              ))}
              {data && jobs.length === 0 && (
                <TableRow>
                  <TableCell colSpan={6} className="py-10 text-center text-muted-foreground">
                    No jobs yet. Assign an issue to the coder, or file a spec with agentsatwork submit.
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
          {pages > 1 && (
            <CardFooter className="justify-between gap-4 border-t py-3 pl-6">
              <span className="text-sm text-muted-foreground tabular-nums">
                {first + 1}–{first + shown.length} of {jobs.length}
              </span>
              <div className="flex items-center gap-2">
                <Button variant="outline" size="sm" disabled={page === 1} onClick={() => goTo(page - 1)}>
                  <ChevronLeft />
                  Newer
                </Button>
                <span className="text-sm text-muted-foreground tabular-nums">
                  Page {page} of {pages}
                </span>
                <Button variant="outline" size="sm" disabled={page === pages} onClick={() => goTo(page + 1)}>
                  Older
                  <ChevronRight />
                </Button>
              </div>
            </CardFooter>
          )}
        </Card>
      </div>
    </>
  );
}

function Figure({ label, value, note, tone }: { label: string; value: React.ReactNode; note: string; tone?: 'bad' }) {
  return (
    <Card className="gap-2 py-5">
      <CardHeader>
        <CardDescription>{label}</CardDescription>
        <CardTitle className="text-2xl font-semibold tabular-nums">{value}</CardTitle>
        {tone && (
          <CardAction>
            <ToneBadge tone={tone}>Waiting</ToneBadge>
          </CardAction>
        )}
      </CardHeader>
      <CardFooter className="text-sm text-muted-foreground">{note}</CardFooter>
    </Card>
  );
}
