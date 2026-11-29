import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { submissions, verificationEvidence } from '@/db/schema';
import { jobs, outbox, runs, steps, type Run } from '@/db/verify-schema';
import type { Verdict } from '@/lib/contract/verdict';
import type { RunResult } from '@/lib/runner';
import type { Db } from '../ledger';
import type { Alarms } from '../verification/alarms';
import { afterVerdict, evidenceUrl } from '../verification/outcome';
import { settlePendingMarkets } from '../pending-markets';
import { checkOf } from './challenge';
import { findSubmission, submissionOf } from './submission';

/**
 * Acts on what ended in the compute queue: the verdict and its evidence in
 * one transaction, then the markets it decides. Each event is marked only
 * when all of that is done, and every step can be repeated, so a crash in
 * between loses nothing. Returns how many events were handled.
 */
/** After so many failures of one event, operators hear of it. */
export const STUCK_TRIES = 10;

export async function processOutbox(database: Db, alarms: Alarms, limit = 100): Promise<number> {
  const open = await database
    .select({ event: outbox, run: runs })
    .from(outbox)
    .leftJoin(runs, eq(runs.id, outbox.runId))
    .where(isNull(outbox.processedAt))
    .orderBy(asc(outbox.tries), asc(outbox.id))
    .limit(limit);
  let handled = 0;
  for (const { event, run } of open) {
    try {
      await handle(event.kind, run, database, alarms);
      await database.update(outbox).set({ processedAt: new Date() }).where(eq(outbox.id, event.id));
      handled++;
    } catch (err) {
      // One bad event never holds up the others; it is tried again next time, after them. Counted
      // in the database: the cron and a verdict can handle the same event at once.
      const [counted] = await database
        .update(outbox)
        .set({ tries: sql`${outbox.tries} + 1` })
        .where(eq(outbox.id, event.id))
        .returning({ tries: outbox.tries });
      if (counted?.tries === STUCK_TRIES) {
        const message = `An event (${event.kind}, ${String(event.id)}) failed ${STUCK_TRIES} times and is still tried.`;
        await alarms.raise({ kind: 'outbox_stuck', message }).catch(() => {});
      }
      console.error(
        JSON.stringify({ level: 'error', msg: 'outbox event failed', id: String(event.id), error: String(err) }),
      );
    }
  }
  return handled;
}

async function handle(kind: string, run: Run | null, database: Db, alarms: Alarms): Promise<void> {
  if (kind === 'spend.half') {
    await alarms.raise({ kind: 'half_of_cap_spent', message: 'Half of this month’s cloud budget is spent.' });
  }
  if (kind === 'image.bad') {
    await alarms.raise({
      kind: 'bad_image_copy',
      message: 'A copy of an image was not the image. A fetch node may be lying.',
    });
  }
  if (kind === 'node.failing') {
    await alarms.raise({ kind: 'node_failing', message: 'A node failed several jobs in a row and gets none for now.' });
  }
  if (kind === 'queue.stuck') {
    await alarms.raise({ kind: 'queue_stuck', message: 'Work has waited for 15 minutes, and no machine asks for it.' });
  }
  if (!run) return;
  const checked = checkOf(run.subject);
  // A check ended: the markets asked for meanwhile open or fail (issue #72).
  if (checked) await settlePendingMarkets(checked, database);
  const id = submissionOf(run.subject);
  if (!id) return;
  if (kind === 'run.stalled') {
    const [row] = await database
      .update(submissions)
      .set({ status: 'stalled', stalledReason: 'retries_exhausted' })
      .where(and(eq(submissions.id, id), inArray(submissions.status, ['queued', 'verifying'])))
      .returning();
    if (row) {
      const message = 'too many failures on our side';
      await alarms.raise({ kind: 'retries_exhausted', submissionId: id, message });
    }
    return;
  }
  const decided = await record(id, run, database);
  if (decided) await afterVerdict(decided, database, alarms);
}

async function record(id: string, run: Run, database: Db) {
  const verdict = outcomeOf(run);
  const decidedAt = run.endedAt ?? new Date();
  const made = await database.select().from(jobs).where(eq(jobs.runId, run.id)).orderBy(asc(jobs.seq));
  const reports = await database.select().from(steps).where(eq(steps.runId, run.id));
  const evidence = new Set(run.payload.manifest.entrypoints[run.entrypoint]?.evidence ?? []);
  const micro = made.reduce((sum, j) => sum + j.chargedFreeMicro + j.chargedPaidMicro, 0n);
  const started = made.flatMap((j) => j.startedAt?.getTime() ?? []);
  const result: RunResult = {
    ...verdict,
    // The outputs that stay, under `evidence/runs/<run>/<output>.<hash>`.
    hashes: Object.fromEntries(
      reports.flatMap((s) =>
        (s.report?.outputs ?? [])
          .map((o) => [`${s.name}.${o.name}`, o.sha256] as const)
          .filter(([ref]) => evidence.has(ref.replace(/-[0-9]+\./, '.'))),
      ),
    ),
    versions: {},
    logs: Object.fromEntries(reports.flatMap((s) => (s.report?.log ? [[`${s.name}.log`, s.report.log.sha256]] : []))),
    machineId: [...new Set(made.flatMap((j) => j.nodeId ?? []))].join(',') || 'none',
    durationMs: started.length > 0 ? Math.max(0, decidedAt.getTime() - Math.min(...started)) : 0,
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
    await tx.insert(verificationEvidence).values({ submissionId: id, ...verdict, runs: [result], decidedAt });
    return row;
  });
}

function outcomeOf({ id, result }: Run): Verdict {
  if (result?.outcome === 'ran') return { verdict: result.verdict, reason: result.reason, message: result.message };
  if (result?.outcome === 'quota_exhausted') {
    const message = 'The verification quota was used up before the run ended.';
    return { verdict: 'couldnt_finish', reason: 'quota_exhausted', message };
  }
  throw new Error(`run ${id} ended without a result`);
}
