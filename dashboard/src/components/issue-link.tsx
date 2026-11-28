import type { Job } from '@/lib/api';
import { webUrl } from '@/lib/format';

/** "issue #41", linked to the issue on GitHub; "from the inbox" for a job with no issue. */
export function IssueLink({ job }: { job: Pick<Job, 'issueNumber' | 'issueUrl'> }) {
  if (job.issueNumber === null) return <>from the inbox</>;
  const url = job.issueUrl === null ? null : webUrl(job.issueUrl);
  if (url === null) return <>issue #{job.issueNumber}</>;
  return (
    <a href={url} target="_blank" rel="noreferrer" className="underline-offset-2 hover:text-foreground hover:underline">
      issue #{job.issueNumber}
    </a>
  );
}
