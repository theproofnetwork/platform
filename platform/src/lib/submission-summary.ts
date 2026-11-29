/**
 * What a market that stopped trading is waiting for, in words, from the
 * submissions the viewer can see (`GET /markets/{id}/submissions`). Closed
 * markets used to say only that submissions "are still being verified", also
 * when none had been made (issue #48, LD-03/LD-04). Since issue #144 a
 * submission is public only once it passes, so an empty list doesn't mean that
 * none was made: only the viewer's own and, for admins, every one are listed.
 */
import { clock, day } from './format';

export type SubmissionStatus =
  'snapshotting' | 'queued' | 'verifying' | 'passed' | 'rejected' | 'couldnt_finish' | 'stalled';

const PENDING: readonly SubmissionStatus[] = ['snapshotting', 'queued', 'verifying', 'stalled'];

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;

/** What every viewer is told: it says nothing about submissions they can't see. */
export const UNSEEN =
  'It resolves YES if a submission made by then passes, and NO once all of them are checked. Submissions are shown once they pass.';

export function submissionSummary(statuses: readonly SubmissionStatus[]): string {
  if (statuses.includes('passed')) return 'A submission passed: the market resolves YES shortly.';
  const pending = statuses.filter((s) => PENDING.includes(s)).length;
  const failed = statuses.length - pending;
  if (pending === 0) return UNSEEN;
  return `Verifying ${count(pending, 'submission')}${failed ? `; ${failed} did not pass` : ''}.`;
}

/**
 * A closed market held by a submission that couldn't finish (issue #85): the market doesn't resolve NO
 * until `until` (`Market.resubmitUntil`), and the code may be submitted again until then.
 */
export function resubmitNote(until: string | Date): string {
  return `Waiting: a submission couldn’t be checked; it can be submitted again until ${day(until)}, ${clock(until)} UTC.`;
}
