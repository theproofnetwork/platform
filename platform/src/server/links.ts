import { and, asc, eq, gt, inArray, isNotNull, like, ne, or } from 'drizzle-orm';
import { getDb } from '@/db';
import { challengeLinks, challenges, commentLinks, comments, markets, orders } from '@/db/schema';
import { linkedPages, type LinkedPages } from '@/lib/market-links';
import { UUID } from '@/lib/paths';
import type { Db, Executor } from './ledger';
import { siteOrigin } from './site';

/**
 * Links between work (issue #18, `docs/ai-notes/search.md`): the markets a
 * challenge's description or a comment links to, recorded once, in the
 * transaction that writes the text, since neither can be edited. Which links
 * count is `lib/market-links.ts`; a link to no market is dropped, and so is a
 * link to a market on the text's own challenge, which says nothing about how
 * statements relate. Read by `views.listMarkets` (`linksTo`, `linkedFrom`) and
 * `comments.listCommentFeed` (`linksTo`).
 *
 * **Lock order.** The engine locks a market's row before any account's
 * (`engine.ts`, "Lock order"). Inserting a comment or a challenge locks its
 * author's account through the foreign key, and inserting its links would then
 * lock the linked markets after it: a trade by the author on a linked market
 * would deadlock with that. So {@link lockLinkedMarkets} runs first, before the
 * transaction touches any account. The text is parsed before the transaction
 * (`linkedPages`), so no lock waits on that.
 */

/**
 * The existing markets a text links to (`pages`, from `linkedPages`), by slug or
 * by id as their pages are, or through a link to a comment or a trade on one,
 * except those on `ownChallengeId`, locked `FOR KEY SHARE` in id order: what the
 * links' foreign keys take anyway, taken before any account row.
 */
export async function lockLinkedMarkets(
  pages: LinkedPages,
  ownChallengeId: string | null,
  tx: Executor,
): Promise<string[]> {
  const { markets: refs, comments: commentIds, trades: tradeIds } = pages;
  if (refs.length + commentIds.length + tradeIds.length === 0) return [];
  const ids = refs.filter((ref) => UUID.test(ref));
  const named = or(
    refs.length > 0 ? inArray(markets.slug, refs) : undefined,
    ids.length > 0 ? inArray(markets.id, ids) : undefined,
    // A link to a comment or a trade links the market it is on.
    commentIds.length > 0
      ? inArray(markets.id, tx.select({ id: comments.marketId }).from(comments).where(inArray(comments.id, commentIds)))
      : undefined,
    tradeIds.length > 0
      ? inArray(markets.id, tx.select({ id: orders.marketId }).from(orders).where(inArray(orders.id, tradeIds)))
      : undefined,
  );
  // Never every market: with nothing named there is nothing to lock.
  if (!named) return [];
  const rows = await tx
    .select({ id: markets.id })
    .from(markets)
    .where(and(named, ownChallengeId === null ? undefined : ne(markets.challengeId, ownChallengeId)))
    .orderBy(asc(markets.id))
    .for('key share');
  return rows.map((r) => r.id);
}

/** Records a challenge's links to `marketIds`, from {@link lockLinkedMarkets} in the same transaction. */
export async function insertChallengeLinks(challengeId: string, marketIds: string[], tx: Executor) {
  if (marketIds.length === 0) return;
  await tx
    .insert(challengeLinks)
    .values(marketIds.map((marketId) => ({ challengeId, marketId })))
    .onConflictDoNothing();
}

/** Records a comment's links to `marketIds`, from {@link lockLinkedMarkets} in the same transaction. */
export async function insertCommentLinks(commentId: string, marketIds: string[], tx: Executor) {
  if (marketIds.length === 0) return;
  await tx
    .insert(commentLinks)
    .values(marketIds.map((marketId) => ({ commentId, marketId })))
    .onConflictDoNothing();
}

/** How many texts {@link recordExistingLinks} reads at a time. */
const BATCH = 500;

/**
 * Records the links in descriptions and comments written before links were
 * kept (migration 0005), or while an older app still ran beside it. Only texts
 * that mention the site's own address are read. Safe to run again: a recorded
 * link is left as it is. Returns how many texts link somewhere.
 */
export async function recordExistingLinks(database: Db = getDb()): Promise<number> {
  const origin = siteOrigin();
  if (!origin) return 0;
  const mentionsSite = `%${origin.replace(/[\\%_]/g, (c) => `\\${c}`)}/%`;
  let linking = 0;

  let after: string | null = null;
  for (;;) {
    const page: { id: string; description: string | null }[] = await database
      .select({ id: challenges.id, description: challenges.description })
      .from(challenges)
      .where(
        and(
          isNotNull(challenges.description),
          like(challenges.description, mentionsSite),
          after ? gt(challenges.id, after) : undefined,
        ),
      )
      .orderBy(asc(challenges.id))
      .limit(BATCH);
    for (const c of page) {
      const found = await database.transaction(async (tx) => {
        const ids = await lockLinkedMarkets(linkedPages(c.description ?? '', origin), c.id, tx);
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
    const page: { id: string; body: string; challengeId: string }[] = await database
      .select({ id: comments.id, body: comments.body, challengeId: markets.challengeId })
      .from(comments)
      .innerJoin(markets, eq(markets.id, comments.marketId))
      .where(and(like(comments.body, mentionsSite), after ? gt(comments.id, after) : undefined))
      .orderBy(asc(comments.id))
      .limit(BATCH);
    for (const c of page) {
      const found = await database.transaction(async (tx) => {
        const ids = await lockLinkedMarkets(linkedPages(c.body, origin), c.challengeId, tx);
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
