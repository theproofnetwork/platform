import { requireAuth } from '../auth';
import { migrateMarketsToBook, migrationCandidates } from '../book-migration';
import * as S from './book-migration-schemas';
import { parseBody, parseQuery, respond, route } from './http';

/**
 * Moving running LMSR markets to the book (issue #219): admins only. `GET` lists what can move and what a move would do;
 * `POST` moves the markets named, each in its own transaction, and says for each what happened.
 */

export const getBookMigration = route(async (req) => {
  const principal = await requireAuth(req, 'admin');
  const { marketId } = parseQuery(req, S.BookMigrationQuery);
  const items = await migrationCandidates(marketId ? [marketId] : null);
  return respond(S.BookMigrationCandidates, { items }, { principal });
});

export const postBookMigration = route(async (req) => {
  const principal = await requireAuth(req, 'admin');
  const { marketIds } = await parseBody(req, S.BookMigrationRequest);
  const results = await migrateMarketsToBook(marketIds, principal.account.id);
  return respond(
    S.BookMigrationResults,
    {
      results: results.map((r) => ({
        marketId: r.marketId,
        status: r.status,
        code: r.status === 'skipped' ? r.code : null,
        message: r.status === 'migrated' ? null : r.message,
        plan: r.status === 'migrated' ? r.plan : null,
      })),
    },
    { principal },
  );
});
