import 'dotenv/config';
import { getPool } from '@/db';
import { completeDueDeletions } from '@/server/deletion';

/**
 * Turns the accounts whose deletion was asked for 7 days ago or more into tombstones (`deletion.completeDueDeletions`,
 * #360). The Worker does it daily (`src/worker.ts`); this is for a host without the Worker's cron, and for running it
 * by hand. Running it more often is harmless.
 *
 *   npm run accounts:complete-deletions
 */
async function main() {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set');
  try {
    const done = await completeDueDeletions();
    console.log(`accounts:complete-deletions: ${done} account${done === 1 ? '' : 's'} deleted`);
  } finally {
    await getPool().end();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
