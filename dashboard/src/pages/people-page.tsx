import { PageHeader } from '@/components/app-shell';
import { Notice } from '@/components/notice';
import { ToneBadge } from '@/components/status-badge';
import { Card, CardDescription, CardFooter, CardHeader, CardTitle } from '@/components/ui/card';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { usePoll } from '@/hooks/use-poll';
import type { PeopleView, PersonRow, SpendWindow } from '@/lib/api';
import { money, plural, time, tokens } from '@/lib/format';

/**
 * The People page (DESIGN.md section 13, setup decision 14): what each person's jobs spent today,
 * in the last 7 days, and in the last 30, and how their agent logins fared in the runtime's last
 * daily look (setup decision 13). Read from `GET /people` every ten seconds.
 */
export function PeoplePage() {
  const { data, error } = usePoll<PeopleView>('/people', 10000);
  const people = data?.people ?? [];
  const listed = people.filter((row) => row.listed).length;
  const failing = people.filter((row) => row.logins.some((login) => login.kind !== 'works')).length;

  return (
    <>
      <PageHeader>
        <span className="font-medium">People</span>
      </PageHeader>
      <div className="flex flex-col gap-4 p-4 md:p-6">
        {error && <Notice tone="bad">Cannot reach the runtime: {error}</Notice>}

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
          <Figure label="On the list" value={String(listed)} note={plural(listed, 'person runs jobs', 'people run jobs')} />
          <Figure label="Logins with a problem" value={String(failing)} note={failing === 0 ? 'Every login works' : 'Marked with a red dot below'} />
          <Figure
            label="Logins last looked at"
            value={data?.checkedAt ? new Date(data.checkedAt).toLocaleDateString() : 'Not yet'}
            note={data?.checkedAt ? `${time(data.checkedAt)}; the runtime looks once a day` : 'The runtime looks once a day'}
          />
        </div>

        <Card className="gap-0 overflow-hidden py-0">
          <CardHeader className="border-b py-4">
            <CardTitle>Spend per person</CardTitle>
            <CardDescription>The cost is each tool's own estimate. On a subscription it is not a bill; the tokens are the measure.</CardDescription>
          </CardHeader>
          <Table>
            <TableHeader className="bg-muted">
              <TableRow>
                <TableHead className="pl-6">Person</TableHead>
                <TableHead>Agent logins</TableHead>
                <TableHead>Today</TableHead>
                <TableHead>Last 7 days</TableHead>
                <TableHead className="pr-6">Last 30 days</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {people.map((row) => (
                <TableRow key={row.email ?? 'nobody'} className="align-top">
                  <TableCell className="pl-6">
                    <div className="font-medium">{row.email ?? 'Nobody named'}</div>
                    <div className="text-xs text-muted-foreground">{note(row)}</div>
                  </TableCell>
                  <TableCell className="whitespace-normal">
                    <Logins row={row} />
                  </TableCell>
                  <TableCell>
                    <Window window={row.today} />
                  </TableCell>
                  <TableCell>
                    <Window window={row.week} />
                  </TableCell>
                  <TableCell className="pr-6">
                    <Window window={row.month} />
                  </TableCell>
                </TableRow>
              ))}
              {data && people.length === 0 && (
                <TableRow>
                  <TableCell colSpan={5} className="py-10 text-center text-muted-foreground">
                    Nobody is on the people list yet. Add someone with agentsatwork people add.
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

function note(row: PersonRow): string {
  if (row.email === null) return 'jobs made before people were kept';
  return row.listed ? `GitHub ${row.github}` : 'no longer on the people list';
}

/** What the last daily look found: each tool's line, a problem in red. */
function Logins({ row }: { row: PersonRow }) {
  if (row.email === null) return null;
  if (row.logins.length === 0) return <span className="text-xs text-muted-foreground">not looked at yet</span>;
  return (
    <div className="flex flex-col items-start gap-1.5">
      {row.logins.map((login) => (
        <ToneBadge key={login.tool} tone={login.kind === 'works' ? 'good' : 'bad'} className="h-auto max-w-full whitespace-normal text-left">
          {login.found}
        </ToneBadge>
      ))}
    </div>
  );
}

function Window({ window }: { window: SpendWindow }) {
  return (
    <div className="tabular-nums">
      <div>
        {tokens(window.tokens)}, {money(window.costUsd)}
      </div>
      <div className="text-xs text-muted-foreground">
        {plural(window.jobs, 'job', 'jobs')}
        {window.interviews > 0 && `, ${plural(window.interviews, 'interview', 'interviews')}`}
        {window.issueReviews > 0 && `, ${plural(window.issueReviews, 'issue review', 'issue reviews')}`}, {plural(window.sessions, 'session', 'sessions')}
      </div>
    </div>
  );
}

function Figure({ label, value, note }: { label: string; value: string; note: string }) {
  return (
    <Card className="gap-2 py-5">
      <CardHeader>
        <CardDescription>{label}</CardDescription>
        <CardTitle className="text-2xl font-semibold tabular-nums">{value}</CardTitle>
      </CardHeader>
      <CardFooter className="text-sm text-muted-foreground">{note}</CardFooter>
    </Card>
  );
}
