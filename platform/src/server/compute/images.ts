import { and, asc, count, eq, gt, inArray, lte } from 'drizzle-orm';
import { images, outbox } from '@/db/verify-schema';
import type { ImageReport, Manifest } from '@/lib/contract';
import type { Db, Executor } from '../ledger';

/**
 * Copies of verifiers' images. A market keeps its verifier forever, so its
 * images must not depend on their author's registry. Fetch nodes copy them
 * once, as one file system each, and the nodes that run them read the copy.
 */

/** Registries anyone can publish on. A fetch node talks to these and no others for an image. */
const REGISTRIES = ['ghcr.io', 'docker.io', 'quay.io', 'registry.gitlab.com', 'public.ecr.aws'];
/** Long enough for an image at its limit; never renewed. */
export const IMAGE_LEASE_MS = 3_600_000;
const MAX_FAILURES = 3;

export function digestOf(image: string): string {
  return image.slice(image.lastIndexOf('@sha256:') + '@sha256:'.length);
}

/** All images of a manifest. */
export function imagesOf(manifest: Manifest): string[] {
  return [...new Set(Object.values(manifest.entrypoints).flatMap((e) => e.steps.map((s) => s.image)))];
}

/** Why an image can't be copied, or null. */
export function refusedImage(image: string): string | null {
  const host = image.split('/')[0];
  return REGISTRIES.includes(host) ? null : `images must be on one of ${REGISTRIES.join(', ')}, and name it`;
}

/** Asks for copies of images. A failed one is tried again. */
export async function wantImages(
  tx: Executor,
  names: string[],
  now: Date = new Date(),
  onlyNew = false,
): Promise<void> {
  for (const name of names) {
    const digest = digestOf(name);
    await tx.insert(images).values({ digest, name, createdAt: now }).onConflictDoNothing();
    if (onlyNew) continue;
    await tx
      .update(images)
      .set({ name, status: 'queued', failures: 0, error: null })
      .where(and(eq(images.digest, digest), eq(images.status, 'failed')));
  }
}

export type ImagesState = { state: 'ready' } | { state: 'preparing' } | { state: 'failed'; error: string };

/** How the copies of a manifest's images are doing. */
export async function imagesState(database: Executor, manifest: Manifest): Promise<ImagesState> {
  const wanted = imagesOf(manifest).map(digestOf);
  const rows = await database.select().from(images).where(inArray(images.digest, wanted));
  const failed = rows.find((r) => r.status === 'failed');
  if (failed) return { state: 'failed', error: `${failed.name}: ${failed.error ?? 'could not be copied'}` };
  const done = rows.filter((r) => r.status === 'done').length;
  return { state: done === wanted.length ? 'ready' : 'preparing' };
}

/** The copies there are, by digest. */
export async function copiesOf(database: Executor, names: string[]) {
  const digests = [...new Set(names.map(digestOf))];
  if (digests.length === 0) return [];
  const rows = await database
    .select()
    .from(images)
    .where(and(inArray(images.digest, digests), eq(images.status, 'done')));
  return rows.flatMap((r) => (r.sha256 ? [{ digest: r.digest, sha256: r.sha256 }] : []));
}

export function imageKey(digest: string, sha256: string): string {
  return `images/${digest}/${sha256}.tar`;
}

export async function leaseImage(database: Db, now: Date = new Date()) {
  return database.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(images)
      .where(eq(images.status, 'queued'))
      .orderBy(asc(images.createdAt))
      .limit(1)
      .for('update', { skipLocked: true });
    if (!row) return null;
    const [leased] = await tx
      .update(images)
      .set({ status: 'leased', leaseNo: row.leaseNo + 1, leasedUntil: new Date(now.getTime() + IMAGE_LEASE_MS) })
      .where(eq(images.digest, row.digest))
      .returning();
    return leased;
  });
}

const heldBy = (digest: string, leaseNo: number, now: Date) =>
  and(eq(images.digest, digest), eq(images.status, 'leased'), eq(images.leaseNo, leaseNo), gt(images.leasedUntil, now));

export async function holdsImage(database: Db, digest: string, leaseNo: number, now: Date): Promise<boolean> {
  const [row] = await database
    .select({ n: count() })
    .from(images)
    .where(heldBy(digest, leaseNo, now));
  return row.n > 0;
}

/** Ends a lease; null: the node couldn't do it. False when the lease is over. */
export async function endImage(
  database: Db,
  digest: string,
  leaseNo: number,
  report: ImageReport | null,
  now: Date = new Date(),
): Promise<boolean> {
  return database.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(images)
      .where(heldBy(digest, leaseNo, now))
      .for('update');
    if (!row) return false;
    if (report?.kind === 'copied') {
      await tx
        .update(images)
        .set({ status: 'done', sha256: report.sha256, bytes: BigInt(report.bytes), endedAt: now })
        .where(eq(images.digest, digest));
    } else if (report) {
      await tx
        .update(images)
        .set({ status: 'failed', error: report.error, endedAt: now })
        .where(eq(images.digest, digest));
    } else {
      await tx.update(images).set(again(row.failures, now)).where(eq(images.digest, digest));
    }
    return true;
  });
}

/** Queues copies again whose node was lost. Returns how many. */
export async function expireImages(database: Db, now: Date = new Date()): Promise<number> {
  return database.transaction(async (tx) => {
    const lost = await tx
      .select()
      .from(images)
      .where(and(eq(images.status, 'leased'), lte(images.leasedUntil, now)))
      .for('update', { skipLocked: true });
    for (const row of lost) await tx.update(images).set(again(row.failures, now)).where(eq(images.digest, row.digest));
    return lost.length;
  });
}

/** So many bad copies of an image, and nodes take it from its registry. */
const MAX_BAD = 3;

/**
 * A node found that a copy isn't what the image's digest says. It is made
 * again, a few times. That isn't a failure of the image, and operators are told.
 * False when it isn't the copy in use (nothing is done then).
 */
export async function copyAgain(tx: Executor, digest: string, sha256: string, now: Date): Promise<boolean> {
  const bad = and(eq(images.digest, digest), eq(images.sha256, sha256), eq(images.status, 'done'));
  const [row] = await tx.select().from(images).where(bad).for('update');
  if (!row) return false;
  await tx.insert(outbox).values({ kind: 'image.bad', createdAt: now });
  console.error(JSON.stringify({ level: 'error', msg: 'a copy of an image is bad', image: row.name, sha256 }));
  await tx
    .update(images)
    .set({ status: row.bad + 1 < MAX_BAD ? 'queued' : 'done', sha256: null, bad: row.bad + 1 })
    .where(eq(images.digest, digest));
  return true;
}

function again(failures: number, now: Date) {
  return failures + 1 >= MAX_FAILURES
    ? { status: 'failed' as const, failures: failures + 1, error: 'image_failed', endedAt: now }
    : { status: 'queued' as const, failures: failures + 1 };
}
