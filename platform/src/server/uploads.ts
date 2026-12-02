import { and, count, eq, inArray, isNotNull, isNull, lt, or, sql, sum } from 'drizzle-orm';
import { getDb } from '@/db';
import { isUniqueViolation } from '@/db/errors';
import { submissions, uploads, type SubmissionFiles, type Upload } from '@/db/schema';
import { MAX_UPLOAD_BYTES, MAX_ZSTD_WINDOW_BYTES, type Files } from '@/lib/contract/parameters';
import { ZSTD_HEADER_BYTES, zstdHeader } from '@/lib/zstd';
import { ApiError } from './api/errors';
import type { Db, Executor } from './ledger';

/**
 * Files submitters upload beside a repository (#33), such as a proof's export built on their own machine. The
 * bytes go straight to the store, never through a Worker (Workers take 100 MB a request): the verification
 * Worker, which alone holds the bucket's credentials, signs one PUT for exactly these bytes (their length and
 * sha256, which the store checks) under `uploads/<account>/<sha256>`, and never over an object that is there.
 *
 * The bytes are hostile. The platform only looks at their length and, for zstd, the first frame's header; it
 * never decompresses or runs anything of them. Only a verifier's steps read them, in their sandboxes.
 */

/** How the web app reaches the bucket: through the verification Worker (`worker.ts`). Tests set their own. */
export interface UploadStore {
  /** Where to PUT these bytes, with the headers to send exactly. */
  place(
    key: string,
    file: { sha256: string; bytes: number },
  ): Promise<{ url: string; headers: Record<string, string> }>;
  /** Its size, or null when it isn't there. */
  size(key: string): Promise<number | null>;
  /** Bytes `start` to `end` (exclusive), or null when it isn't there. */
  read(key: string, start: number, end: number): Promise<Uint8Array | null>;
  remove(key: string): Promise<void>;
}

let store: UploadStore | null = null;

export function setUploadStore(s: UploadStore | null): void {
  store = s;
}

function storeOrFail(): UploadStore {
  if (!store) throw new ApiError(503, 'uploads_unavailable', 'uploads are not available here');
  return store;
}

/** Where an account's file is in the bucket. */
export function uploadKey(accountId: string, sha256: string): string {
  if (!/^[0-9a-f-]{36}$/.test(accountId) || !/^[0-9a-f]{64}$/.test(sha256)) throw new Error('not an upload');
  return `uploads/${accountId}/${sha256}`;
}

/** Uploads an account may have at once, pending or ready: what keeps junk cheap (a GB-month is $0.015 on R2). */
export const MAX_UPLOADS = 10;
export const MAX_UPLOADED_BYTES = 20_000_000_000;
/** How long an address to upload to works. Long enough for 5 GB at 20 Mbit/s. */
export const UPLOAD_URL_SECONDS = 4 * 3600;
/** A pending upload is deleted after a day. */
const PENDING_MS = 86_400_000;
/** A ready one, a week after it was last used (or made ready), unless an undecided submission still needs it. */
const UNUSED_MS = 7 * 86_400_000;

export interface Placed {
  upload: Upload;
  /** Where to put the bytes; absent when they are there already. */
  put?: { url: string; method: 'PUT'; headers: Record<string, string>; expiresAt: Date };
}

/** Starts an upload of these bytes, or returns the account's upload of them. */
export async function createUpload(
  input: { accountId: string; sha256: string; bytes: number; now?: Date },
  database: Db = getDb(),
): Promise<Placed> {
  const now = input.now ?? new Date();
  const { accountId, sha256, bytes } = input;
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new ApiError(422, 'validation_error', 'sha256: a sha256 hex digest');
  if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > MAX_UPLOAD_BYTES) {
    throw new ApiError(422, 'upload_too_large', `bytes: from 1 to ${MAX_UPLOAD_BYTES}`);
  }
  const s = storeOrFail();
  const upload = await database.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`uploads:${accountId}`}, 0))`);
    const [there] = await tx
      .select()
      .from(uploads)
      .where(and(eq(uploads.accountId, accountId), eq(uploads.sha256, sha256)))
      .for('update');
    if (there?.status === 'ready') return there;
    const [held] = await tx
      .select({ n: count(), bytes: sum(uploads.bytes) })
      .from(uploads)
      .where(and(eq(uploads.accountId, accountId), there ? sql`${uploads.id} <> ${there.id}` : undefined));
    if (held.n >= MAX_UPLOADS) {
      throw new ApiError(
        429,
        'too_many_uploads',
        `at most ${MAX_UPLOADS} uploads at once; unused ones go after a week`,
      );
    }
    if (Number(held.bytes ?? 0) + bytes > MAX_UPLOADED_BYTES) {
      throw new ApiError(429, 'too_many_uploads', `at most ${MAX_UPLOADED_BYTES} bytes of uploads at once`);
    }
    if (there) {
      // The same hash with another length is a mistake of the client's; the store checks both.
      const [row] = await tx.update(uploads).set({ bytes, createdAt: now }).where(eq(uploads.id, there.id)).returning();
      return row;
    }
    try {
      const [row] = await tx.insert(uploads).values({ accountId, sha256, bytes, createdAt: now }).returning();
      return row;
    } catch (err) {
      if (isUniqueViolation(err)) throw new ApiError(409, 'locator_conflict', 'started at the same time; try again');
      throw err;
    }
  });
  if (upload.status === 'ready') return { upload };
  const placed = await s.place(uploadKey(accountId, sha256), { sha256, bytes });
  return {
    upload,
    put: { ...placed, method: 'PUT', expiresAt: new Date(now.getTime() + UPLOAD_URL_SECONDS * 1000) },
  };
}

export async function findUpload(accountId: string, id: string, database: Executor = getDb()) {
  const [row] = await database
    .select()
    .from(uploads)
    .where(and(eq(uploads.id, id), eq(uploads.accountId, accountId)));
  if (!row) throw new ApiError(404, 'not_found', 'no such upload');
  return row;
}

/**
 * The bytes are there: looks at them, and makes the upload ready. The store tied them to their length and
 * sha256 when they were put, so only what they are is left to see: whether they start like a zstd stream, and
 * how large a window it asks for.
 */
export async function completeUpload(
  input: { accountId: string; id: string; now?: Date },
  database: Db = getDb(),
): Promise<Upload> {
  const now = input.now ?? new Date();
  const upload = await findUpload(input.accountId, input.id, database);
  if (upload.status === 'ready') return upload;
  const s = storeOrFail();
  const key = uploadKey(upload.accountId, upload.sha256);
  const size = await s.size(key);
  if (size === null) throw new ApiError(409, 'not_uploaded', 'the file is not there yet: PUT it first');
  if (size !== upload.bytes) {
    await s.remove(key);
    throw new ApiError(422, 'upload_invalid', 'the stored file has another length; upload it again');
  }
  const head = await s.read(key, 0, Math.min(ZSTD_HEADER_BYTES, upload.bytes));
  const zstd = head ? zstdHeader(head) : null;
  const format = zstd?.ok ? 'zstd' : 'bytes';
  const windowBytes = zstd?.ok ? zstd.windowBytes : null;
  const [row] = await database
    .update(uploads)
    .set({ status: 'ready', format, windowBytes, readyAt: now })
    .where(eq(uploads.id, upload.id))
    .returning();
  return row;
}

/**
 * The files a submission names, checked against what its verifier declares: each one a ready upload of the
 * submitting account, within the declared size and of the declared format. `given` is name to sha256.
 */
export async function submissionFiles(
  accountId: string,
  declared: Files,
  given: Record<string, string>,
  database: Executor = getDb(),
): Promise<SubmissionFiles> {
  const names = Object.keys(given);
  for (const name of names) {
    if (!Object.hasOwn(declared, name))
      throw new ApiError(422, 'invalid_job', `files.${name}: the verifier takes no such file`);
  }
  if (names.length === 0) return {};
  const shas = names.map((n) => given[n]);
  const rows = await database
    .select()
    .from(uploads)
    .where(and(eq(uploads.accountId, accountId), inArray(uploads.sha256, shas), eq(uploads.status, 'ready')));
  const files: SubmissionFiles = {};
  for (const name of names.sort()) {
    const field = declared[name];
    const row = rows.find((r) => r.sha256 === given[name]);
    if (!row) {
      throw new ApiError(422, 'not_uploaded', `files.${name}: you have no finished upload with this sha256`);
    }
    if (row.bytes > field.maxBytes) {
      throw new ApiError(422, 'upload_too_large', `files.${name}: ${field.label} is at most ${field.maxBytes} bytes`);
    }
    if (field.format === 'zstd') {
      if (row.format !== 'zstd') throw new ApiError(422, 'upload_invalid', `files.${name}: not a zstd stream`);
      if ((row.windowBytes ?? Infinity) > MAX_ZSTD_WINDOW_BYTES) {
        throw new ApiError(
          422,
          'upload_invalid',
          `files.${name}: its zstd window is larger than ${MAX_ZSTD_WINDOW_BYTES} bytes (--long=30)`,
        );
      }
    }
    files[name] = { sha256: row.sha256, bytes: row.bytes };
  }
  return files;
}

/** A submission named them: they stay a week from now. */
export async function markUsed(accountId: string, files: SubmissionFiles, now: Date, database: Executor) {
  const shas = Object.values(files).map((f) => f.sha256);
  if (shas.length === 0) return;
  await database
    .update(uploads)
    .set({ usedAt: now })
    .where(and(eq(uploads.accountId, accountId), inArray(uploads.sha256, shas)));
}

/**
 * Deletes what is no longer needed: pending uploads after a day, ready ones a week after they were last used,
 * unless a submission of its account that names it has no verdict yet (a run may still read it). Every minute,
 * some at a time. Returns how many it deleted.
 */
export async function cleanUploads(database: Db = getDb(), now: Date = new Date()): Promise<number> {
  if (!store) return 0;
  const undecided = sql`exists (select 1 from ${submissions} s where s.account_id = ${uploads.accountId}
    and s.status in ('snapshotting', 'queued', 'verifying', 'stalled')
    and exists (select 1 from jsonb_each(s.files) f where f.value->>'sha256' = ${uploads.sha256}))`;
  const old = await database
    .select()
    .from(uploads)
    .where(
      or(
        and(eq(uploads.status, 'pending'), lt(uploads.createdAt, new Date(now.getTime() - PENDING_MS))),
        and(
          eq(uploads.status, 'ready'),
          isNotNull(uploads.readyAt),
          lt(
            sql`greatest(${uploads.readyAt}, coalesce(${uploads.usedAt}, ${uploads.readyAt}))`,
            new Date(now.getTime() - UNUSED_MS),
          ),
          sql`not ${undecided}`,
        ),
      ),
    )
    .limit(50);
  let done = 0;
  for (const upload of old) {
    // Unless a submission named it meanwhile.
    const unchanged = upload.usedAt ? eq(uploads.usedAt, upload.usedAt) : isNull(uploads.usedAt);
    const [gone] = await database
      .delete(uploads)
      .where(and(eq(uploads.id, upload.id), unchanged))
      .returning({ id: uploads.id });
    if (!gone) continue;
    await store.remove(uploadKey(upload.accountId, upload.sha256));
    done++;
  }
  return done;
}
