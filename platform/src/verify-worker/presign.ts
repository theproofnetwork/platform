import { createHash, createHmac } from 'node:crypto';

export interface StoreCredentials {
  /** `https://<account>.r2.cloudflarestorage.com` */
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
}

/**
 * A presigned S3 URL (SigV4). `headers` are signed, so the request must carry
 * exactly these: that is how an upload is tied to its bytes.
 */
export function presign(
  store: StoreCredentials,
  method: 'GET' | 'HEAD' | 'PUT' | 'POST' | 'DELETE',
  key: string,
  expiresSeconds: number,
  headers: Record<string, string> = {},
  now: Date = new Date(),
  parameters: Record<string, string> = {},
): string {
  if (!/^[A-Za-z0-9/_.-]+$/.test(key) || key.split('/').some((p) => p === '' || p === '.' || p === '..')) {
    throw new Error(`not a key: ${key}`);
  }
  const { host } = new URL(store.endpoint);
  const stamp = now.toISOString().replace(/[-:]|\.\d+/g, '');
  const day = stamp.slice(0, 8);
  const scope = `${day}/auto/s3/aws4_request`;
  const all: Record<string, string> = { host };
  for (const [name, value] of Object.entries(headers)) all[name.toLowerCase()] = value.trim();
  const names = Object.keys(all).sort();
  const query = [
    ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
    ['X-Amz-Content-Sha256', 'UNSIGNED-PAYLOAD'],
    ['X-Amz-Credential', `${store.accessKeyId}/${scope}`],
    ['X-Amz-Date', stamp],
    ['X-Amz-Expires', String(expiresSeconds)],
    ['X-Amz-SignedHeaders', names.join(';')],
    ...Object.entries(parameters),
  ]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join('&');
  const path = `/${store.bucket}/${key}`;
  const canonical = [
    method,
    path,
    query,
    ...names.map((n) => `${n}:${all[n]}`),
    '',
    names.join(';'),
    'UNSIGNED-PAYLOAD',
  ].join('\n');
  const toSign = ['AWS4-HMAC-SHA256', stamp, scope, createHash('sha256').update(canonical).digest('hex')].join('\n');
  const hmac = (k: string | Buffer, d: string) => createHmac('sha256', k).update(d).digest();
  const signingKey = hmac(hmac(hmac(hmac(`AWS4${store.secretAccessKey}`, day), 'auto'), 's3'), 'aws4_request');
  const signature = createHmac('sha256', signingKey).update(toSign).digest('hex');
  return `${store.endpoint}${path}?${query}&X-Amz-Signature=${signature}`;
}
