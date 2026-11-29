import { ToneBadge } from '@/components/status-badge';
import type { Interview } from '@/lib/api';

/**
 * Where an interview is, in a word or two, with the tone the rest of the dashboard uses. While
 * interviews are off (`off`), one that would need the interviewer next says so; a checked TRD can
 * still be filed.
 */
export function InterviewStatus({ interview, off = false }: { interview: Interview; off?: boolean }) {
  if (interview.stranded) return <ToneBadge tone="bad">Cannot continue</ToneBadge>;
  const filable = interview.status === 'waiting' && interview.step === 'review';
  if (off && !filable && (interview.status === 'working' || interview.status === 'waiting' || interview.status === 'failed')) {
    return <ToneBadge tone="idle">Interviews off</ToneBadge>;
  }
  switch (interview.status) {
    case 'working':
      return (
        <ToneBadge tone="idle" working>
          {interview.step === 'check' ? 'Checking' : 'Interviewer writing'}
        </ToneBadge>
      );
    case 'waiting':
      return <ToneBadge tone="warn">{interview.step === 'review' ? 'Ready to file' : 'Your turn'}</ToneBadge>;
    case 'failed':
      return <ToneBadge tone="bad">Turn failed</ToneBadge>;
    case 'filing':
      return (
        <ToneBadge tone="idle" working>
          Filing
        </ToneBadge>
      );
    case 'filed':
      return <ToneBadge tone="good">Filed</ToneBadge>;
  }
}

/** Something new or a change to existing code, as the person chose it. */
export function flowName(flow: Interview['flow']): string {
  return flow === 'greenfield' ? 'Something new' : 'A change';
}
