import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { and, eq, gt, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { jobs, nodes, type Job } from '@/db/verify-schema';
import { LogUpload, Manifest, Report, type Lease } from '@/lib/contract';
import { decide } from '@/lib/contract/verdict';
import type { RanResult } from '@/server/compute/outbox';
import { complete, failed, heartbeat, lease, type QueueOptions } from '@/server/compute/queue';
import type { JobPayload } from '@/server/compute/submission';
import type { Db } from '@/server/ledger';
import { presign, type StoreCredentials } from './presign';

/**
 * The routes nodes call. A node proves itself with its own token to lease,
 * and with a token made for that one lease after that. It reports what
 * happened; the verdict is decided here (`lib/contract/verdict.ts`).
 *
 *   POST /v1/lease                 204, or a Lease
 *   POST /v1/jobs/{id}/heartbeat   { paidForMs }, or 409: stop now
 *   POST /v1/jobs/{id}/logs        where to upload logs
 *   POST /v1/jobs/{id}/report      the run ended
 *   POST /v1/jobs/{id}/failed      the node couldn't run it
 */
export interface Deps {
  db: Db;
  /** Signs lease tokens. */
  secret: string;
  store: StoreCredentials;
  queue?: Pick<QueueOptions, 'platformCapMicro'>;
  now?: () => Date;
}

const MAX_BODY_BYTES = 1_000_000;
/** Long enough for any input, short enough to be useless later. */
const URL_SECONDS = 900;

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}

export async function handle(req: Request, deps: Deps): Promise<Response> {
  try {
    const { pathname } = new URL(req.url);
    if (pathname === '/healthz' && req.method === 'GET') return json({ status: 'ok' });
    if (req.method !== 'POST') throw new HttpError(404, 'not_found');
    if (pathname === '/v1/lease') return await takeLease(req, deps);
    const match = /^\/v1\/jobs\/([0-9a-f-]{36})\/(heartbeat|logs|report|failed)$/.exec(pathname);
    if (!match) throw new HttpError(404, 'not_found');
    return await onJob(req, deps, match[1], match[2]);
  } catch (err) {
    if (err instanceof HttpError) return json({ error: { code: err.code } }, err.status);
    console.error(JSON.stringify({ level: 'error', msg: 'request failed', error: String(err) }));
    return json({ error: { code: 'internal' } }, 500);
  }
}

async function takeLease(req: Request, deps: Deps): Promise<Response> {
  const now = deps.now?.() ?? new Date();
  const [node] = await deps.db
    .update(nodes)
    .set({ lastSeenAt: now })
    .where(and(eq(nodes.tokenSha256, sha256(bearer(req))), gt(nodes.expiresAt, now), isNull(nodes.revokedAt)))
    .returning({ id: nodes.id });
  if (!node) throw new HttpError(401, 'unauthorized');

  const job = await lease(deps.db, node.id, { ...deps.queue, now });
  if (!job) return new Response(null, { status: 204 });
  const payload = job.payload as JobPayload;
  const manifest = Manifest.safeParse(payload.manifest);
  if (!manifest.success || !manifest.data.inputs.every((i) => payload.inputs[i]) || !job.paidUntil) {
    await failed(deps.db, job.id, job.leaseNo, { now });
    console.error(JSON.stringify({ level: 'error', msg: 'job cannot be leased', job: job.id }));
    return new Response(null, { status: 204 });
  }
  const body: Lease = {
    jobId: job.id,
    leaseNo: job.leaseNo,
    token: leaseToken(deps.secret, job.id, job.leaseNo),
    paidForMs: job.paidUntil.getTime() - now.getTime(),
    manifest: manifest.data,
    params: payload.params,
    inputs: Object.fromEntries(
      manifest.data.inputs.map((name) => {
        const { key, sha256: hash } = payload.inputs[name];
        return [name, { url: presign(deps.store, 'GET', key, URL_SECONDS, {}, now), sha256: hash }];
      }),
    ),
  };
  return json(body);
}

const LeaseNo = z.number().int().min(1);

async function onJob(req: Request, deps: Deps, jobId: string, action: string): Promise<Response> {
  const now = deps.now?.() ?? new Date();
  const token = bearer(req);
  const body = await readJson(req);
  const leaseNo = LeaseNo.safeParse((body as { leaseNo?: unknown } | null)?.leaseNo);
  if (!leaseNo.success) throw new HttpError(400, 'invalid_body');
  if (!same(token, leaseToken(deps.secret, jobId, leaseNo.data))) throw new HttpError(401, 'unauthorized');
  const options = { now };

  if (action === 'heartbeat') {
    const until = await heartbeat(deps.db, jobId, leaseNo.data, options);
    if (!until) throw new HttpError(409, 'lease_lost');
    return json({ paidForMs: until.getTime() - now.getTime() });
  }
  if (action === 'failed') {
    if (!(await failed(deps.db, jobId, leaseNo.data, options))) throw new HttpError(409, 'lease_lost');
    return json({});
  }
  const job = await heldJob(deps.db, jobId, leaseNo.data, now);
  const manifest = Manifest.parse((job.payload as JobPayload).manifest);

  if (action === 'logs') {
    const parsed = z.object({ logs: z.array(LogUpload).max(32) }).safeParse(body);
    if (!parsed.success) throw new HttpError(400, 'invalid_body');
    const uploads = parsed.data.logs.map((log) => {
      if (!manifest.steps.some((s) => s.name === log.step)) throw new HttpError(400, 'invalid_body');
      const headers = {
        'content-length': String(log.bytes),
        'if-none-match': '*',
        'x-amz-checksum-sha256': Buffer.from(log.sha256, 'hex').toString('base64'),
      };
      const key = `evidence/${jobId}/${leaseNo.data}/${log.step}.log`;
      return { step: log.step, url: presign(deps.store, 'PUT', key, URL_SECONDS, headers, now), headers };
    });
    return json({ uploads });
  }

  const report = Report.safeParse((body as { report?: unknown }).report);
  if (!report.success) throw new HttpError(400, 'invalid_body');
  const decision = decide(manifest, report.data);
  if (decision.verdict === 'infrastructure') {
    console.error(JSON.stringify({ level: 'error', msg: 'run failed', job: jobId, why: decision.message }));
    if (!(await failed(deps.db, jobId, leaseNo.data, options))) throw new HttpError(409, 'lease_lost');
    return json({});
  }
  const result: RanResult = {
    ...decision,
    logs: Object.fromEntries(report.data.steps.flatMap((s) => (s.log ? [[`${s.step}.log`, s.log.sha256]] : []))),
  };
  if (!(await complete(deps.db, jobId, leaseNo.data, result, options))) throw new HttpError(409, 'lease_lost');
  return json({});
}

async function heldJob(db: Db, id: string, leaseNo: number, now: Date): Promise<Job> {
  const [job] = await db.select().from(jobs).where(eq(jobs.id, id));
  if (!job || job.status !== 'leased' || job.leaseNo !== leaseNo || !job.paidUntil || job.paidUntil <= now) {
    throw new HttpError(409, 'lease_lost');
  }
  return job;
}

/** Makes a node's token. Shown once; only its hash is stored. */
export async function registerNode(db: Db, id: string, expiresAt: Date): Promise<string> {
  const token = `pxn_${randomBytes(32).toString('base64url')}`;
  await db.insert(nodes).values({ id, tokenSha256: sha256(token), expiresAt });
  return token;
}

export function leaseToken(secret: string, jobId: string, leaseNo: number): string {
  return createHmac('sha256', secret).update(`lease:${jobId}:${leaseNo}`).digest('base64url');
}

function bearer(req: Request): string {
  const match = /^Bearer ([A-Za-z0-9_.-]{20,200})$/.exec(req.headers.get('authorization') ?? '');
  if (!match) throw new HttpError(401, 'unauthorized');
  return match[1];
}

function same(a: string, b: string): boolean {
  return timingSafeEqual(Buffer.from(sha256(a)), Buffer.from(sha256(b)));
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** Reads the body up to a limit, whatever its Content-Length says. */
async function readJson(req: Request): Promise<unknown> {
  if (!req.body) throw new HttpError(400, 'invalid_body');
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = req.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => {});
      throw new HttpError(413, 'too_large');
    }
    chunks.push(value);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'invalid_body');
  }
}

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
}
