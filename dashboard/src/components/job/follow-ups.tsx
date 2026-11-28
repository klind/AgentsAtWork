import { useState } from 'react';
import { ActionButton } from '@/components/confirm-button';
import { FactBadge } from '@/components/status-badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Textarea } from '@/components/ui/textarea';
import { jobPath, post, type Finding, type Job } from '@/lib/api';
import { time, webUrl } from '@/lib/format';

const MAX_NOTE = 4000;

/**
 * The findings nobody fixed, once the job merged (decided 2026-11-21): each filed as an issue that
 * starts a job, with an optional note, or dismissed. A note being written stays through the
 * page's refreshes, since each row keeps its own state.
 */
export function FollowUps({ job, findings, done }: { job: Job; findings: Finding[]; done: (refusal: string | null) => void }) {
  const unfixed = job.state === 'Merged' ? findings.filter((finding) => finding.status === 'open' || finding.answer === 'declined') : [];
  if (unfixed.length === 0) return null;
  const waiting = unfixed.filter((finding) => !finding.followUp || finding.followUp.decision === 'filing').length;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Findings nobody fixed</CardTitle>
        <CardDescription>
          {waiting === 0 ? 'Each one is decided.' : `${waiting} of ${unfixed.length} wait for a decision. Filing one starts a job that fixes it; dismissing one says it is not worth it.`}
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col divide-y">
        {unfixed.map((finding) => (
          <FollowUpRow key={finding.id} job={job} finding={finding} done={done} />
        ))}
      </CardContent>
    </Card>
  );
}

function FollowUpRow({ job, finding, done }: { job: Job; finding: Finding; done: (refusal: string | null) => void }) {
  const [note, setNote] = useState('');
  const where = finding.line === null ? finding.file : `${finding.file}:${finding.line}`;
  const path = `${jobPath(job.id)}/findings/${encodeURIComponent(finding.id)}`;
  const decision = finding.followUp;
  const said = (refusal: string | null, label: string) => done(refusal === null ? null : `${label} ${finding.id}: ${refusal}`);
  return (
    <div className="flex flex-col gap-2 py-4 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-center gap-2">
        <FactBadge>{finding.severity}</FactBadge>
        <span className="font-medium">{finding.title}</span>
        <span className="font-mono text-xs text-muted-foreground">
          {where} · {finding.id}
        </span>
      </div>
      <details className="text-sm">
        <summary className="cursor-pointer text-muted-foreground">
          {finding.answer === 'declined' ? `Declined by the engineer: ${finding.answerReason ?? ''}` : 'Left open: below the severity the engineer fixes'}
        </summary>
        <p className="mt-2 whitespace-pre-wrap">{finding.detail}</p>
      </details>
      {decision?.decision === 'filed' && (
        <p className="text-sm text-muted-foreground">
          Filed {time(decision.at)} as{' '}
          {webUrl(decision.url) ? (
            <a className="text-primary hover:underline" href={webUrl(decision.url)!} rel="noreferrer" target="_blank">
              issue #{decision.issue}
            </a>
          ) : (
            `issue #${decision.issue}`
          )}
        </p>
      )}
      {decision?.decision === 'dismissed' && (
        <div className="flex items-center gap-3 text-sm text-muted-foreground">
          Dismissed {time(decision.at)}.
          <ActionButton label="Bring back" variant="outline" run={() => post(`${path}/undismiss`)} done={(refusal) => said(refusal, 'Bring back')} />
        </div>
      )}
      {decision?.decision === 'filing' && <p className="text-sm text-muted-foreground">Being filed since {time(decision.at)}.</p>}
      {!decision && (
        <div className="flex flex-col gap-2">
          <Textarea rows={2} maxLength={MAX_NOTE} value={note} onChange={(event) => setNote(event.target.value)} placeholder="Optional note for the job, such as what to leave alone" />
          <div className="flex gap-2">
            <ActionButton
              label="File and start as job"
              run={() => post(`${path}/file`, { note })}
              done={(refusal) => said(refusal, 'File')}
              confirm={{ title: `File ${finding.id}?`, text: 'It becomes an issue assigned to the coder. A job starts on it, and spends money.', action: 'File and start' }}
            />
            <ActionButton label="Dismiss" variant="outline" run={() => post(`${path}/dismiss`)} done={(refusal) => said(refusal, 'Dismiss')} />
          </div>
        </div>
      )}
    </div>
  );
}
