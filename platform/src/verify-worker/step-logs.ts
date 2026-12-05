import { and, eq, gt } from 'drizzle-orm';
import { z } from 'zod';
import { jobs, steps } from '@/db/verify-schema';
import { Instance } from '@/lib/contract';
import type { Db } from '@/server/ledger';
import { presign, type StoreCredentials } from './presign';

const PREVIEW_BYTES = 64 * 1024;
const RunId = z.uuid();

export function stepLogKey(jobId: string, leaseNo: number, step: string): string {
  return `evidence/${jobId}/${leaseNo}/${step}.log`;
}

/** Reads only a step of a finished job, from the final lease for that job. */
export async function readStepLog(
  db: Db,
  store: StoreCredentials,
  runId: string,
  step: string,
  download: boolean,
): Promise<Response> {
  if (!RunId.safeParse(runId).success || !Instance.safeParse(step).success) {
    return new Response(null, { status: 404 });
  }
  const [job] = await db
    .select({ id: jobs.id, leaseNo: jobs.leaseNo })
    .from(steps)
    .innerJoin(jobs, and(eq(jobs.id, steps.jobId), eq(jobs.runId, steps.runId)))
    .where(and(eq(steps.runId, runId), eq(steps.name, step), eq(jobs.status, 'done'), gt(jobs.leaseNo, 0)));
  if (!job) return new Response(null, { status: 404 });

  const key = stepLogKey(job.id, job.leaseNo, step);
  const range: Record<string, string> = download ? {} : { range: `bytes=-${PREVIEW_BYTES}` };
  const stored = await fetch(presign(store, 'GET', key, 60, range), {
    headers: range,
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  });
  if (stored.status !== 200 && (download || stored.status !== 206)) {
    await stored.body?.cancel();
    return new Response(null, { status: stored.status === 404 ? 404 : 502 });
  }
  const start = /^bytes (\d+)-/.exec(stored.headers.get('content-range') ?? '')?.[1];
  return new Response(stored.body, {
    headers: start && start !== '0' ? { 'x-log-preview': 'tail' } : {},
  });
}
