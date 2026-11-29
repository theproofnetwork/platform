import 'dotenv/config';
import { getDb, getPool } from '@/db';
import { backfillBrowsableCopies } from '@/server/snapshots/backfill';
import { storeFromSpec } from '@/server/snapshots/store';

/**
 * Makes the browsable copy (#148) of every challenge and submission that has a stored snapshot but no copy, from
 * its bundle in the store, and records it. Run it once after deploying #148, with credentials that may read and
 * write `snapshots/` in the bucket:
 *
 *   SNAPSHOT_STORE=s3://<bucket> AWS_ENDPOINT_URL_S3=https://<account>.r2.cloudflarestorage.com \
 *   AWS_ACCESS_KEY_ID=… AWS_SECRET_ACCESS_KEY=… AWS_REGION=auto DATABASE_URL=… npm run sources:backfill
 *
 * Or `SNAPSHOT_STORE=dir:<path>` for a local store. Safe to run again.
 */
async function main() {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set');
  const spec = process.env.SNAPSHOT_STORE;
  if (!spec || spec === 'queue') throw new Error('SNAPSHOT_STORE must be s3://<bucket> or dir:<path>');
  try {
    const counts = await backfillBrowsableCopies(getDb(), storeFromSpec(spec), { log: (l) => console.log(l) });
    console.log(
      `sources:backfill: made ${counts.made}; bundle missing ${counts.missing}; tree digest not the snapshot's ${counts.mismatched}; failed ${counts.failed}`,
    );
    if (counts.failed > 0) process.exitCode = 1;
  } finally {
    await getPool().end();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
