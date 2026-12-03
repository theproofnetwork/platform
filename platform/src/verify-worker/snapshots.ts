import { createHash } from 'node:crypto';
import { MAX_SOURCES_BYTES } from '@/lib/contract';
import { MAX_GENERATED_BYTES } from '@/lib/single-file';
import { snapshotKey, sourcesKey } from '@/server/snapshots/key';
import { presign, type StoreCredentials } from './presign';

/**
 * A snapshot the web app wrote itself (#137, a challenge from one Lean file), into the bucket, which only this
 * Worker may write: the bundle and its browsable copy, each under the sha256 of its bytes, computed here. A name
 * therefore always holds its own bytes, as a fetch node's upload does (`if-none-match` and the signed checksum).
 */
export async function storeSnapshot(
  store: StoreCredentials,
  bundle: { sha256: string; bytes: Uint8Array },
  sources: { sha256: string; bytes: Uint8Array },
  send: typeof fetch = fetch,
): Promise<void> {
  const files = [
    { key: snapshotKey, file: bundle, max: MAX_GENERATED_BYTES },
    { key: sourcesKey, file: sources, max: Math.min(MAX_SOURCES_BYTES, MAX_GENERATED_BYTES) },
  ];
  for (const { key, file, max } of files) {
    const bytes = file.bytes;
    if (!(bytes instanceof Uint8Array) || bytes.length < 1 || bytes.length > max) throw new Error('not a size we take');
    if (createHash('sha256').update(bytes).digest('hex') !== file.sha256)
      throw new Error('the sha256 isn’t the bytes’');
    const headers = {
      'content-length': String(bytes.length),
      'if-none-match': '*',
      'x-amz-checksum-sha256': Buffer.from(file.sha256, 'hex').toString('base64'),
    };
    const res = await send(presign(store, 'PUT', key(file.sha256), 300, headers), {
      method: 'PUT',
      headers,
      body: bytes as BodyInit,
    });
    // 412: it is there already, with these bytes.
    if (!res.ok && res.status !== 412) throw new Error(`storing a snapshot answered ${res.status}`);
  }
}
