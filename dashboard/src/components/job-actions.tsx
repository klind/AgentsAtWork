import { Check, Play, X } from 'lucide-react';
import { ActionButton } from '@/components/confirm-button';
import { jobPath, post, type Job } from '@/lib/api';
import { isEnded } from '@/lib/states';

/**
 * What a person can do to a job: approve or decline one that waits before its first push, resume
 * one that is parked, cancel one that has not ended. The state machine decides whether it applies;
 * a refusal comes back in the runtime's words.
 */
export function JobActions({ job, done, size = 'sm' }: { job: Job; done: (refusal: string | null, label: string) => void; size?: 'default' | 'sm' }) {
  const act = (action: string) => () => post(`${jobPath(job.id)}/${action}`);
  return (
    <div className="flex items-center gap-2">
      {!isEnded(job.state) && (
        <ActionButton
          label="Cancel"
          variant="outline"
          size={size}
          run={act('cancel')}
          done={(refusal) => done(refusal, 'Cancel')}
          confirm={{ title: `Cancel ${job.name}?`, text: 'A running session is stopped at once. A cancelled job cannot be resumed.', action: 'Cancel the job', destructive: true }}
        />
      )}
      {job.state === 'AwaitingApproval' && (
        <>
          <ActionButton
            label="Decline"
            variant="outline"
            size={size}
            icon={<X />}
            run={act('decline')}
            done={(refusal) => done(refusal, 'Decline')}
            confirm={{ title: `Decline ${job.name}?`, text: 'The job ends, and its branch stays on this machine only.', action: 'Decline', destructive: true }}
          />
          <ActionButton label="Approve" size={size} icon={<Check />} run={act('approve')} done={(refusal) => done(refusal, 'Approve')} />
        </>
      )}
      {job.state === 'NeedsHuman' && <ActionButton label="Resume" size={size} icon={<Play />} run={act('resume')} done={(refusal) => done(refusal, 'Resume')} />}
    </div>
  );
}
