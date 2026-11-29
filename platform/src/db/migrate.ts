import 'dotenv/config';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { applyGrants } from './grants';
import { createDb, createPool } from './index';

/**
 * Migrations run as their own step, never at container start: two app
 * replicas racing the same DDL is a bad morning.
 */
async function main() {
  const url = process.argv[2] ?? process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set');
  const pool = createPool(url);
  try {
    const { rows } = await pool.query<{ available: boolean }>(
      "select exists (select 1 from pg_available_extensions where name = 'vector') as available",
    );
    if (!rows[0]?.available) {
      throw new Error(
        'pgvector is unavailable on the target database. Install pgvector before migrating. For infra/postgres, build the database image and recreate the service during maintenance. See docs/ai-notes/search-rollout.md.',
      );
    }
    await migrate(createDb(pool), { migrationsFolder: 'drizzle' });
    await applyGrants(pool);
  } finally {
    await pool.end();
  }
  console.log(`migrations applied to ${url.replace(/:\/\/[^@]*@/, '://***@')}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
