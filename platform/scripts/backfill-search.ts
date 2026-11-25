import 'dotenv/config';
import { getDb, getPool } from '@/db';
import { rebuildActivity } from '@/server/activity';
import { fillStatements } from '@/server/challenge-source';
import { recordExistingLinks } from '@/server/links';

/**
 * Brings what search and links need (issue #18, `docs/ai-notes/search.md`) up
 * to date for the data from before migration 0005. Run it once after deploying
 * it, when the new app is up:
 *
 *   - the statements of older challenges, so search finds them by their Lean statement;
 *   - the links in older descriptions and comments;
 *   - every market's activity numbers again, which also counts the trades and
 *     comments the old app took between the migration and its restart.
 *
 * Safe to run again.
 *
 *   npm run search:backfill
 */
async function main() {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set');
  try {
    const db = getDb();
    const statements = await fillStatements({ db });
    const linking = await recordExistingLinks(db);
    await rebuildActivity(db);
    console.log(
      `search:backfill: statements filled: ${statements}; descriptions and comments linking markets: ${linking}; activity recomputed`,
    );
  } finally {
    await getPool().end();
  }
}

main().catch((err) => {
  // Drizzle wraps a database error; its cause says what went wrong.
  console.error(
    err instanceof Error ? (err.cause instanceof Error ? `${err.message}\n${err.cause.message}` : err.message) : err,
  );
  process.exit(1);
});
