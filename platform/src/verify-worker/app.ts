import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { and, eq, gt, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { jobs, nodes, outbox, runs, type Job, type Run, type StoredReport } from '@/db/verify-schema';
import {
  FetchReport,
  heldOf,
  ImageReport,
  MAX_IMAGE_BYTES,
  MAX_SOURCES_BYTES,
  Report,
  Sha256,
  storable,
  Upload,
  Uploaded,
  type FetchLease,
  type ImageLease,
  type Lease,
  type Resources,
  type StepReport,
  type Upload as UploadFile,
} from '@/lib/contract';
import type { Plan, PlannedStep } from '@/lib/contract/expand';
import { archiveKey, archiveObject, archivesElsewhere, homeOf, kept, type Archive } from '@/server/compute/archive';
import { evidenceKey } from '@/server/compute/evidence';
import { copiesOf, endImage, holdsImage, IMAGE_LEASE_MS, imageKey, leaseImage } from '@/server/compute/images';
import { endFetch, FETCH_LEASE_MS, holdsFetch, leaseFetch, storedBundle } from '@/server/compute/fetches';
import { snapshotKey, sourcesKey } from '@/server/snapshots/key';
import {
  failed,
  affordableMs,
  heartbeat,
  MAX_RUN_ARCHIVE_BYTES,
  lease,
  planOf,
  report,
  reportable,
  reportsOf,
  settleFetches,
  settleHits,
  type QueueOptions,
} from '@/server/compute/queue';
import { isolated } from '@/server/compute/isolated';
import { logTail, TAIL_BYTES } from '@/server/compute/log-tail';
import type { Db } from '@/server/ledger';
import { closeMultipart, openMultipart, PART_BYTES, SINGLE_BYTES } from './multipart';
import { presign, type StoreCredentials } from './presign';
import { stepLogKey } from './step-logs';

/**
 * The routes nodes call. A node proves itself with its own token to lease,
 * and with a token made for that one lease after that. It reports what
 * happened; the verdict is decided here (`lib/contract/verdict.ts`).
 *
 *   POST /v1/lease                 204, or a Lease; with what the node has unpacked (LeaseRequest)
 *   POST /v1/jobs/{id}/heartbeat   { paidForMs, affordableMs }, or 409: stop now
 *   POST /v1/jobs/{id}/uploads     where to put logs, and outputs other groups need
 *   POST /v1/jobs/{id}/uploaded    the parts of a large one are there
 *   POST /v1/jobs/{id}/report      the run ended
 *   POST /v1/jobs/{id}/failed      the node couldn't run it
 *
 * Fetch nodes have their own, and none of the above:
 *
 *   POST /v1/fetches               204, or a FetchLease
 *   POST /v1/fetches/{id}/upload   where to put the bundle
 *   POST /v1/fetches/{id}/report   what came of it
 *   POST /v1/fetches/{id}/failed   the node couldn't do it
 *   POST /v1/images                204, or an ImageLease; then the same for {digest}
 */
export interface Deps {
  db: Db;
  /** Signs lease tokens. */
  secret: string;
  store: StoreCredentials;
  /** The executor that machines run today. */
  bundle?: string;
  queue?: Pick<QueueOptions, 'platformCapMicro'>;
  now?: () => Date;
  /** Something ended that the web app acts on. */
  arrived?: () => void;
  /** Something was queued while perhaps no machine runs. */
  queued?: () => void;
  /** Work after the answer, on a connection of its own. Without it, it is done before answering. */
  later?: (work: (db: Db) => Promise<unknown>) => void;
  /** To the store. */
  send?: typeof fetch;
}

/** How long settling after a report may take: work after the answer has 30 s in all. The minute's sweep does the rest. */
const SETTLE_AFTER_MS = 10_000;

const MAX_BODY_BYTES = 4_000_000;
/**
 * What a node says it has, at its most (`MAX_HELD_IMAGES` and `MAX_HELD_TREES` hashes), is about
 * 21 KB. More isn't read.
 */
export const MAX_LEASE_BODY_BYTES = 64_000;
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
    // Before anything is read.
    bearer(req);
    if (Number(req.headers.get('content-length') ?? 0) > MAX_BODY_BYTES) throw new HttpError(413, 'too_large');
    if (pathname === '/v1/lease') return await takeLease(req, deps);
    if (pathname === '/v1/fetches') return await takeFetch(req, deps);
    const fetchMatch = /^\/v1\/fetches\/([0-9a-f-]{36})\/(upload|report|failed)$/.exec(pathname);
    if (fetchMatch) return await onFetch(req, deps, fetchMatch[1], fetchMatch[2]);
    if (pathname === '/v1/images') return await takeImage(req, deps);
    const imageMatch = /^\/v1\/images\/([0-9a-f]{64})\/(upload|uploaded|report|failed)$/.exec(pathname);
    if (imageMatch) return await onImage(req, deps, imageMatch[1], imageMatch[2]);
    const match = /^\/v1\/jobs\/([0-9a-f-]{36})\/(heartbeat|uploads|uploaded|report|failed)$/.exec(pathname);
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
  if (Number(req.headers.get('content-length') ?? 0) > MAX_LEASE_BODY_BYTES) throw new HttpError(413, 'too_large');
  const { id: nodeId, bundle } = await nodeOf(req, deps.db, 'compute', now);
  if (outdated(bundle, deps)) return new Response(null, { status: 204 });
  // Only to choose its job, so a body that can't be read is a node that says nothing.
  const asked = req.body ? await readJson(req, MAX_LEASE_BODY_BYTES).catch(unlessTooLarge) : null;
  const leased = await lease(deps.db, nodeId, { ...deps.queue, now, held: heldOf(asked) });
  if (!leased) return new Response(null, { status: 204 });
  const { job, run, reports, archive } = leased;
  const entry = planOf(run, reports);
  const steps = entry.steps.filter((s) => s.group === job.group);
  const own = new Set(steps.map((s) => s.name));
  const url = (key: string) => presign(deps.store, 'GET', key, URL_SECONDS, {}, now);
  const inputs: Lease['inputs'] = {};
  const elsewhere = await archivesElsewhere(deps.db, run.id);
  for (const ref of new Set(steps.flatMap((s) => s.inputs))) {
    const source = own.has(ref.split('.')[0]) ? null : sourceOf(ref, run, entry, reports, elsewhere);
    if (source) {
      inputs[ref] = 'key' in source ? { url: url(source.key), sha256: source.sha256, tree: source.tree } : source;
    }
  }
  const body: Lease = {
    jobId: job.id,
    leaseNo: job.leaseNo,
    token: leaseToken(deps.secret, job.id, job.leaseNo),
    paidForMs: job.paidUntil.getTime() - now.getTime(),
    resources: job.resources,
    steps: steps.map(({ names, ...s }) => {
      const grows = s.outputs.some((o) => o.grows);
      return {
        ...s,
        forEach: undefined,
        inputs: s.inputs.map((from, i) => ({ from, as: names[i] })),
        ...(grows ? { archive: leasedArchive(job, archive, s.item?.wants ?? [], url) } : {}),
      } as Lease['steps'][number];
    }),
    params: run.payload.params,
    inputs,
    images: Object.fromEntries(
      (
        await copiesOf(
          deps.db,
          steps.map((s) => s.image),
        )
      ).map((c) => [c.digest, { url: url(imageKey(c.digest, c.sha256)), sha256: c.sha256 }]),
    ),
    keep: kept(entry, job.group),
  };
  return json(body);
}

function unlessTooLarge(err: unknown): null {
  if (err instanceof HttpError && err.status === 413) throw err;
  return null;
}

/**
 * The archive as it was when the job was leased; a later one isn't taken. An earlier verifier's (issue #41) is
 * never complete: the step runs on it, so this verifier checks the files it reuses.
 */
function leasedArchive(
  job: Job,
  archive: Archive | undefined,
  wants: string[],
  url: (key: string) => string,
): NonNullable<Lease['steps'][number]['archive']> | null {
  if (!archive || archive.sha256 !== job.archiveFrom) return null;
  const has = new Set(archive.has);
  return {
    url: url(archiveObject(homeOf(archive), archive.sha256)),
    sha256: archive.sha256,
    bytes: Number(archive.bytes),
    complete: archive.key === job.archiveKey && wants.length > 0 && wants.every((w) => has.has(w)),
  };
}

/** Where an input from outside the group is stored, or what it is. `elsewhere`: of archives, `archivesElsewhere`. */
function sourceOf(
  ref: string,
  run: Run,
  entry: Plan,
  reports: StoredReport[],
  elsewhere: Map<string, string>,
): { key: string; sha256: string; tree: boolean } | { value: z.core.util.JSONType } | null {
  const [from, name] = ref.split('.');
  if (from === 'job') {
    const input = run.payload.inputs[name];
    return input ? { ...input, tree: false } : null;
  }
  const step = entry.steps.find((s) => s.name === from);
  const output = step?.outputs.find((o) => o.name === name);
  const made = reports.find((r) => r.step === from)?.outputs.find((o) => o.name === name);
  if (!step || !output || !made) return null;
  if (step.fetch && name === 'lock') return { value: made.value ?? null };
  const key = outputKey(run, entry, step, name, made.sha256, reports, elsewhere);
  return key ? { key, sha256: made.sha256, tree: output.tree || output.grows } : null;
}

/**
 * Named by its content, so a later upload can't replace what was reported. An archive is read where it is kept
 * (`elsewhere`), and always uploaded under its own key.
 */
function outputKey(
  run: Run,
  entry: Plan,
  step: PlannedStep,
  name: string,
  sha256: string,
  reports: StoredReport[],
  elsewhere = new Map<string, string>(),
): string | null {
  if (step.fetch) return snapshotKey(sha256);
  if (step.outputs.some((o) => o.name === name && o.grows)) {
    const key = archiveKey(run, entry, step, reports);
    return key && archiveObject(elsewhere.get(`${key}/${sha256}`) ?? key, sha256);
  }
  const ref = `${step.name}.${name}`;
  // A result that was reused is stored where it was made.
  const from = reports.find((r) => r.step === step.name)?.from ?? run.id;
  // Of a fan-out, the evidence is every item's.
  const stays = entry.evidence.includes(`${step.name.split('-')[0]}.${name}`);
  return stays ? evidenceKey(run.id, ref, sha256) : `work/${from}/${ref}.${sha256}`;
}

/** The node a token belongs to, if it may do this. */
async function nodeOf(
  req: Request,
  db: Db,
  pool: 'compute' | 'fetch',
  now: Date,
): Promise<{ id: string; bundle: string | null }> {
  const [node] = await db
    .update(nodes)
    .set({ lastSeenAt: now })
    .where(
      and(
        eq(nodes.tokenSha256, sha256(bearer(req))),
        eq(nodes.pool, pool),
        gt(nodes.expiresAt, now),
        isNull(nodes.revokedAt),
      ),
    )
    .returning({ id: nodes.id, bundle: nodes.bundle });
  if (!node) throw new HttpError(401, 'unauthorized');
  return node;
}

/** Another executor than today's may not understand the lease. It ends when it has been idle. */
function outdated(bundle: string | null, deps: Deps): boolean {
  return !!bundle && !!deps.bundle && bundle !== deps.bundle;
}

async function takeFetch(req: Request, deps: Deps): Promise<Response> {
  const now = deps.now?.() ?? new Date();
  const { bundle } = await nodeOf(req, deps.db, 'fetch', now);
  if (outdated(bundle, deps)) return new Response(null, { status: 204 });
  const row = await leaseFetch(deps.db, now);
  if (!row) return new Response(null, { status: 204 });
  const body: FetchLease = {
    fetchId: row.id,
    leaseNo: row.leaseNo,
    token: leaseToken(deps.secret, `fetch:${row.id}`, row.leaseNo),
    leasedForMs: FETCH_LEASE_MS,
    repoUrl: row.repoUrl,
    commit: row.commit,
    ...(row.keepFile ? { keepFile: row.keepFile } : {}),
  };
  // Of a commit fetched before, keeping another file: that bundle is read, and none is uploaded again.
  const stored = await storedBundle(deps.db, row);
  if (stored)
    body.bundle = { url: presign(deps.store, 'GET', snapshotKey(stored.sha256), URL_SECONDS, {}, now), ...stored };
  return json(body);
}

async function onFetch(req: Request, deps: Deps, id: string, action: string): Promise<Response> {
  const now = deps.now?.() ?? new Date();
  const token = bearer(req);
  const body = (await readJson(req)) as { leaseNo?: unknown; report?: unknown; file?: unknown } | null;
  const leaseNo = LeaseNo.safeParse(body?.leaseNo);
  if (!leaseNo.success) throw new HttpError(400, 'invalid_body');
  if (!same(token, leaseToken(deps.secret, `fetch:${id}`, leaseNo.data))) throw new HttpError(401, 'unauthorized');
  if (action === 'upload') {
    // The bundle, or (`of: "sources"`) the browsable copy of its text files (#148).
    const sources = (body as { of?: unknown } | null)?.of === 'sources';
    const max = sources ? MAX_SOURCES_BYTES : 100_000_000;
    const file = z.strictObject({ sha256: Sha256, bytes: z.number().int().min(1).max(max) }).safeParse(body?.file);
    if (!file.success) throw new HttpError(400, 'invalid_body');
    if (!(await holdsFetch(deps.db, id, leaseNo.data, now))) throw new HttpError(409, 'lease_lost');
    const key = sources ? sourcesKey(file.data.sha256) : snapshotKey(file.data.sha256);
    return json(single(deps, key, file.data, now));
  }
  let result: FetchReport | null = null;
  if (action === 'report') {
    const parsed = FetchReport.safeParse(body?.report);
    if (!parsed.success) throw new HttpError(400, 'invalid_body');
    result = parsed.data;
    // The repository's doing: there is no such file that could be read.
    if (result.kind === 'fetched' && !storable(result.keptFile)) result = { ...result, keptFile: null };
    if (result.kind === 'fetched') await requireStored(deps, snapshotKey(result.bundleSha256), result.bytes, now);
    // Not there is no copy to show, never a failed fetch: the bundle is what runs.
    if (result.kind === 'fetched' && result.sources) {
      const { sha256, bytes } = result.sources;
      if (!(await isStored(deps, sourcesKey(sha256), bytes, now))) result = { ...result, sources: undefined };
    }
  }
  if (!(await endFetch(deps.db, id, leaseNo.data, result, now))) throw new HttpError(409, 'lease_lost');
  await settleFetches(deps.db, now);
  // Of a run, the next jobs; of a submission, what the web app does next.
  deps.queued?.();
  if (action === 'report') deps.arrived?.();
  return json({});
}

async function takeImage(req: Request, deps: Deps): Promise<Response> {
  const now = deps.now?.() ?? new Date();
  const { bundle } = await nodeOf(req, deps.db, 'fetch', now);
  if (outdated(bundle, deps)) return new Response(null, { status: 204 });
  const row = await leaseImage(deps.db, now);
  if (!row) return new Response(null, { status: 204 });
  const body: ImageLease = {
    image: row.name,
    leaseNo: row.leaseNo,
    token: leaseToken(deps.secret, `image:${row.digest}`, row.leaseNo),
    leasedForMs: IMAGE_LEASE_MS,
  };
  return json(body);
}

const ImageFile = z.strictObject({ sha256: Sha256, bytes: z.number().int().min(1).max(MAX_IMAGE_BYTES) });

async function onImage(req: Request, deps: Deps, digest: string, action: string): Promise<Response> {
  const now = deps.now?.() ?? new Date();
  const token = bearer(req);
  const body = (await readJson(req)) as Record<string, unknown> | null;
  const leaseNo = LeaseNo.safeParse(body?.leaseNo);
  if (!leaseNo.success) throw new HttpError(400, 'invalid_body');
  if (!same(token, leaseToken(deps.secret, `image:${digest}`, leaseNo.data))) throw new HttpError(401, 'unauthorized');
  if (action === 'upload' || action === 'uploaded') {
    if (!(await holdsImage(deps.db, digest, leaseNo.data, now))) throw new HttpError(409, 'lease_lost');
    if (action === 'upload') {
      const file = ImageFile.safeParse(body?.file);
      if (!file.success) throw new HttpError(400, 'invalid_body');
      return json(await place(deps, imageKey(digest, file.data.sha256), file.data, now));
    }
    const done = Uploaded.extend({ file: ImageFile }).safeParse(body?.upload);
    if (!done.success) throw new HttpError(400, 'invalid_body');
    await close(deps, imageKey(digest, done.data.file.sha256), done.data, now);
    return json({});
  }
  let result: ImageReport | null = null;
  if (action === 'report') {
    const parsed = ImageReport.safeParse(body?.report);
    if (!parsed.success) throw new HttpError(400, 'invalid_body');
    result = parsed.data;
    if (result.kind === 'copied') await requireStored(deps, imageKey(digest, result.sha256), result.bytes, now);
  }
  if (!(await endImage(deps.db, digest, leaseNo.data, result, now))) throw new HttpError(409, 'lease_lost');
  return json({});
}

/** What a node says it stored, and others rely on for good, must be there. */
async function requireStored(deps: Deps, key: string, bytes: number, now: Date): Promise<void> {
  if (!(await isStored(deps, key, bytes, now))) throw new HttpError(400, 'not_uploaded');
}

async function isStored(deps: Deps, key: string, bytes: number, now: Date): Promise<boolean> {
  const send = deps.send ?? fetch;
  const res = await send(presign(deps.store, 'HEAD', key, 300, {}, now), { method: 'HEAD' });
  return res.ok && Number(res.headers.get('content-length')) === bytes;
}

/** Where to put a file: in one request, or in parts. */
async function place(deps: Deps, key: string, file: { sha256: string; bytes: number }, now: Date) {
  if (file.bytes > SINGLE_BYTES) {
    return { multipart: await openMultipart(deps.store, key, file.bytes, now, deps.send) };
  }
  return single(deps, key, file, now);
}

/**
 * Where to put a file in one request. The store may refuse one that is there before it has read
 * the body, which a node may see only as a broken connection: then it asks (`headUrl`, #126).
 */
function single(deps: Deps, key: string, file: { sha256: string; bytes: number }, now: Date) {
  const headers = uploadHeaders(file);
  return {
    url: presign(deps.store, 'PUT', key, URL_SECONDS, headers, now),
    headers,
    headUrl: presign(deps.store, 'HEAD', key, URL_SECONDS, {}, now),
  };
}

async function close(
  deps: Deps,
  key: string,
  upload: { file: { bytes: number }; uploadId: string; etags: string[] },
  now: Date,
): Promise<void> {
  if (upload.etags.length !== Math.ceil(upload.file.bytes / PART_BYTES)) throw new HttpError(400, 'invalid_body');
  const made = await closeMultipart(deps.store, key, upload.uploadId, upload.etags, now, deps.send);
  if (!made) throw new HttpError(400, 'not_uploaded');
}

async function tellOfNews(deps: Deps): Promise<void> {
  if (!deps.arrived) return;
  const [news] = await deps.db.select({ id: outbox.id }).from(outbox).where(isNull(outbox.processedAt)).limit(1);
  if (news) deps.arrived();
}

/** Ties an upload to its bytes, and never replaces what is there. */
function uploadHeaders(file: { sha256: string; bytes: number }): Record<string, string> {
  return {
    'content-length': String(file.bytes),
    'if-none-match': '*',
    'x-amz-checksum-sha256': Buffer.from(file.sha256, 'hex').toString('base64'),
  };
}

const LeaseNo = z.number().int().min(1);
/** Why a node couldn't run a job (`/failed`): a bad copy of an image, no disk for it, or else. */
const FailureCause = z.enum(['bad_copy', 'no_room', 'error']);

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
    // So that a step with an archive can save what it has in time.
    return json({
      paidForMs: until.getTime() - now.getTime(),
      affordableMs: await affordableMs(deps.db, jobId, now),
    });
  }
  if (action === 'failed') {
    const given = body as { badCopy?: unknown; cause?: unknown } | null;
    const badCopy = z.strictObject({ digest: Sha256, sha256: Sha256 }).safeParse(given?.badCopy);
    // Only a word from a list: what else a node knows of it stays in its own log.
    const cause = FailureCause.catch('error').parse(given?.cause);
    if (!(await failed(deps.db, jobId, leaseNo.data, { ...options, badCopy: badCopy.data, cause })))
      throw new HttpError(409, 'lease_lost');
    console.warn(JSON.stringify({ level: 'warn', msg: 'job failed on its node', jobId, cause }));
    return json({});
  }
  if (action === 'report') {
    const parsed = Report.safeParse((body as { report?: unknown } | null)?.report);
    if (!parsed.success) {
      // Only this is what the steps made; anything else is the node's.
      const sound = Report.safeParse(wellFormed((body as { report?: unknown } | null)?.report)).success;
      throw new HttpError(400, sound ? 'unstorable' : 'invalid_body');
    }
    const tails = await tailsOf(deps, jobId, leaseNo.data, parsed.data.steps, now);
    const taken = await report(deps.db, jobId, leaseNo.data, parsed.data.steps, { ...options, tails });
    if (taken !== 'done') throw new HttpError(409, taken === 'lost' ? 'lease_lost' : 'unusable_report');
    // Nobody is woken: this node asks for the next jobs at once, which are often short. If they aren't, the next minute's look adds a machine.
    await settleFetches(deps.db, now, jobId);
    // Jobs of other runs that waited for the archive it added to may need nothing more (#274).
    const [{ key }] = await deps.db.select({ key: jobs.archiveKey }).from(jobs).where(eq(jobs.id, jobId));
    if (key) {
      const settle = (db: Db) =>
        isolated('settle hits', () => settleHits(db, { archiveKey: key, budgetMs: SETTLE_AFTER_MS }));
      if (deps.later) deps.later(settle);
      else await settle(deps.db);
    }
    await tellOfNews(deps);
    return json({});
  }

  const { run, group } = await heldJob(deps.db, jobId, leaseNo.data);
  const reports = await reportsOf(deps.db, run.id);
  const entry = planOf(run, reports);
  const keep = new Set(kept(entry, group));
  const keyOf = (file: UploadFile): string => {
    if (file.kind === 'log') {
      if (!entry.steps.some((s) => s.name === file.step && s.group === group)) throw new HttpError(400, 'invalid_body');
      return stepLogKey(jobId, leaseNo.data, file.step);
    }
    const [step, name] = file.ref.split('.');
    const planned = entry.steps.find((s) => s.name === step);
    const output = planned?.outputs.find((o) => o.name === name);
    const key = planned && outputKey(run, entry, planned, name, file.sha256, reports);
    if (!keep.has(file.ref) || !output || !key || file.bytes > output.maxBytes)
      throw new HttpError(400, 'invalid_body');
    if (output.grows && file.bytes + archivedBytes(reports) > MAX_RUN_ARCHIVE_BYTES) {
      throw new HttpError(400, 'too_many_archives');
    }
    return key;
  };

  if (action === 'uploaded') {
    const parsed = Uploaded.safeParse((body as { upload?: unknown } | null)?.upload);
    if (!parsed.success) throw new HttpError(400, 'invalid_body');
    await close(deps, keyOf(parsed.data.file), parsed.data, now);
    return json({});
  }

  const parsed = z.object({ files: z.array(Upload).max(64) }).safeParse(body);
  if (!parsed.success) throw new HttpError(400, 'invalid_body');
  const uploads = [];
  for (const file of parsed.data.files) uploads.push(await place(deps, keyOf(file), file, now));
  return json({ uploads });
}

/**
 * The end of the log of each step that ran submitted code (`untrusted`) in a submission's run and didn't end well
 * (#313): its submitter is told why with the verdict. A node uploads its logs before it reports. Whatever goes
 * wrong here only leaves a tail out: the report is taken all the same.
 */
async function tailsOf(
  deps: Deps,
  jobId: string,
  leaseNo: number,
  reports: StepReport[],
  now: Date,
): Promise<Record<string, string>> {
  const failed = reports.filter(
    (r) =>
      r.log &&
      r.log.bytes > 0 &&
      ((r.end.kind === 'exited' && r.end.code !== 0) || (r.end.kind === 'limit' && r.end.limit !== 'quota')),
  );
  if (failed.length === 0) return {};
  const found = await isolated('log tails', async () => {
    const { run } = await heldJob(deps.db, jobId, leaseNo);
    // A submission's (`subjectOf`), not a challenge's check: what that says goes further than its author.
    if (!run.subject.startsWith('submission:')) return {};
    const entry = planOf(run, await reportsOf(deps.db, run.id));
    const theirs = failed.filter((r) => entry.steps.some((s) => s.name === r.step && s.untrusted));
    const read = await Promise.all(
      theirs.map(async (r) => {
        const key = stepLogKey(jobId, leaseNo, r.step);
        return [r.step, (await isolated(`the end of ${key}`, () => readTail(deps, key, now))) ?? ''];
      }),
    );
    return Object.fromEntries(read.filter(([, tail]) => tail));
  });
  return found ?? {};
}

/** How long reading a log's end may take. */
const TAIL_MS = 5_000;

/** The last lines of a log in the store, or '' when they can't be read. Never more than `TAIL_BYTES` of it. */
async function readTail(deps: Deps, key: string, now: Date): Promise<string> {
  const send = deps.send ?? fetch;
  const range = `bytes=-${TAIL_BYTES}`;
  const res = await send(presign(deps.store, 'GET', key, 300, { range }, now), {
    method: 'GET',
    headers: { range },
    signal: AbortSignal.timeout(TAIL_MS),
  });
  // 206: the end asked for; 200: all of it, which is only used when it is no more.
  if ((res.status !== 206 && res.status !== 200) || !res.body) {
    await res.body?.cancel().catch(() => {});
    return '';
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > TAIL_BYTES) {
      await reader.cancel().catch(() => {});
      return '';
    }
    chunks.push(value);
  }
  // Of a log longer than what was read, the first line read is likely cut.
  const first = /^bytes (\d+)-/.exec(res.headers.get('content-range') ?? '')?.[1];
  const whole = res.status === 200 || first === '0';
  return logTail(Buffer.concat(chunks), whole);
}

/** The same without the text that can't be stored. */
function wellFormed(value: unknown): unknown {
  if (typeof value === 'string') return value.replaceAll('\0', '').toWellFormed();
  if (Array.isArray(value)) return value.map(wellFormed);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [wellFormed(k), wellFormed(v)]));
}

/** The archives a run has made or used so far. */
function archivedBytes(reports: StoredReport[]): number {
  return reports.reduce((sum, r) => sum + r.outputs.filter((o) => o.has).reduce((n, o) => n + o.bytes, 0), 0);
}

/** What goes with a report may come as late as one. */
async function heldJob(db: Db, id: string, leaseNo: number): Promise<{ run: Run; group: string }> {
  const [found] = await db
    .select({ job: jobs, run: runs })
    .from(jobs)
    .innerJoin(runs, eq(runs.id, jobs.runId))
    .where(eq(jobs.id, id));
  const job = found?.job;
  if (!job || found.run.status !== 'running' || !reportable(job, leaseNo)) {
    throw new HttpError(409, 'lease_lost');
  }
  return { run: found.run, group: job.group };
}

/** Makes a node's token. Shown once; only its hash is stored. */
export async function registerNode(
  db: Db,
  id: string,
  expiresAt: Date,
  capacity: Resources,
  pool: 'compute' | 'fetch' = 'compute',
): Promise<string> {
  const token = `pxn_${randomBytes(32).toString('base64url')}`;
  await db.insert(nodes).values({ id, tokenSha256: sha256(token), expiresAt, pool, ...capacity });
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
async function readJson(req: Request, max = MAX_BODY_BYTES): Promise<unknown> {
  if (!req.body) throw new HttpError(400, 'invalid_body');
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = req.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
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
