import { indexSearchDocuments, queueSearchBackfill } from '@/server/search-index';
import 'dotenv/config';
import { getDb, getPool } from '@/db';
import { fillStatements } from '@/server/challenge-source';
import { recordExistingLinks } from '@/server/links';
import { recordParticipants } from '@/server/participants';

/**
 * Brings what search and links need (issue #18, `docs/ai-notes/search.md`) up
 * to date for the data from before migration 0013. Run it once after deploying
 * it, when the new app is up:
 *
 *   - the statements of older challenges, so search finds them by their Lean statement;
 *   - the links in older descriptions and comments;
 * *   - who took part in each problem, which also counts the trades and comments
 *     the old app took between the migration and its restart.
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
    const participants = await recordParticipants(db);
    await queueSearchBackfill(db);
    let documents = 0;
    for (;;) {
      const n = await indexSearchDocuments(db);
      documents += n;
      if (!n) break;
    }
    console.log(`search documents indexed: ${documents}; embeddings will be filled by the Worker cron`);
    console.log(
      `search:backfill: statements filled: ${statements}; descriptions and comments linking problems: ${linking}; participants recorded: ${participants}`,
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
