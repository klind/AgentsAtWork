import { Fragment } from 'react';
import { ToneBadge } from '@/components/status-badge';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { usePoll } from '@/hooks/use-poll';
import { jobPath, type DiffView, type Finding, type JobDetail, type ReviewRound, type RoundFinding } from '@/lib/api';
import { splitDiff } from '@/lib/diff';
import { time } from '@/lib/format';
import { cn } from 'cn';

interface PlacedFinding extends RoundFinding {
  role: string;
  kept: Finding | undefined;
}

/**
 * The review: a round shows the code as that round saw it, with its findings on their lines, the
 * engineer's answer to each, and each reviewer's word on every requirement; "Now" shows the
 * current code, read again every three seconds, with no notes.
 */
export function Review({ data, selected, select }: { data: JobDetail; selected: number | 'now'; select: (which: number | 'now') => void }) {
  const { data: diff, error } = usePoll<DiffView>(`${jobPath(data.job.id)}/diff?round=${selected}`, 3000, selected === 'now');
  const round = selected === 'now' ? null : data.rounds.find((one) => one.round === selected) ?? null;
  const findings = round ? roundFindings(round, data.findings) : [];
  return (
    <div className="flex flex-col gap-4">
      <div className="inline-flex w-fit flex-wrap gap-1 rounded-lg bg-muted p-1">
        {[...data.rounds.map((one) => one.round as number | 'now'), 'now' as const].map((which) => (
          <button
            key={String(which)}
            type="button"
            aria-pressed={which === selected}
            onClick={() => select(which)}
            className={cn('rounded-md px-3 py-1 text-sm font-medium text-muted-foreground transition-colors', which === selected && 'bg-background text-foreground shadow-sm')}
          >
            {which === 'now' ? 'Now' : `Round ${which}`}
          </button>
        ))}
      </div>
      {round && <RoundFacts round={round} />}
      {error && <p className="text-sm text-status-bad">Cannot read the diff: {error}</p>}
      {diff && <Diff diff={diff} findings={findings} />}
    </div>
  );
}

/** The findings a round raised, each with the engineer's latest answer from the store. */
function roundFindings(round: ReviewRound, kept: Finding[]): PlacedFinding[] {
  const answers = new Map(kept.map((finding) => [finding.id, finding]));
  return Object.entries(round.findings).flatMap(([role, list]) => list.map((finding) => ({ ...finding, role, kept: answers.get(finding.id) })));
}

const REQUIREMENT_TONE: Record<string, 'good' | 'bad' | 'idle'> = { done: 'good', missing: 'bad' };

function RoundFacts({ round }: { round: ReviewRound }) {
  const said = Object.entries(round.earlier).flatMap(([role, list]) => list.map((entry) => ({ ...entry, role })));
  const texts = new Map((round.plan ?? []).map((item) => [item.id, item.text]));
  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm text-muted-foreground">
        Round {round.round} reviewed <span className="font-mono text-xs">{round.head.slice(0, 12)}</span> on {time(round.at)}.
      </p>
      {round.plan === null || round.requirements === null ? (
        <p className="text-sm text-muted-foreground">This round was reviewed before reviewers reported the requirements they checked.</p>
      ) : (
        Object.entries(round.requirements).map(([role, list]) => (
          <div key={role} className="overflow-hidden rounded-lg border">
            <div className="border-b px-4 py-2.5 text-sm font-medium">Requirements, as {role} found them</div>
            <Table>
              <TableHeader className="bg-muted">
                <TableRow>
                  <TableHead className="w-12 pl-4">#</TableHead>
                  <TableHead>Requirement</TableHead>
                  <TableHead className="w-28">Status</TableHead>
                  <TableHead className="pr-4">Note</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {list.map((item) => (
                  <TableRow key={item.id} className="align-top">
                    <TableCell className="pl-4 font-mono text-xs">{item.id}</TableCell>
                    <TableCell className="whitespace-normal">{item.text ?? texts.get(item.id) ?? ''}</TableCell>
                    <TableCell>
                      <ToneBadge tone={REQUIREMENT_TONE[item.status] ?? 'idle'}>{item.status}</ToneBadge>
                    </TableCell>
                    <TableCell className="pr-4 whitespace-normal text-muted-foreground">{item.note ?? ''}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        ))
      )}
      {said.length > 0 && (
        <div className="flex flex-col gap-1 text-sm">
          <div className="font-medium">Earlier findings, as this round found them</div>
          {said.map((entry) => (
            <div key={`${entry.role}-${entry.id}`} className={entry.status === 'resolved' ? 'text-status-good' : 'text-status-bad'}>
              <span className="font-mono text-xs">{entry.id}</span>: {entry.status === 'resolved' ? 'resolved' : `still open. ${entry.detail}`}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function Note({ finding }: { finding: PlacedFinding }) {
  const kept = finding.kept;
  const answer = kept ? (kept.answer === null ? 'not answered' : kept.answer === 'declined' ? `declined: ${kept.answerReason ?? ''}` : 'fixed') : null;
  return (
    <div className="my-1 rounded-md border border-status-warn/40 bg-status-warn/10 px-3 py-2 font-sans text-sm whitespace-normal">
      <div className="font-medium">
        <span className="font-mono text-xs">{finding.id}</span> ({finding.severity}, {finding.role}){finding.requirement ? `, requirement ${finding.requirement}` : ''}: {finding.title}
      </div>
      <div className="mt-1 whitespace-pre-wrap">{finding.detail}</div>
      {kept && (
        <div className="mt-1 text-muted-foreground">
          The engineer: {answer}. Now {kept.status}.{kept.reply ? ` The reviewer replied: ${kept.reply}` : ''}
        </div>
      )}
    </div>
  );
}

const ROW: Record<string, string> = {
  add: 'bg-status-good/10',
  del: 'bg-status-bad/10',
  hunk: 'text-muted-foreground bg-muted/60',
  same: '',
};

/**
 * A unified diff as a table per file, with each finding under the line it names. A finding on the
 * whole file, or on a line the diff does not show, comes first in its file; one on a file the diff
 * does not touch is listed at the end.
 */
function Diff({ diff, findings }: { diff: DiffView; findings: PlacedFinding[] }) {
  if (!diff.kept) return <p className="text-sm text-muted-foreground">{diff.why}</p>;
  const files = splitDiff(diff.diff);
  const placed = new Set<PlacedFinding>();
  const parts = files.map((file) => {
    const onFile = findings.filter((finding) => finding.file === file.path);
    const lines = new Set(file.rows.filter((row) => row.kind !== 'del' && row.kind !== 'hunk').map((row) => row.newLine));
    const first = onFile.filter((one) => one.line === null || !lines.has(one.line));
    first.forEach((one) => placed.add(one));
    return (
      <div key={file.path} className="overflow-hidden rounded-lg border">
        <div className="border-b bg-muted px-4 py-2 font-mono text-xs font-medium">{file.path}</div>
        {first.length > 0 && (
          <div className="px-3 pt-2">
            {first.map((finding) => (
              <Note key={finding.id} finding={finding} />
            ))}
          </div>
        )}
        <div className="overflow-x-auto">
          <table className="w-full border-collapse font-mono text-xs leading-5">
            <tbody>
              {file.rows.map((row, index) => {
                const notes = row.kind === 'del' || row.kind === 'hunk' ? [] : onFile.filter((one) => one.line === row.newLine && !placed.has(one));
                notes.forEach((one) => placed.add(one));
                return (
                  <Fragment key={index}>
                    <tr className={ROW[row.kind]}>
                      <td className="w-px px-2 text-right whitespace-nowrap text-muted-foreground select-none">{row.oldLine ?? ''}</td>
                      <td className="w-px px-2 text-right whitespace-nowrap text-muted-foreground select-none">{row.newLine ?? ''}</td>
                      <td className="px-2 break-all whitespace-pre-wrap">{row.text}</td>
                    </tr>
                    {notes.length > 0 && (
                      <tr>
                        <td colSpan={3} className="px-3">
                          {notes.map((finding) => (
                            <Note key={finding.id} finding={finding} />
                          ))}
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    );
  });
  const elsewhere = findings.filter((finding) => !placed.has(finding));
  return (
    <div className="flex flex-col gap-4">
      {parts}
      {files.length === 0 && <p className="text-sm text-muted-foreground">No changes against the base branch.</p>}
      {elsewhere.length > 0 && (
        <div className="flex flex-col gap-1">
          <div className="text-sm font-medium">Findings on files this diff does not change</div>
          {elsewhere.map((finding) => (
            <div key={finding.id}>
              <div className="font-mono text-xs text-muted-foreground">
                {finding.file}
                {finding.line ? `:${finding.line}` : ''}
              </div>
              <Note finding={finding} />
            </div>
          ))}
        </div>
      )}
      {diff.truncated && <p className="text-sm text-muted-foreground">The diff is cut here: it is longer than the page shows.</p>}
      {diff.untracked.length > 0 && <p className="text-sm text-muted-foreground">New files not committed yet: {diff.untracked.join(', ')}</p>}
    </div>
  );
}
