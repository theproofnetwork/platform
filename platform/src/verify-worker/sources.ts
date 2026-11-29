import { sourcesKey } from '@/server/snapshots/key';
import { MAX_READ } from '@/server/snapshots/source-archive';
import { presign, type StoreCredentials } from './presign';

/**
 * A range of a browsable copy (#148) from the bucket, for the web Worker, which can't read it itself. Nothing but
 * `snapshots/<sha256>.files.tar`, and at most `MAX_READ` bytes at once.
 */
export async function readSources(
  store: StoreCredentials,
  sha256: string,
  start: number,
  end: number,
  send: typeof fetch = fetch,
): Promise<Uint8Array | null> {
  if (!/^[0-9a-f]{64}$/.test(sha256)) return null;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start) return null;
  if (end - start > MAX_READ) return null;
  const res = await send(presign(store, 'GET', sourcesKey(sha256), 300), {
    headers: { range: `bytes=${start}-${end - 1}` },
  });
  if (res.status === 404 || res.status === 416) return null;
  if (res.status !== 206 && res.status !== 200) throw new Error(`reading a browsable copy answered ${res.status}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  // A store that ignored the range sent everything.
  return res.status === 200 ? bytes.subarray(start, end) : bytes;
}
