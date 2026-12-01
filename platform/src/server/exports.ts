import { and, eq, gt, sql } from 'drizzle-orm';
import { getDb } from '@/db';
import { exportUploads, markets, verifiers } from '@/db/schema';
import { VERIFY_EXPORT } from '@/lib/contract';
import {
  EXPORT_BYTES_PER_DAY,
  EXPORT_FRESH_MS,
  EXPORT_UPLOADS_PER_DAY,
  MAX_EXPORT_BYTES,
  type UploadRequest,
} from '@/lib/exports';
import { ApiError } from './api/errors';
import type { Db, Executor } from './ledger';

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
  exportStored(accountId: string, sha256: string): Promise<{ bytes: number; uploadedAt: string } | null>;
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
  if (file.bytes > MAX_EXPORT_BYTES) throw new ApiError(413, 'export_too_large', `at most ${MAX_EXPORT_BYTES} bytes`);
  // Before anything is counted or sent: a verifier that judges repositories only would refuse it after the upload.
  if (file.marketId) {
    const [market] = await database
      .select({ manifest: verifiers.manifest })
      .from(markets)
      .innerJoin(verifiers, eq(verifiers.id, markets.verifierId))
      .where(eq(markets.id, file.marketId));
    if (!market) throw new ApiError(404, 'not_found', `no market ${file.marketId}`);
    if (!market.manifest.entrypoints[VERIFY_EXPORT]) {
      throw new ApiError(422, 'exports_not_supported', 'this market’s verifier judges repositories only');
    }
  }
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
  return {
    sha256: file.sha256,
    bytes: file.bytes,
    upload: await placing.placeExport(accountId, file.sha256, file.bytes),
  };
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
): Promise<number> {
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
  return there.bytes;
}
