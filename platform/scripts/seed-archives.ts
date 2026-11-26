/**
 * Loads packages that were compiled elsewhere into a verifier's archives, as if a run had
 * built them: our own Mathlib build instead of ten hours of compute (issue #14). Only for
 * files we compiled ourselves: what is in an archive decides what challenges on it mean.
 *
 *   scripts/dev-db.sh npx tsx --env-file=.env scripts/seed-archives.ts \
 *       <verifier slug> <items.json> <lock.json> <packages> [--write]
 *
 * items.json: what the verifier's `plan` step made for a package that imports what is wanted.
 * lock.json: [{url, commit}], the repositories in the order `items` refer to them.
 * packages: a folder with one package per item, by the item's `key.name`, as its archive would be.
 * Without --write it only says what it would do. A test run must follow: if Lake doesn't accept
 * the files, builds on them fail.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { and, eq } from 'drizzle-orm';
import { getDb, getPool } from '@/db';
import { verifiers } from '@/db/schema';
import { archives, fetches, type Run } from '@/db/verify-schema';
import { Items, type StepReport } from '@/lib/contract';
import { plan } from '@/lib/contract/expand';
import { archiveKey, archiveObject } from '@/server/compute/archive';
import { closeMultipart, openMultipart, PART_BYTES, SINGLE_BYTES } from '@/verify-worker/multipart';
import { presign } from '@/verify-worker/presign';

const [slug, itemsFile, lockFile, packages, write] = process.argv.slice(2);
const e = process.env as Record<string, string>;
const store = {
  endpoint: `https://${e.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  bucket: e.R2_BUCKET,
  accessKeyId: e.R2_ACCESS_KEY_ID,
  secretAccessKey: e.R2_SECRET_ACCESS_KEY,
};

async function upload(object: string, path: string, bytes: number): Promise<void> {
  const now = new Date();
  if (bytes <= SINGLE_BYTES) {
    const headers = { 'content-length': String(bytes) };
    const url = presign(store, 'PUT', object, 3600, headers, now);
    const res = await fetch(url, { method: 'PUT', headers, body: readFileSync(path) });
    if (!res.ok) throw new Error(`upload answered ${res.status}`);
    return;
  }
  const parts = await openMultipart(store, object, bytes, now);
  const file = openSync(path, 'r');
  const etags: string[] = [];
  for (const [i, url] of parts.urls.entries()) {
    const part = Buffer.alloc(Math.min(PART_BYTES, bytes - i * PART_BYTES));
    readSync(file, part, 0, part.length, i * PART_BYTES);
    for (let tries = 1; ; tries++) {
      const res = await fetch(url, { method: 'PUT', body: part }).catch(() => null);
      if (res?.ok) {
        etags.push(res.headers.get('etag')!.replaceAll('"', ''));
        break;
      }
      if (tries === 5) throw new Error(`part ${i} failed`);
    }
  }
  if (!(await closeMultipart(store, object, parts.uploadId, etags, now))) throw new Error('the upload failed');
}

/** As the executor packs a directory (`executor/src/trees.rs`). */
function pack(dir: string, to: string): void {
  const command =
    'tar -c --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner --mode=u=rwX,go=rX --format=gnu ' +
    '--exclude=./.git --exclude=./.lake/config -C "$1" . | zstd -q -T0 -3 -f -o "$2"';
  const done = spawnSync('bash', ['-o', 'pipefail', '-c', command, 'pack', dir, to], { stdio: 'inherit' });
  if (done.status !== 0) throw new Error(`packing ${dir} failed`);
}

async function sha256(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

async function main() {
  const db = getDb();
  const [verifier] = await db.select().from(verifiers).where(eq(verifiers.slug, slug));
  if (!verifier?.manifest) throw new Error('no such verifier');
  const items = Items.parse(JSON.parse(readFileSync(itemsFile, 'utf8')));
  const lock = [];
  for (const { url, commit } of JSON.parse(readFileSync(lockFile, 'utf8')) as { url: string; commit: string }[]) {
    const [row] = await db
      .select()
      .from(fetches)
      .where(and(eq(fetches.repoUrl, url), eq(fetches.commit, commit), eq(fetches.keepFile, '')));
    if (!row?.result || 'error' in row.result) throw new Error(`${url} at ${commit} was never fetched here`);
    lock.push({ url, commit, sha256: row.result.sha256, bundleSha256: row.result.bundleSha256 });
  }

  // What the run's nodes would have reported.
  const ok = { kind: 'exited', code: 0 } as const;
  const json = (step: string, name: string, value: unknown): StepReport => ({
    step,
    end: ok,
    outputs: [{ name, sha256: '0'.repeat(64), bytes: 1, value: value as never }],
  });
  const reports: StepReport[] = [
    json('ask', 'wanted', []),
    json('src', 'lock', lock),
    ...lock.map((l, i) => ({
      step: `src-${i}`,
      end: ok,
      outputs: [{ name: 'bundle', sha256: l.bundleSha256, bytes: 1 }],
    })),
    json('plan', 'items', items),
  ];
  const run = { payload: { manifest: verifier.manifest, inputs: {}, params: {}, resources: {} } } as unknown as Run;
  const entry = plan(verifier.manifest.entrypoints.verify, reports);

  for (const [i, item] of items.entries()) {
    const name = (item.key as { name: string }).name;
    const step = entry.steps.find((s) => s.name === `deps-${i}`);
    const key = step && archiveKey(run, entry, step, reports);
    if (!key) throw new Error(`no key for ${name}`);
    const dir = join(packages, name);
    const missing = item.wants.filter((w) => !existsSync(join(dir, w)));
    if (missing.length > 0) throw new Error(`${name} lacks ${missing.length} files, such as ${missing[0]}`);
    const [known] = await db.select().from(archives).where(eq(archives.key, key));
    const complete = known && item.wants.every((w) => known.has.includes(w));
    console.log(name, key.slice(0, 12), complete ? 'is there' : `${item.wants.length} files`);
    if (complete || write !== '--write') continue;
    const packed = join(packages, `${name}.tar.zst`);
    pack(dir, packed);
    const digest = await sha256(packed);
    const bytes = statSync(packed).size;
    await upload(archiveObject(key, digest), packed, bytes);
    const row = {
      sha256: digest,
      bytes: BigInt(bytes),
      has: item.wants,
      usedAt: new Date(),
      madeAt: new Date(),
      complete: true,
    };
    await db
      .insert(archives)
      .values({ key, ...row })
      .onConflictDoUpdate({ target: archives.key, set: row });
    console.log('  loaded', (bytes / 1e6).toFixed(0), 'MB');
  }
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => getPool().end());
