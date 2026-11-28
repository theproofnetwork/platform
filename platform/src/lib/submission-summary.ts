/**
 * What a market that stopped trading is waiting for, in words, from its
 * submissions (`GET /markets/{id}/submissions`). Closed markets used to say only
 * that submissions "are still being verified", also when none had been made
 * (issue #48, LD-03/LD-04).
 */
import { clock, day } from './format';

export type SubmissionStatus =
  'snapshotting' | 'queued' | 'verifying' | 'passed' | 'rejected' | 'couldnt_finish' | 'stalled';

const PENDING: readonly SubmissionStatus[] = ['snapshotting', 'queued', 'verifying', 'stalled'];

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;

export function submissionSummary(statuses: readonly SubmissionStatus[]): string {
  if (statuses.length === 0) return 'No submission was received by the due date.';
  if (statuses.includes('passed')) return 'A submission passed: the market resolves YES shortly.';
  const pending = statuses.filter((s) => PENDING.includes(s)).length;
  const failed = statuses.length - pending;
  if (pending === 0) return `${count(failed, 'submission')}, none passed.`;
  return `Verifying ${count(pending, 'submission')}${failed ? `; ${failed} did not pass` : ''}.`;
}

/**
 * A closed market held by a submission that couldn't finish (issue #85): the market doesn't resolve NO
 * until `until` (`Market.resubmitUntil`), and the code may be submitted again until then.
 */
export function resubmitNote(until: string | Date): string {
  return `Waiting: a submission couldn’t be checked; it can be submitted again until ${day(until)}, ${clock(until)} UTC.`;
}

/** What a market's page says while trading is paused for a check (issue #86, `Market.frozen`). */
export const FROZEN_NOTE = 'Trading is paused while a proof is checked.';
