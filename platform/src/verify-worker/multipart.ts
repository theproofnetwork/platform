import { presign, type StoreCredentials } from './presign';

/**
 * Uploads too large for one request. The Worker opens and closes them; a node
 * only gets addresses for the parts. A part isn't tied to its hash like a
 * single upload is, but whoever reads the object checks the whole.
 */

export const PART_BYTES = 256_000_000;
/** Larger than this, an upload is in parts. */
export const SINGLE_BYTES = 1_000_000_000;
/** Enough for a slow node to send all of them. */
const PART_SECONDS = 6 * 3600;

export interface Multipart {
  uploadId: string;
  partBytes: number;
  urls: string[];
}

export async function openMultipart(
  store: StoreCredentials,
  key: string,
  bytes: number,
  now: Date,
  send: typeof fetch = fetch,
): Promise<Multipart> {
  const res = await send(presign(store, 'POST', key, 300, {}, now, { uploads: '' }), { method: 'POST' });
  const uploadId = /<UploadId>([^<]+)<\/UploadId>/.exec(await res.text())?.[1];
  if (!res.ok || !uploadId) throw new Error(`opening an upload answered ${res.status}`);
  const parts = Math.ceil(bytes / PART_BYTES);
  return {
    uploadId,
    partBytes: PART_BYTES,
    urls: Array.from({ length: parts }, (_, i) =>
      presign(store, 'PUT', key, PART_SECONDS, {}, now, { partNumber: String(i + 1), uploadId }),
    ),
  };
}

/** False when the parts don't make an object. */
export async function closeMultipart(
  store: StoreCredentials,
  key: string,
  uploadId: string,
  etags: string[],
  now: Date,
  send: typeof fetch = fetch,
): Promise<boolean> {
  const parts = etags.map((e, i) => `<Part><PartNumber>${i + 1}</PartNumber><ETag>"${e}"</ETag></Part>`).join('');
  const body = `<CompleteMultipartUpload>${parts}</CompleteMultipartUpload>`;
  const url = presign(store, 'POST', key, 300, {}, now, { uploadId });
  const res = await send(url, { method: 'POST', body });
  // S3 can answer 200 and say in the body that it failed.
  return res.ok && (await res.text()).includes('<CompleteMultipartUploadResult');
}
