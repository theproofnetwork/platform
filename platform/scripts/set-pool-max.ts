/**
 * The most machines a pool of verification nodes runs at once, against the database: no deploy needed (#255).
 *
 *   npm run pool:max                                  # what each pool may run now
 *   npm run pool:max -- --pool compute --max 6        # set it; the scaler reads it on its next tick
 *   npm run pool:max -- --pool compute --clear        # back to the Worker's MAX_COMPUTE_NODES / MAX_FETCH_NODES
 *
 * Lowering it only stops new starts: running machines end as they idle out or reach their maximum age. The AWS
 * account's vCPU quota is still the real ceiling (an m7i-flex.large is 2 vCPUs); this is a cost control.
 */
import 'dotenv/config';
import { eq } from 'drizzle-orm';
import { getDb, getPool } from '@/db';
import { pools } from '@/db/verify-schema';
import { MAX_MACHINES } from '@/verify-worker/scaler';

const USAGE = 'usage: npm run pool:max -- [--pool compute|fetch (--max <n> | --clear)]';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main() {
  const db = getDb();
  const pool = arg('--pool');
  if (pool === undefined) {
    const rows = await db.select().from(pools).orderBy(pools.pool);
    for (const name of ['compute', 'fetch'] as const) {
      const row = rows.find((r) => r.pool === name);
      console.log(
        row ? `${name}: at most ${row.maxNodes} (set ${row.updatedAt.toISOString()})` : `${name}: the Worker's setting`,
      );
    }
    return;
  }
  if (pool !== 'compute' && pool !== 'fetch') throw new Error(USAGE);
  if (process.argv.includes('--clear')) {
    await db.delete(pools).where(eq(pools.pool, pool));
    console.log(`${pool}: back to the Worker's setting`);
    return;
  }
  const max = Number(arg('--max'));
  if (!Number.isInteger(max) || max < 0) throw new Error(USAGE);
  if (max > MAX_MACHINES) throw new Error(`at most ${MAX_MACHINES} machines per pool (MAX_MACHINES in the scaler)`);
  const now = new Date();
  await db
    .insert(pools)
    .values({ pool, maxNodes: max, updatedAt: now })
    .onConflictDoUpdate({ target: pools.pool, set: { maxNodes: max, updatedAt: now } });
  console.log(`${pool}: at most ${max} machines from the scaler's next tick`);
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => getPool().end());
