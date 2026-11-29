import { randomBytes } from 'node:crypto';
import { copyFile, link, mkdir, open, readFile, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { snapshotKey, sourcesKey } from './key';
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';

/**
 * Where snapshots go: `snapshots/<bundleSha256>.bundle`, and the browsable copy
 * of their text files next to them, `snapshots/<sha256>.files.tar` (#148); each written
 * once and never changed.
 *
 * - `s3://<bucket>`: production. The bucket has versioning and Object Lock; the
 *   platform's credentials may only put objects under `snapshots/` (no read, list or
 *   delete). Credentials and region from the standard AWS variables
 *   (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_REGION`).
 * - `dir:<path>`: development and tests.
 */
export interface SnapshotStore {
  /** Stores the bundle under its hash. Storing the same hash again is fine: the bytes are the same. */
  put(bundleSha256: string, file: string): Promise<void>;
  /** Stores a browsable copy under its hash, likewise. */
  putSources(sha256: string, file: string): Promise<void>;
  /** Bytes `start` to `end` (exclusive) of a browsable copy; null when it isn't there. */
  readSources(sha256: string, start: number, end: number): Promise<Uint8Array | null>;
  /** Copies a stored bundle to `file` (the backfill of browsable copies); false when it isn't there. */
  getBundle(bundleSha256: string, file: string): Promise<boolean>;
}

export { snapshotKey, sourcesKey };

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
  const put = async (key: string, file: string) => {
    try {
      await client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: key,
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
  };
  return {
    put: (bundleSha256, file) => put(snapshotKey(bundleSha256), file),
    putSources: (sha256, file) => put(sourcesKey(sha256), file),
    async getBundle(bundleSha256, file) {
      try {
        const res = await client.send(new GetObjectCommand({ Bucket: bucket, Key: snapshotKey(bundleSha256) }));
        if (!res.Body) return false;
        await writeFile(file, await res.Body.transformToByteArray());
        return true;
      } catch (err) {
        const status = (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
        if (status === 404) return false;
        throw err;
      }
    },
    async readSources(sha256, start, end) {
      try {
        const res = await client.send(
          new GetObjectCommand({ Bucket: bucket, Key: sourcesKey(sha256), Range: `bytes=${start}-${end - 1}` }),
        );
        return res.Body ? await res.Body.transformToByteArray() : null;
      } catch (err) {
        const status = (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
        if (status === 404 || status === 403 || status === 416) return null;
        throw err;
      }
    },
  };
}

export function dirStore(root: string): SnapshotStore {
  const put = async (key: string, file: string) => {
    const dest = path.join(root, key);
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
  };
  return {
    put: (bundleSha256, file) => put(snapshotKey(bundleSha256), file),
    putSources: (sha256, file) => put(sourcesKey(sha256), file),
    async getBundle(bundleSha256, file) {
      try {
        await copyFile(path.join(root, snapshotKey(bundleSha256)), file);
        return true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
        throw err;
      }
    },
    async readSources(sha256, start, end) {
      let handle;
      try {
        handle = await open(path.join(root, sourcesKey(sha256)), 'r');
      } catch {
        return null;
      }
      try {
        const buffer = Buffer.alloc(Math.max(0, end - start));
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
        return buffer.subarray(0, bytesRead);
      } finally {
        await handle.close();
      }
    },
  };
}
