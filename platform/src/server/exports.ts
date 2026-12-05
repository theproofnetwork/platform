import { and, eq, gt, isNotNull, notInArray, sql } from 'drizzle-orm';
import { getDb } from '@/db';
import { exportUploads, markets, submissions, verifiers } from '@/db/schema';
import { checkValues } from '@/lib/contract/parameters';
import {
  EXPORT_BYTES_PER_DAY,
  EXPORT_FRESH_MS,
  EXPORT_UPLOADS_PER_DAY,
  MAX_EXPORT_BYTES,
  type UploadRequest,
} from '@/lib/exports';
import { NO_RESUBMIT_WINDOW, RESUBMIT_WINDOW_MS } from '@/lib/submissions';
import { ApiError } from './api/errors';
import type { StoredExport } from '@/verify-worker/exports';
import type { Db, Executor } from './ledger';
import { requireSubmissionMethod } from './submission-methods';

/**
 * Exports their submitters upload instead of a repository (issue #33). The bytes go straight to the store
 * on a presigned URL that is tied to their account and sha256 (`exportKey`); here is only who may, how much,
 * and whether it is there. Only the verification Worker can sign for the store (`verify-worker/exports.ts`).
 */
export interface ExportStore {
  placeExport(
    accountId: string,
    sha256: string,
    bytes: number,
  ): Promise<{ url: string; method: 'PUT'; headers: Record<string, string>; expiresAt: string }>;
  exportStored(accountId: string, sha256: string): Promise<StoredExport | null>;
}

let store: ExportStore | null = null;

/** Set where there is one (`worker.ts`; tests). */
export function setExportStore(s: ExportStore | null): void {
  store = s;
}

function storeOrThrow(): ExportStore {
  if (!store) throw new ApiError(503, 'exports_unavailable', 'uploads of exports are not configured on this server');
  return store;
}

const DAY_MS = 86_400_000;

/**
 * Where to upload an export: counted against the account's day. Asking again for the same file within the
 * day counts once.
 */
export async function requestUpload(
  accountId: string,
  file: UploadRequest,
  database: Db = getDb(),
  now: Date = new Date(),
) {
  const placing = storeOrThrow();
  // Before anything is counted or sent: what the market would refuse after the upload.
  if (file.marketId) await requireTakesExports(accountId, file.marketId, file, database, now);
  // Signed before it is counted: an account isn't charged for a URL it never got.
  const upload = await placing.placeExport(accountId, file.sha256, file.bytes);
  await database.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`export-uploads:${accountId}`}, 0))`);
    const since = new Date(now.getTime() - DAY_MS);
    const mine = and(eq(exportUploads.accountId, accountId), gt(exportUploads.createdAt, since));
    const [again] = await tx
      .select({ id: exportUploads.id })
      .from(exportUploads)
      .where(and(mine, eq(exportUploads.sha256, file.sha256), eq(exportUploads.bytes, file.bytes)))
      .limit(1);
    if (again) return;
    const [day] = await tx
      .select({ n: sql<number>`count(*)::int`, bytes: sql<number>`coalesce(sum(${exportUploads.bytes}), 0)::bigint` })
      .from(exportUploads)
      .where(mine);
    if (day.n >= EXPORT_UPLOADS_PER_DAY) {
      throw new ApiError(429, 'too_many_uploads', `at most ${EXPORT_UPLOADS_PER_DAY} uploads a day`);
    }
    if (Number(day.bytes) + file.bytes > EXPORT_BYTES_PER_DAY) {
      throw new ApiError(429, 'too_many_uploads', `at most ${EXPORT_BYTES_PER_DAY} bytes of uploads a day`);
    }
    await tx.insert(exportUploads).values({ accountId, sha256: file.sha256, bytes: file.bytes, createdAt: now });
  });
  return { sha256: file.sha256, bytes: file.bytes, upload };
}

/**
 * A market a submission of this file could be made to now: its verifier takes exports, it is open, and it isn't
 * past its due date, unless this account's same file couldn't finish lately and may be submitted again (issue #85).
 * The same rules as `createExportSubmission`, asked before the upload.
 */
async function requireTakesExports(accountId: string, marketId: string, file: UploadRequest, database: Db, now: Date) {
  const [market] = await database
    .select({ market: markets, manifest: verifiers.manifest })
    .from(markets)
    .innerJoin(verifiers, eq(verifiers.id, markets.verifierId))
    .where(eq(markets.id, marketId));
  if (!market) throw new ApiError(404, 'not_found', `no market ${marketId}`);
  const method = requireSubmissionMethod(market.manifest, 'upload', file.method);
  const checked = checkValues(method.fields, file.params ?? {});
  if ('problem' in checked) throw new ApiError(422, 'invalid_job', `params.${checked.problem}`);
  const { market: m } = market;
  if (m.status !== 'open') throw new ApiError(409, 'market_not_open', `market ${m.id} is ${m.status}`);
  if (now.getTime() < m.dueAt.getTime()) return;
  const [again] = await database
    .select({ id: submissions.id })
    .from(submissions)
    .where(
      and(
        eq(submissions.challengeId, m.challengeId),
        eq(submissions.verifierId, m.verifierId),
        eq(submissions.accountId, accountId),
        isNotNull(submissions.exportBytes),
        eq(submissions.sha256, file.sha256),
        eq(submissions.params, checked.values),
        sql`${submissions.method} is not distinct from ${method.storedId}::text`,
        eq(submissions.status, 'couldnt_finish'),
        gt(submissions.decidedAt, new Date(now.getTime() - RESUBMIT_WINDOW_MS)),
        notInArray(sql`coalesce(${submissions.reason}, '')`, NO_RESUBMIT_WINDOW),
        sql`${submissions.createdAt} <= ${m.dueAt}`,
      ),
    )
    .limit(1);
  if (!again) throw new ApiError(409, 'market_closed', `market ${m.id} is past its due date`);
}

/**
 * The bytes of an export this account asked to upload and uploaded itself (`exportKey`), in the store
 * recently enough for a run to read it, and of a size this account asked for. Anything else is refused,
 * with what to do: `status` is 422 for a submission, 409 for an operator's retry.
 */
export async function uploadedExport(
  accountId: string,
  sha256: string,
  database: Executor = getDb(),
  now: Date = new Date(),
  status: 409 | 422 = 422,
): Promise<StoredExport> {
  const asked = await database
    .select({ bytes: exportUploads.bytes })
    .from(exportUploads)
    .where(and(eq(exportUploads.accountId, accountId), eq(exportUploads.sha256, sha256)));
  if (asked.length === 0) {
    throw new ApiError(status, 'export_not_uploaded', 'ask for an upload first: POST /api/v1/exports');
  }
  const there = await storeOrThrow().exportStored(accountId, sha256);
  if (!there) throw new ApiError(status, 'export_not_uploaded', 'the file is not uploaded yet, or no longer kept');
  if (now.getTime() - Date.parse(there.uploadedAt) > EXPORT_FRESH_MS) {
    throw new ApiError(status, 'export_not_uploaded', 'the upload is too old to be kept for a run; upload it again');
  }
  // The store signed the size it took, so this is only for a file put there some other way.
  if (there.bytes < 1 || there.bytes > MAX_EXPORT_BYTES || !asked.some((a) => a.bytes === there.bytes)) {
    throw new ApiError(status, 'export_not_uploaded', 'the stored file is not the one asked for; upload it again');
  }
  return there;
}
