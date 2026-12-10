import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useParams } from 'react-router';
import { PageHeader } from '@/components/app-shell';
import { Disagreement } from '@/components/job/disagreement';
import { Explanation } from '@/components/job/explanation';
import { FollowUps } from '@/components/job/follow-ups';
import { Review } from '@/components/job/review';
import { Sessions } from '@/components/job/sessions';
import { Timeline } from '@/components/job/timeline';
import { JobActions } from '@/components/job-actions';
import { Notice } from '@/components/notice';
import { IssueLink } from '@/components/issue-link';
import { StageBar } from '@/components/job/stage-bar';
import { TimeBar } from '@/components/job/time-bar';
import { FactBadge, StateBadge } from '@/components/status-badge';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@/components/ui/card';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { usePoll } from '@/hooks/use-poll';
import { jobPath, type JobDetail } from '@/lib/api';
import { ago, money, plural, time, tokens, webUrl } from '@/lib/format';
import { budgetNote, disagreementOf, lastExplanation } from '@/lib/ledger';
import { loopCard } from '@/lib/loops';
import { DRY_RUN_ENDED, isEnded } from '@/lib/states';
import { cn } from 'cn';

type Tab = 'timeline' | 'review' | 'sessions';

/**
 * The page of one job (DESIGN.md section 14, item 5): what it is and what a person can do, the
 * park's explanation while it waits, the findings nobody fixed once it merged, and the timeline,
 * the review, and the sessions. Read from `GET /jobs/:id` every three seconds.
 */
export function JobPage() {
  const id = useParams().id ?? '';
  const { data, error, refresh } = usePoll<JobDetail>(jobPath(id), 3000);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>('timeline');
  const [round, setRound] = useState<number | 'now' | null>(null);
  const [session, setSession] = useState<number | null>(null);
  const tabs = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (data) document.title = `${data.job.title ?? data.job.name} · AgentsAtWork`;
  }, [data]);

  // The review opens on the newest round, or on the code now before any round.
  const rounds = data?.rounds ?? [];
  const shownRound = round ?? (rounds.length > 0 ? rounds[rounds.length - 1]!.round : 'now');

  const go = (to: Tab) => {
    setTab(to);
    tabs.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };
  const done = (answer: string | null) => {
    setRefusal(answer);
    refresh();
  };

  if (!data) {
    return (
      <>
        <PageHeader>
          <Crumbs name={id.slice(0, 8)} />
        </PageHeader>
        <div className="p-4 md:p-6">{error ? <Notice tone="bad">Cannot read the job: {error}</Notice> : <p className="text-sm text-muted-foreground">Loading.</p>}</div>
      </>
    );
  }

  const { job, pullRequest } = data;
  const explanation = job.state === 'NeedsHuman' ? lastExplanation(data.ledger) : null;
  const disagreed = job.state === 'NeedsHuman' ? disagreementOf(data.ledger, data.findings) : null;
  const outOfBudget = job.state === 'NeedsHuman' ? budgetNote(data.ledger) : null;
  const loops = loopCard(job, data.loops, data.ledger);
  // A disagreement's reason runs every finding together; the card names them one by one instead.
  const parkedFor = disagreed ? `the engineer and the reviewer disagree on ${plural(disagreed.length, 'finding', 'findings')}` : job.reason;
  const pr = pullRequest ? webUrl(pullRequest.url) : null;
  
  return (
    <>
      <PageHeader>
        <Crumbs name={job.name} />
      </PageHeader>
      <div className="flex flex-col gap-4 p-4 md:p-6">
        {error && <Notice tone="bad">Cannot read the job: {error}</Notice>}
        {refusal && (
          <Notice tone="bad" onClose={() => setRefusal(null)}>
            {refusal}
          </Notice>
        )}

        <div className="flex flex-wrap items-start gap-4">
          <div className="min-w-0 flex-1">
            <h1 className="flex flex-wrap items-baseline gap-x-3 text-xl font-semibold">
              <span className={cn(job.title === null && 'font-mono')}>{job.title ?? job.name}</span>
              <span className="text-base font-normal text-muted-foreground">
                <IssueLink job={job} />
                {job.title !== null && <span className="font-mono"> · {job.name}</span>}
              </span>
            </h1>
            <div className="mt-2 flex flex-wrap items-center gap-1.5">
              <StateBadge state={job.state} dryRunEnded={job.dryRunEnded} />
              <FactBadge>{job.repo}</FactBadge>
              <FactBadge>{job.flow}</FactBadge>
              <FactBadge>{job.approvalRequired ? 'approval required' : 'no approval'}</FactBadge>
              {/* Files a person must merge hand the merge over with auto-merge still on. */}
              <FactBadge>{job.autoMerge && job.state !== 'HumanDriven' ? 'merges itself' : 'a person merges'}</FactBadge>
            </div>
            {/* Whose agent logins run the job, fixed when it was taken (setup decision 14). */}
            <p className="mt-2 text-sm text-muted-foreground">{job.person ? `On the agent logins of ${job.person}` : "On nobody's agent logins: it was made before people were kept"}</p>
          </div>
          <JobActions job={job} size="default" done={(answer, label) => done(answer === null ? null : `${label} ${job.name}: ${answer}`)} />
        </div>

        <div className="py-2">
          <StageBar job={job} ledger={data.ledger} />
        </div>

        {/* A park on the budget is said on the Cost card instead, and one on a loop's limit on the Loops card. */}
        {job.reason && !explanation && !disagreed && !outOfBudget && !loops.stopped && <Notice tone={job.state === 'NeedsHuman' ? 'bad' : job.state === 'HumanDriven' ? 'warn' : 'idle'}>{job.reason}</Notice>}
        {job.dryRunEnded && !job.reason && <Notice tone="warn">{DRY_RUN_ENDED}</Notice>}

        {(explanation || disagreed) && (
          <Card className="border-status-bad/40">
            <CardHeader>
              <CardDescription className="text-status-bad">Needs a person{parkedFor ? `: ${parkedFor}` : ''}</CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-5">
              {disagreed && <Disagreement findings={disagreed} />}
              {explanation && <Explanation detail={explanation} />}
            </CardContent>
          </Card>
        )}

        <FollowUps job={job} findings={data.findings} done={done} />

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5">
          <Figure label="Cost" value={money(job.spend.costUsd)} note={outOfBudget ?? tokens(job.spend.tokens)} bad={outOfBudget !== null} />
          <Figure label="Turns" value={String(job.spend.turns)} note={plural(data.sessions.length, 'session', 'sessions')} />
          <Figure label="Loops" value={loops.value} note={loops.note} bad={loops.stopped} />
          <Figure
            label={isEnded(job.state) ? 'Took' : 'Running for'}
            value={ago(job.createdAt, job.endedAt ? Date.parse(job.endedAt) : Date.now())}
            note={`since ${time(job.createdAt)}`}
          />
          <Figure
            label="Pull request"
            value={
              pullRequest === null ? (
                '-'
              ) : pr === null ? (
                `#${pullRequest.number}`
              ) : (
                <a href={pr} rel="noreferrer" target="_blank" className="text-link hover:underline">
                  #{pullRequest.number}
                </a>
              )
            }
            note={
              pullRequest === null
                ? 'not opened yet'
                : `${pullRequest.state}${pullRequest.requiredChecks.length > 0 ? `, requires ${pullRequest.requiredChecks.join(', ')}` : ''}`
            }
          />
        </div>

        <TimeBar job={job} ledger={data.ledger} />

        <div ref={tabs} className="scroll-mt-4">
          <Card className="gap-4">
            <Tabs value={tab} onValueChange={(value) => setTab(value as Tab)} className="gap-4">
              <CardHeader className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <CardTitle>Ledger</CardTitle>
                  <CardDescription>Everything that happened to this job</CardDescription>
                </div>
                <TabsList>
                  <TabsTrigger value="timeline">Timeline</TabsTrigger>
                  <TabsTrigger value="review">
                    Review
                    {rounds.length > 0 && (
                      <Badge variant="secondary" className="ml-1 h-5 min-w-5 rounded-full px-1.5">
                        {rounds.length}
                      </Badge>
                    )}
                  </TabsTrigger>
                  <TabsTrigger value="sessions">
                    Sessions
                    {data.sessions.length > 0 && (
                      <Badge variant="secondary" className="ml-1 h-5 min-w-5 rounded-full px-1.5">
                        {data.sessions.length}
                      </Badge>
                    )}
                  </TabsTrigger>
                </TabsList>
              </CardHeader>
              <CardContent>
                <TabsContent value="timeline">
                  <Timeline
                    data={data}
                    openSession={(number) => {
                      setSession(number);
                      go('sessions');
                    }}
                    openRound={(which) => {
                      setRound(which);
                      go('review');
                    }}
                  />
                </TabsContent>
                <TabsContent value="review">
                  <Review data={data} selected={shownRound} select={setRound} />
                </TabsContent>
                <TabsContent value="sessions">
                  <Sessions data={data} open={session} select={setSession} />
                </TabsContent>
              </CardContent>
            </Tabs>
          </Card>
        </div>
      </div>
    </>
  );
}

function Crumbs({ name }: { name: string }) {
  return (
    <>
      <Link to="/" className="text-muted-foreground hover:text-foreground">
        Jobs
      </Link>
      <span className="text-muted-foreground">/</span>
      <span className="truncate font-mono text-xs font-medium">{name}</span>
    </>
  );
}

/** One figure of the job. A `bad` one is why the job waits for a person, on a red card. */
function Figure({ label, value, note, bad = false }: { label: string; value: ReactNode; note: string; bad?: boolean }) {
  return (
    // min-w-0 lets the card shrink inside the grid, so a long note wraps inside the card instead of
    // running past its edge.
    <Card className={cn('min-w-0 gap-2 py-5', bad && 'border-status-bad/50 bg-status-bad/25')}>
      <CardHeader>
        <CardDescription className={cn(bad && 'text-foreground')}>{label}</CardDescription>
        <CardTitle className="text-2xl font-semibold tabular-nums">{value}</CardTitle>
      </CardHeader>
      <CardFooter className={cn('min-w-0 text-sm break-words', bad ? 'text-foreground' : 'text-muted-foreground')}>{note}</CardFooter>
    </Card>
  );
}
