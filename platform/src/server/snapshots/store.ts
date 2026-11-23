import { randomBytes } from 'node:crypto';
import { copyFile, link, mkdir, readFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';

/**
 * Where snapshots go: `snapshots/<bundleSha256>.bundle`, written once and never
 * changed. The runner reads the same names (`runner/src/snapshots.rs`).
 *
 * - `s3://<bucket>`: production. The bucket has versioning and Object Lock; the
 *   platform's credentials may only put objects under `snapshots/` (no read, list or
 *   delete). Credentials and region from the standard AWS variables
 *   (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_REGION`).
 * - `dir:<path>`: development and tests, the runner's `RUNNER_SNAPSHOTS=dir:<path>`.
 */
export interface SnapshotStore {
  /** Stores the bundle under its hash. Storing the same hash again is fine: the bytes are the same. */
  put(bundleSha256: string, file: string): Promise<void>;
}

export function snapshotKey(bundleSha256: string): string {
  if (!/^[0-9a-f]{64}$/.test(bundleSha256)) throw new Error('not a sha256');
  return `snapshots/${bundleSha256}.bundle`;
}

export function storeFromSpec(spec: string): SnapshotStore {
  if (spec.startsWith('s3://')) {
    const bucket = spec.slice('s3://'.length);
    if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) throw new Error(`not a bucket: ${spec}`);
    return s3Store(new S3Client({}), bucket);
  }
  if (spec.startsWith('dir:') && spec.length > 'dir:'.length) return dirStore(spec.slice('dir:'.length));
  throw new Error(`SNAPSHOT_STORE must be s3://<bucket> or dir:<path>, not ${JSON.stringify(spec)}`);
}

export function s3Store(client: S3Client, bucket: string): SnapshotStore {
  return {
    async put(bundleSha256, file) {
      try {
        await client.send(
          new PutObjectCommand({
            Bucket: bucket,
            Key: snapshotKey(bundleSha256),
            Body: await readFile(file),
            ContentType: 'application/octet-stream',
            // Object Lock needs a checksum on every upload.
            ChecksumAlgorithm: 'SHA256',
            // Never overwrite: an existing object under this name holds these bytes.
            IfNoneMatch: '*',
          }),
        );
      } catch (err) {
        const status = (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
        // 412: already there. 409: a concurrent upload of the same name, which is the same bytes.
        if (status === 412 || status === 409) return;
        throw err;
      }
    },
  };
}

export function dirStore(root: string): SnapshotStore {
  return {
    async put(bundleSha256, file) {
      const dest = path.join(root, snapshotKey(bundleSha256));
      await mkdir(path.dirname(dest), { recursive: true });
      // Copy aside, then link into place: the name appears complete or not at all.
      const tmp = `${dest}.${randomBytes(6).toString('hex')}.tmp`;
      await copyFile(file, tmp);
      try {
        await link(tmp, dest);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      } finally {
        await unlink(tmp).catch(() => {});
      }
    },
  };
}
