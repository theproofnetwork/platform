import { exportKey, MAX_EXPORT_BYTES } from '@/lib/exports';
import { presign, type StoreCredentials } from './presign';

/**
 * Uploads of exports (issue #33), straight from the submitter to the store: never through a Worker, whose
 * requests are far smaller. Only this Worker holds the store's credentials, so the web app asks it.
 */

/** Long enough for a gigabyte on a slow line. */
export const PUT_SECONDS = 6 * 3600;

export interface PlacedExport {
  url: string;
  method: 'PUT';
  /** To send exactly as they are: they are signed. */
  headers: Record<string, string>;
  expiresAt: string;
}

/**
 * Where to put a file of these bytes. The length and the checksum are signed, so the store takes nothing
 * else under this name: it computes the sha256 itself and refuses a body that differs. The same bytes again
 * may replace it, which only restarts its days in the store.
 */
export function placeExport(
  store: StoreCredentials,
  accountId: string,
  sha256: string,
  bytes: number,
  now: Date,
): PlacedExport {
  if (!Number.isInteger(bytes) || bytes < 1 || bytes > MAX_EXPORT_BYTES) throw new Error('not a size we take');
  const headers = {
    'content-length': String(bytes),
    'x-amz-checksum-sha256': Buffer.from(sha256, 'hex').toString('base64'),
  };
  const url = presign(store, 'PUT', exportKey(accountId, sha256), PUT_SECONDS, headers, now);
  // A browser sets the length itself, and refuses to be told it.
  const send = { 'x-amz-checksum-sha256': headers['x-amz-checksum-sha256'] };
  return { url, method: 'PUT', headers: send, expiresAt: new Date(now.getTime() + PUT_SECONDS * 1000).toISOString() };
}

export interface StoredExport {
  bytes: number;
  uploadedAt: string;
  legacy?: true;
}

/** The file as the store has it, or null. */
export async function exportStored(
  store: StoreCredentials,
  accountId: string,
  sha256: string,
  now: Date,
  send: typeof fetch = fetch,
): Promise<StoredExport | null> {
  const head = (legacy: boolean) =>
    send(presign(store, 'HEAD', exportKey(accountId, sha256, legacy), 60, {}, now), { method: 'HEAD' });
  const primary = await head(false);
  const legacy = primary.status === 404;
  const res = legacy ? await head(true) : primary;
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`asking for an export answered ${res.status}`);
  const bytes = Number(res.headers.get('content-length'));
  const modified = Date.parse(res.headers.get('last-modified') ?? '');
  if (!Number.isInteger(bytes) || Number.isNaN(modified)) throw new Error('the store answered without a size or date');
  return { bytes, uploadedAt: new Date(modified).toISOString(), ...(legacy && { legacy: true }) };
}
