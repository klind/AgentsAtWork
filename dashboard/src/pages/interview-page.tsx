import { RotateCcw, Send, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { PageHeader } from '@/components/app-shell';
import { ActionButton } from '@/components/confirm-button';
import { InterviewStatus, flowName } from '@/components/interview-status';
import { Notice } from '@/components/notice';
import { FactBadge } from '@/components/status-badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@/components/ui/card';
import { Textarea } from '@/components/ui/textarea';
import { usePoll } from '@/hooks/use-poll';
import { interviewPath, post, postJson, type InterviewDetail, type InterviewMessage } from '@/lib/api';
import { money, time, tokens } from '@/lib/format';
import { cn } from 'cn';
import { sentence, who } from './interviews-page';

/**
 * One interview (DESIGN.md section 14, item 122): the chat with the interviewer and the check, the
 * TRD as it stands, and, once the check has passed, the "File the issue" button with the two
 * choices for the pipeline (decision (i)). Refreshed every two seconds.
 */
export function InterviewPage() {
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const { data, error, refresh } = usePoll<InterviewDetail>(interviewPath(id), 2000);
  const [refusal, setRefusal] = useState<string | null>(null);
  const interview = data?.interview;

  return (
    <>
      <PageHeader>
        <Link to="/interviews" className="text-muted-foreground hover:text-foreground">
          Interviews
        </Link>
        <span className="text-muted-foreground">/</span>
        <span className="truncate font-medium">{interview?.prdName ?? id}</span>
      </PageHeader>
      <div className="flex flex-col gap-4 p-4 md:p-6">
        {error && <Notice tone="bad">Cannot read the interview: {error}</Notice>}
        {refusal && (
          <Notice tone="bad" onClose={() => setRefusal(null)}>
            <span className="whitespace-pre-wrap">{refusal}</span>
          </Notice>
        )}
        {data?.off && interview?.status !== 'filed' && <Notice tone="warn">{sentence(data.off)} Until then this interview can be read, filed once its TRD has passed the check, or deleted.</Notice>}
        {interview?.stranded && (
          <Notice tone="bad">The runtime that held this interview has been gone too long, and its agent session was on that machine, so it cannot continue. Start a new interview.</Notice>
        )}
        {interview?.status === 'failed' && !interview.stranded && !data?.off && (
          <Notice tone="bad">
            <div className="flex flex-wrap items-center gap-3">
              <span className="min-w-0 flex-1 whitespace-pre-wrap">The last turn failed: {interview.error}</span>
              <ActionButton
                label="Try again"
                variant="outline"
                icon={<RotateCcw />}
                run={() => post(`${interviewPath(id)}/retry`)}
                done={(answer) => {
                  setRefusal(answer);
                  refresh();
                }}
              />
            </div>
          </Notice>
        )}

        {interview && (
          <div className="flex flex-wrap items-center gap-2">
            <InterviewStatus interview={interview} off={data?.off != null} />
            <FactBadge>{interview.repo}</FactBadge>
            <FactBadge>{flowName(interview.flow)}</FactBadge>
            <span className="text-sm text-muted-foreground">
              for {who(interview)} · {money(interview.spend.costUsd)}, {tokens(interview.spend.tokens)} · started {time(interview.createdAt)}
            </span>
            {interview.status !== 'filed' && interview.status !== 'filing' && (
              <div className="ml-auto">
                <ActionButton
                  label="Delete"
                  variant="outline"
                  icon={<Trash2 />}
                  run={() => post(`${interviewPath(id)}/delete`)}
                  done={(answer) => {
                    if (answer === null) navigate('/interviews');
                    else setRefusal(answer);
                  }}
                  confirm={{ title: `Delete the interview on ${interview.prdName}?`, text: 'The PRD and the whole conversation are removed for good. Only what it spent is kept, for the People page.', action: 'Delete it', destructive: true }}
                />
              </div>
            )}
          </div>
        )}

        {data && (
          <div className="grid gap-4 xl:grid-cols-2">
            <Chat data={data} refresh={refresh} refuse={setRefusal} />
            <div className="flex min-w-0 flex-col gap-4">
              <Filing data={data} refresh={refresh} refuse={setRefusal} />
              <Document title="TRD" description={data.interview.trd === null ? 'The interviewer writes it once the interview is done.' : 'As the interviewer last wrote it. Ask in the chat for any change.'} text={data.interview.trd} />
              <Document title="PRD" description={`${data.interview.prdName}, as uploaded.`} text={data.interview.prd} />
            </div>
          </div>
        )}
      </div>
    </>
  );
}

/** Who wrote a message. The person's by their name, since whoever has the token may be reading (decision (j)). */
function authorOf(message: InterviewMessage, interview: InterviewDetail['interview']): string {
  if (message.author === 'person') return who(interview);
  return { interviewer: 'Interviewer', check: 'Check against the PRD', runtime: 'AgentsAtWork' }[message.author];
}

/** The conversation, and the box to answer in while the interview waits for the person. */
function Chat({ data, refresh, refuse }: { data: InterviewDetail; refresh: () => void; refuse: (why: string | null) => void }) {
  const { interview, messages } = data;
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const end = useRef<HTMLDivElement>(null);
  const count = messages.length;
  // In braces: a browser's scrollIntoView may answer a promise, which React would call as the cleanup.
  useEffect(() => {
    void end.current?.scrollIntoView({ block: 'nearest' });
  }, [count]);

  const open = interview.status === 'waiting' && !interview.stranded && data.off === null;
  const send = async () => {
    if (!open || text.trim() === '') return;
    setBusy(true);
    try {
      const answer = await postJson(`${interviewPath(interview.id)}/messages`, { text });
      if (answer.ok) {
        setText('');
        refuse(null);
      } else refuse(answer.why);
      refresh();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className="min-w-0 gap-0 py-0">
      <CardHeader className="border-b py-4">
        <CardTitle>Conversation</CardTitle>
        <CardDescription>{hint(interview)}</CardDescription>
      </CardHeader>
      <CardContent className="flex max-h-[70vh] flex-col gap-3 overflow-y-auto py-4">
        {messages.map((message) => (
          <div key={message.seq} className={cn('flex flex-col gap-1', message.author === 'person' && 'items-end')}>
            <span className="text-xs text-muted-foreground">
              {authorOf(message, interview)} · {time(message.at)}
            </span>
            <div
              className={cn(
                'max-w-[90%] rounded-lg border px-3 py-2 text-sm whitespace-pre-wrap break-words',
                message.author === 'person' ? 'border-primary/30 bg-primary/10' : message.author === 'runtime' ? 'border-status-warn/40 bg-status-warn/10' : 'bg-muted/50',
              )}
            >
              {message.text}
            </div>
          </div>
        ))}
        {messages.length === 0 && <p className="text-sm text-muted-foreground">The interviewer is reading the PRD. Its first message shows here.</p>}
        <div ref={end} />
      </CardContent>
      {interview.status !== 'filed' && (
        <CardFooter className="flex flex-col items-stretch gap-2 border-t py-4">
          <Textarea
            value={text}
            disabled={!open || busy}
            placeholder={open ? 'Your answer. Ctrl+Enter sends it.' : 'Wait for the next message.'}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) void send();
            }}
          />
          <div className="flex justify-end">
            <Button onClick={() => void send()} disabled={!open || busy || text.trim() === ''}>
              <Send />
              Send
            </Button>
          </div>
        </CardFooter>
      )}
    </Card>
  );
}

function hint(interview: InterviewDetail['interview']): string {
  if (interview.status === 'filed') return 'Filed. The interview is kept as the record of where the TRD came from.';
  if (interview.status === 'working') return interview.step === 'check' ? 'The check is reading the TRD against the PRD.' : 'The interviewer is writing.';
  if (interview.status === 'waiting') return interview.step === 'review' ? 'The TRD passed the check. File it, or ask for a change.' : 'Your turn.';
  if (interview.status === 'filing') return 'Filing the issue.';
  return 'The last turn failed.';
}

/** The two choices for the pipeline and the button, once the check has passed; the issue once filed. */
function Filing({ data, refresh, refuse }: { data: InterviewDetail; refresh: () => void; refuse: (why: string | null) => void }) {
  const { interview } = data;
  const [autoMerge, setAutoMerge] = useState(false);
  const [approval, setApproval] = useState(false);
  const [busy, setBusy] = useState(false);

  if (interview.status === 'filed') {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Filed</CardTitle>
          <CardDescription>
            As{' '}
            <a href={interview.issueUrl ?? '#'} target="_blank" rel="noreferrer" className="text-link hover:underline">
              {interview.repo}#{interview.issueNumber}
            </a>{' '}
            on {time(interview.filedAt)}, {interview.autoMerge ? 'merged by the pipeline' : 'merged by a person'}, {interview.approval === 'required' ? 'with approval before the first push' : 'with no approval before the first push'}.
          </CardDescription>
        </CardHeader>
      </Card>
    );
  }
  if (interview.step !== 'review') return null;
  const ready = interview.status === 'waiting' && !busy;
  const file = async () => {
    setBusy(true);
    try {
      const answer = await postJson(`${interviewPath(interview.id)}/file`, { autoMerge, approval: approval ? 'required' : 'not_required' });
      refuse(answer.ok ? null : answer.why);
      refresh();
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card>
      <CardHeader>
        <CardTitle>File the issue</CardTitle>
        <CardDescription>The TRD becomes a GitHub issue assigned to the coder, and the job runs on {who(interview)}'s agent logins.</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-2 text-sm">
        <label className="flex items-start gap-2">
          <input type="checkbox" className="mt-1" checked={autoMerge} onChange={(event) => setAutoMerge(event.target.checked)} />
          <span>Let the pipeline merge the pull request itself once its checks and review pass. Off: a person merges it.</span>
        </label>
        <label className="flex items-start gap-2">
          <input type="checkbox" className="mt-1" checked={approval} onChange={(event) => setApproval(event.target.checked)} />
          <span>A person approves the work before the first push. A repository that asks for approval gets it either way.</span>
        </label>
      </CardContent>
      <CardFooter>
        <Button onClick={() => void file()} disabled={!ready}>
          File the issue
        </Button>
      </CardFooter>
    </Card>
  );
}

function Document({ title, description, text }: { title: string; description: string; text: string | null }) {
  return (
    <Card className="min-w-0 gap-0 py-0">
      <details>
        <summary className="cursor-pointer list-none border-b px-6 py-4">
          <div className="font-semibold">{title}</div>
          <div className="text-sm text-muted-foreground">{description}</div>
        </summary>
        <pre className="max-h-[60vh] overflow-auto px-6 py-4 font-mono text-xs whitespace-pre-wrap">{text ?? 'Not written yet.'}</pre>
      </details>
    </Card>
  );
}
