import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { and, asc, eq, gt, isNotNull, isNull } from 'drizzle-orm';
import { challenges, submissions } from '@/db/schema';
import type { Db } from '../ledger';
import { archiveFromBundle } from './git';
import type { SnapshotStore } from './store';

/**
 * The browsable copy (#148) of every challenge and submission whose snapshot is stored but that has none: taken
 * before the copies were, or by an older fetch node. Made from the stored bundle (`snapshots/<bundle>.bundle`), as
 * a fetch node would make it, and stored next to it (`snapshots/<sha256>.files.tar`), where the bucket lock keeps
 * it. A bundle whose tree digest isn't the one recorded with the snapshot is left alone and counted. Safe to run
 * again: rows that have a copy are skipped.
 */
export interface BackfillCounts {
  made: number;
  /** No bundle in the store. */
  missing: number;
  /** The bundle's tree digest isn't the snapshot's. */
  mismatched: number;
  failed: number;
}

type Row = { id: string; commit: string | null; sha256: string | null; bundleSha256: string | null };

export async function backfillBrowsableCopies(
  db: Db,
  store: SnapshotStore,
  options: { batch?: number; log?: (line: string) => void } = {},
): Promise<BackfillCounts> {
  const counts: BackfillCounts = { made: 0, missing: 0, mismatched: 0, failed: 0 };
  const batch = options.batch ?? 50;
  const log = options.log ?? (() => {});
  for (const table of [challenges, submissions] as const) {
    for (let after: string | null = null; ;) {
      const rows: Row[] = await db
        .select({ id: table.id, commit: table.commit, sha256: table.sha256, bundleSha256: table.bundleSha256 })
        .from(table)
        .where(and(isNotNull(table.bundleSha256), isNull(table.sourcesSha256), after ? gt(table.id, after) : undefined))
        .orderBy(asc(table.id))
        .limit(batch);
      for (const row of rows) {
        const result: Outcome = await copyOf(store, row).catch((err: Error) => {
          log(`${row.id}: ${err.message}`);
          return 'failed' as const;
        });
        if (typeof result === 'string') {
          counts[result] += 1;
          if (result !== 'failed') log(`${row.id}: ${result}`);
          continue;
        }
        await db.update(table).set({ sourcesSha256: result.sha256 }).where(eq(table.id, row.id));
        counts.made += 1;
      }
      if (rows.length < batch) break;
      after = rows[rows.length - 1].id;
    }
  }
  return counts;
}

type Outcome = { sha256: string } | 'missing' | 'mismatched' | 'failed';

async function copyOf(store: SnapshotStore, row: Row): Promise<Outcome> {
  if (!row.bundleSha256 || !row.commit) return 'missing';
  const dir = await mkdtemp(path.join(tmpdir(), 'pxk-'));
  try {
    const bundle = path.join(dir, 'snapshot.bundle');
    if (!(await store.getBundle(row.bundleSha256, bundle))) return 'missing';
    const { archive, digest } = await archiveFromBundle(bundle, row.commit);
    if (row.sha256 && digest !== row.sha256) return 'mismatched';
    const sha256 = createHash('sha256').update(archive).digest('hex');
    const file = path.join(dir, 'files.tar');
    await writeFile(file, archive);
    await store.putSources(sha256, file);
    return { sha256 };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
