import { and, asc, eq, inArray, isNull } from 'drizzle-orm';
import { submissions, verificationEvidence } from '@/db/schema';
import { jobs, outbox, type Job } from '@/db/verify-schema';
import type { Verdict } from '@/lib/contract/verdict';
import type { RunResult } from '@/lib/runner';
import type { Db } from '../ledger';
import type { Alarms } from '../verification/alarms';
import { afterVerdict } from '../verification/outcome';
import { evidenceUrl } from '../verification/service';
import type { JobResult } from './queue';
import { findSubmission, submissionOf } from './submission';

/** What the verification Worker stores for a job that ran. */
export interface RanResult extends Verdict {
  /** Step to the sha256 of its log. */
  logs: Record<string, string>;
}

/**
 * Acts on what ended in the compute queue: the verdict and its evidence in
 * one transaction, then the markets it decides. Each event is marked only
 * when all of that is done, and every step can be repeated, so a crash in
 * between loses nothing. Returns how many events were handled.
 */
export async function processOutbox(database: Db, alarms: Alarms, limit = 100): Promise<number> {
  const open = await database
    .select({ event: outbox, job: jobs })
    .from(outbox)
    .innerJoin(jobs, eq(jobs.id, outbox.jobId))
    .where(isNull(outbox.processedAt))
    .orderBy(asc(outbox.id))
    .limit(limit);
  let handled = 0;
  for (const { event, job } of open) {
    try {
      await handle(event.kind, job, database, alarms);
      await database.update(outbox).set({ processedAt: new Date() }).where(eq(outbox.id, event.id));
      handled++;
    } catch (err) {
      // One bad event never holds up the others; it is tried again next time.
      console.error(
        JSON.stringify({ level: 'error', msg: 'outbox event failed', id: String(event.id), error: String(err) }),
      );
    }
  }
  return handled;
}

async function handle(kind: string, job: Job, database: Db, alarms: Alarms): Promise<void> {
  const id = submissionOf(job.subject);
  if (!id) return;
  if (kind === 'job.stalled') {
    const [row] = await database
      .update(submissions)
      .set({ status: 'stalled', stalledReason: 'retries_exhausted' })
      .where(and(eq(submissions.id, id), inArray(submissions.status, ['queued', 'verifying'])))
      .returning();
    if (row) {
      const message = `${job.failures} failures on our side`;
      await alarms.raise({ kind: 'retries_exhausted', submissionId: id, message });
    }
    return;
  }
  const decided = await record(id, job, database);
  if (decided) await afterVerdict(decided, database);
}

async function record(id: string, job: Job, database: Db) {
  const { verdict, logs } = outcomeOf(job);
  const decidedAt = job.endedAt ?? new Date();
  const micro = job.chargedFreeMicro + job.chargedPaidMicro;
  const run: RunResult = {
    ...verdict,
    hashes: {},
    versions: {},
    logs,
    machineId: job.nodeId ?? 'none',
    durationMs: job.startedAt ? Math.max(0, decidedAt.getTime() - job.startedAt.getTime()) : 0,
    costCents: Number((micro + 9_999n) / 10_000n),
    rerun: '',
  };
  return database.transaction(async (tx) => {
    const [row] = await tx
      .update(submissions)
      .set({
        status: verdict.verdict,
        reason: verdict.reason,
        message: verdict.message.slice(0, 20_000),
        evidenceUrl: evidenceUrl(id),
        decidedAt,
      })
      .where(and(eq(submissions.id, id), inArray(submissions.status, ['queued', 'verifying', 'stalled'])))
      .returning();
    // Already recorded by an earlier try: carry on with what it decides.
    if (!row) return findSubmission(id, tx);
    await tx.insert(verificationEvidence).values({ submissionId: id, ...verdict, runs: [run], decidedAt });
    return row;
  });
}

function outcomeOf(job: Job): { verdict: Verdict; logs: Record<string, string> } {
  const result = job.result as JobResult | null;
  if (result?.outcome === 'ran') {
    const { verdict, reason, message, logs } = result.result as RanResult;
    return { verdict: { verdict, reason, message }, logs };
  }
  if (result?.outcome === 'quota_exhausted') {
    const message = 'The verification quota was used up before the run ended.';
    return { verdict: { verdict: 'couldnt_finish', reason: 'quota_exhausted', message }, logs: {} };
  }
  throw new Error(`job ${job.id} ended without a result`);
}
