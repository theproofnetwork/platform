import { and, asc, eq, gt, ilike, inArray, isNotNull, ne, or } from 'drizzle-orm';
import { getDb } from '@/db';
import { challengeLinks, challenges, commentLinks, comments, markets, orders, problems } from '@/db/schema';
import { linkedPages, type LinkedPages } from '@/lib/market-links';
import { UUID } from '@/lib/paths';
import type { Db, Executor } from './ledger';
import { siteOrigin } from './site';

/**
 * Links between work (issue #18, `docs/ai-notes/search.md`): the problems a
 * challenge's description or a comment links to, recorded once, in the
 * transaction that writes the text, since neither can be edited. Which links
 * count is `lib/market-links.ts`; a link to a market, a comment or a trade
 * counts as one to the problem it is on. A link to nothing is dropped, and so
 * is a link to the text's own problem (a comment's), which says nothing about
 * how problems relate. Read by `views.listMarkets` (`linksTo`, `linkedFrom`)
 * and `comments.listCommentFeed` (`linksTo`).
 *
 * **Locks.** The links' foreign keys take `FOR KEY SHARE` on the linked
 * problems, which nothing locks more strongly than `FOR NO KEY UPDATE`, so it
 * never waits on a trade (the engine locks markets and accounts,
 * `engine.ts`, "Lock order"). Markets are never locked here. The text is
 * parsed before the transaction (`linkedPages`), so no lock waits on that.
 */

/**
 * The existing problems a text links to (`pages`, from `linkedPages`): by number
 * (`P123` in the text, issue #38), slug or id as their pages are, or through a link to a market, a comment or a
 * trade on one, except `ownProblemId`, in id order.
 */
export async function linkedProblems(pages: LinkedPages, ownProblemId: string | null, tx: Executor): Promise<string[]> {
  const { problems: problemRefs, markets: marketRefs, comments: commentIds, trades: tradeIds } = pages;
  if (problemRefs.length + marketRefs.length + commentIds.length + tradeIds.length === 0) return [];
  const problemIds = problemRefs.filter((ref) => UUID.test(ref));
  // A number (a `P123` in the text, or `/problems/123`), as `pageOfPath` gives it: digits; a slug never is.
  const problemNumbers = problemRefs.filter((ref) => /^\d+$/.test(ref)).map(Number);
  const marketIds = marketRefs.filter((ref) => UUID.test(ref));
  const named = or(
    problemRefs.length > 0 ? inArray(problems.slug, problemRefs) : undefined,
    problemIds.length > 0 ? inArray(problems.id, problemIds) : undefined,
    problemNumbers.length > 0 ? inArray(problems.number, problemNumbers) : undefined,
    marketRefs.length > 0
      ? inArray(
          problems.id,
          tx
            .select({ id: markets.problemId })
            .from(markets)
            .where(
              or(inArray(markets.slug, marketRefs), marketIds.length > 0 ? inArray(markets.id, marketIds) : undefined),
            ),
        )
      : undefined,
    // A link to a comment or a trade links the problem it is on.
    commentIds.length > 0
      ? inArray(
          problems.id,
          tx.select({ id: comments.problemId }).from(comments).where(inArray(comments.id, commentIds)),
        )
      : undefined,
    tradeIds.length > 0
      ? inArray(
          problems.id,
          tx
            .select({ id: markets.problemId })
            .from(orders)
            .innerJoin(markets, eq(markets.id, orders.marketId))
            .where(inArray(orders.id, tradeIds)),
        )
      : undefined,
  );
  // Never every problem: with nothing named there is nothing to link.
  if (!named) return [];
  const rows = await tx
    .select({ id: problems.id })
    .from(problems)
    .where(and(named, ownProblemId === null ? undefined : ne(problems.id, ownProblemId)))
    .orderBy(asc(problems.id));
  return rows.map((r) => r.id);
}

/** Records a challenge's links to `problemIds`, from {@link linkedProblems} in the same transaction. */
export async function insertChallengeLinks(challengeId: string, problemIds: string[], tx: Executor) {
  if (problemIds.length === 0) return;
  await tx
    .insert(challengeLinks)
    .values(problemIds.map((problemId) => ({ challengeId, problemId })))
    .onConflictDoNothing();
}

/** Records a comment's links to `problemIds`, from {@link linkedProblems} in the same transaction. */
export async function insertCommentLinks(commentId: string, problemIds: string[], tx: Executor) {
  if (problemIds.length === 0) return;
  await tx
    .insert(commentLinks)
    .values(problemIds.map((problemId) => ({ commentId, problemId })))
    .onConflictDoNothing();
}

/** How many texts {@link recordExistingLinks} reads at a time. */
const BATCH = 500;

/**
 * Records the links in descriptions and comments written before links were
 * kept (migration 0013), or while an older app still ran beside it. Only texts
 * that mention the site's host, in any case, are read (a link may write it as
 * `HTTPS://QedMarket.com` or with its port), and `linkedPages` decides which
 * links count. Safe to run again: a recorded link is left as it is. Returns
 * how many texts link somewhere.
 */
export async function recordExistingLinks(database: Db = getDb()): Promise<number> {
  const origin = siteOrigin();
  const host = origin ? new URL(origin).hostname : null;
  if (!origin || !host) return 0;
  const mentionsSite = `%${host.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  let linking = 0;

  let after: string | null = null;
  for (;;) {
    const page: { id: string; description: string | null }[] = await database
      .select({ id: challenges.id, description: challenges.description })
      .from(challenges)
      .where(
        and(
          isNotNull(challenges.description),
          ilike(challenges.description, mentionsSite),
          after ? gt(challenges.id, after) : undefined,
        ),
      )
      .orderBy(asc(challenges.id))
      .limit(BATCH);
    for (const c of page) {
      const found = await database.transaction(async (tx) => {
        const ids = await linkedProblems(linkedPages(c.description ?? '', origin), null, tx);
        await insertChallengeLinks(c.id, ids, tx);
        return ids.length;
      });
      if (found > 0) linking += 1;
    }
    if (page.length < BATCH) break;
    after = page[page.length - 1].id;
  }

  after = null;
  for (;;) {
    const page: { id: string; body: string; problemId: string }[] = await database
      .select({ id: comments.id, body: comments.body, problemId: comments.problemId })
      .from(comments)
      .where(and(ilike(comments.body, mentionsSite), after ? gt(comments.id, after) : undefined))
      .orderBy(asc(comments.id))
      .limit(BATCH);
    for (const c of page) {
      const found = await database.transaction(async (tx) => {
        const ids = await linkedProblems(linkedPages(c.body, origin), c.problemId, tx);
        await insertCommentLinks(c.id, ids, tx);
        return ids.length;
      });
      if (found > 0) linking += 1;
    }
    if (page.length < BATCH) break;
    after = page[page.length - 1].id;
  }
  return linking;
}
