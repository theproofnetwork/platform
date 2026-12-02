import { MAX_UPLOAD_BYTES } from '@/lib/contract/parameters';
import { presign, type StoreCredentials } from './presign';

/**
 * Submitters' uploads (#33) in the bucket, for the web Worker, which can't reach it itself (`server/uploads.ts`).
 * Nothing but `uploads/<account>/<sha256>`, and reads of at most a header's length: the web app never handles the
 * bytes themselves.
 */

const KEY = /^uploads\/[0-9a-f-]{36}\/([0-9a-f]{64})$/;
const MAX_HEAD_BYTES = 64;
/** As `UPLOAD_URL_SECONDS` in `server/uploads.ts`. */
const PUT_SECONDS = 4 * 3600;

function checked(key: string): string {
  const m = KEY.exec(key);
  if (!m) throw new Error('not an upload');
  return m[1];
}

/**
 * Where to PUT exactly these bytes: their length and sha256 are signed, so the store refuses any others, and never
 * over an object that is there (`if-none-match`), as for nodes' uploads.
 */
export function placeUpload(
  store: StoreCredentials,
  key: string,
  file: { sha256: string; bytes: number },
  now: Date = new Date(),
): { url: string; headers: Record<string, string> } {
  if (checked(key) !== file.sha256) throw new Error('not this upload');
  if (!Number.isSafeInteger(file.bytes) || file.bytes < 1 || file.bytes > MAX_UPLOAD_BYTES) throw new Error('size');
  const headers = {
    'content-length': String(file.bytes),
    'if-none-match': '*',
    'x-amz-checksum-sha256': Buffer.from(file.sha256, 'hex').toString('base64'),
  };
  return { url: presign(store, 'PUT', key, PUT_SECONDS, headers, now), headers };
}

export async function uploadSize(store: StoreCredentials, key: string, send: typeof fetch = fetch) {
  checked(key);
  const res = await send(presign(store, 'HEAD', key, 300), { method: 'HEAD' });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`looking at an upload answered ${res.status}`);
  return Number(res.headers.get('content-length'));
}

export async function readUpload(
  store: StoreCredentials,
  key: string,
  start: number,
  end: number,
  send: typeof fetch = fetch,
): Promise<Uint8Array | null> {
  checked(key);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start) return null;
  if (end - start > MAX_HEAD_BYTES) return null;
  const res = await send(presign(store, 'GET', key, 300), { headers: { range: `bytes=${start}-${end - 1}` } });
  if (res.status === 404 || res.status === 416) return null;
  if (res.status !== 206 && res.status !== 200) throw new Error(`reading an upload answered ${res.status}`);
  if (res.status === 200) {
    // A store that ignored the range: read no more than asked.
    const reader = res.body?.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (reader && size < end) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.byteLength;
    }
    await reader?.cancel().catch(() => {});
    return Buffer.concat(chunks).subarray(start, end);
  }
  return new Uint8Array(await res.arrayBuffer()).subarray(0, end - start);
}

export async function removeUpload(store: StoreCredentials, key: string, send: typeof fetch = fetch) {
  checked(key);
  const res = await send(presign(store, 'DELETE', key, 300), { method: 'DELETE' });
  if (!res.ok && res.status !== 404) throw new Error(`deleting an upload answered ${res.status}`);
}
