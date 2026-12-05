import { and, desc, eq } from 'drizzle-orm';
import { getDb } from '@/db';
import { user } from '@/db/auth-schema';
import {
  accounts,
  challenges,
  markets,
  pendingMarkets,
  problems,
  verifiers,
  type Challenge,
  type PendingMarket,
  type Verifier,
} from '@/db/schema';
import { renderMail } from '@/lib/mail-html';
import { marketPath, pendingMarketPath } from '@/lib/paths';
import { MARKET_OPENING_BARRED_MESSAGE, marketOpeningBarred } from '@/lib/staff';
import { ApiError } from './api/errors';
import { checkState, requireChecked } from './compute/challenge';
import {
  chosenCollateralMicro,
  createMarket,
  marketCollateralMicro,
  marketGiftAvailable,
  marketSponsoredCollateral,
  requireMarketGift,
  requireUnsolved,
} from './engine';
import { EngineError } from './errors';
import * as events from './events';
import type { Db, Executor } from './ledger';
import { sendMail } from './mail';
import { requireCurrent } from './verifier-deprecation';
import { pageUrl, siteOrigin } from './site';

/**
 * Pending markets (issue #72): a market asked for while the verifier still
 * checks its challenge (`compute/challenge.ts`). Instead of making the creator
 * wait and ask again, the request is kept and the market opens by itself when
 * the check passes: right after it, from the outbox (`compute/outbox.ts`), and
 * at the latest with the next minute's cron. A check that fails, a due date
 * that passes first, or a creator who can no longer pay ends it as `failed`,
 * with an API error code and message. The creator is mailed either way.
 *
 * Nothing is charged while it waits: the collateral is paid when the market
 * opens, as for any market, and it is the one the creator chose (issue #386),
 * kept in `collateral_micro`. Only the check itself is paid for from the
 * creator's verification quota, when it starts.
 */

export interface AskForMarket {
  creatorId: string;
  challenge: Challenge;
  verifier: Verifier;
  problemId?: string;
  dueAt: Date;
  slug?: string;
  /** What the creator puts in (issue #386); by default the usual collateral, as it is when the market opens. */
  collateralMicro?: bigint;
  requireGift?: boolean;
}

/**
 * Keep a market to open once its challenge is checked. What can be refused
 * now is refused now: a due date in the past, a solved challenge, a market
 * that already exists, a balance below the collateral. Asking again for the
 * same one while it is checked returns the one already kept.
 */
export async function askForMarket(
  input: AskForMarket,
  database: Db = getDb(),
  now: Date = new Date(),
): Promise<PendingMarket> {
  if (!(input.dueAt.getTime() > now.getTime())) {
    throw new EngineError('invalid_due_date', 'the due date must be in the future');
  }
  await requireCurrent(database, input.verifier.id);
  await requireUnsolved(database, input.challenge.id, input.verifier.id);
  const [existing] = await database
    .select({ id: markets.id })
    .from(markets)
    .where(
      and(
        eq(markets.challengeId, input.challenge.id),
        eq(markets.verifierId, input.verifier.id),
        eq(markets.dueAt, input.dueAt),
      ),
    );
  if (existing) {
    throw new EngineError('market_exists', 'a market on this challenge, verifier and due date already exists');
  }
  const [creator] = await database.select().from(accounts).where(eq(accounts.id, input.creatorId));
  const collateral = chosenCollateralMicro(input.collateralMicro);
  const giftAvailable = creator !== undefined && marketGiftAvailable(creator);
  if (input.requireGift) requireMarketGift(giftAvailable);
  const creatorCollateral = collateral - (giftAvailable ? marketCollateralMicro() : 0n);
  if (!creator || creator.balanceMicro < creatorCollateral) {
    throw new EngineError('insufficient_balance', 'your balance is below the collateral a market needs', {
      collateralMicro: creatorCollateral.toString(),
    });
  }
  const values = {
    createdBy: input.creatorId,
    challengeId: input.challenge.id,
    verifierId: input.verifier.id,
    problemId: input.problemId ?? null,
    dueAt: input.dueAt,
    slug: input.slug ?? null,
    collateralMicro: input.collateralMicro ?? null,
    requireGift: input.requireGift ?? false,
    createdAt: now,
  };
  const [made] = await database.insert(pendingMarkets).values(values).onConflictDoNothing().returning();
  if (made) {
    events.log('market.pending', { accountId: input.creatorId });
    return made;
  }
  const [same] = await database
    .select()
    .from(pendingMarkets)
    .where(
      and(
        eq(pendingMarkets.createdBy, input.creatorId),
        eq(pendingMarkets.challengeId, input.challenge.id),
        eq(pendingMarkets.verifierId, input.verifier.id),
        eq(pendingMarkets.dueAt, input.dueAt),
        eq(pendingMarkets.status, 'checking'),
      ),
    );
  // It ended between the insert and this read: ask again.
  if (!same) return askForMarket(input, database, now);
  // A request requiring a gift must keep that requirement if a pending request already exists.
  if (input.requireGift && !same.requireGift) {
    throw new EngineError('market_exists', 'a pending request for this market already exists');
  }
  return same;
}

/** The creator takes it back while it is checked. Returns it as it now is. */
export async function cancelPendingMarket(
  id: string,
  accountId: string,
  database: Db = getDb(),
  now: Date = new Date(),
): Promise<PendingMarket> {
  const row = await findPendingMarket(id, database);
  if (!row) throw new ApiError(404, 'not_found', 'no such pending market');
  if (row.createdBy !== accountId) throw new ApiError(403, 'forbidden', 'only its creator can cancel it');
  // Waits for an opening that holds the row, then finds it opened.
  const [cancelled] = await database
    .update(pendingMarkets)
    .set({ status: 'cancelled', decidedAt: now })
    .where(and(eq(pendingMarkets.id, id), eq(pendingMarkets.status, 'checking')))
    .returning();
  if (cancelled) return cancelled;
  return (await findPendingMarket(id, database))!;
}

export async function findPendingMarket(id: string, database: Executor = getDb()) {
  const [row] = await database.select().from(pendingMarkets).where(eq(pendingMarkets.id, id));
  return row as PendingMarket | undefined;
}

/** An account's pending markets, newest first: those still checked, and the last ones decided. */
export async function pendingMarketsOf(accountId: string, limit = 50, database: Executor = getDb()) {
  return database
    .select()
    .from(pendingMarkets)
    .where(eq(pendingMarkets.createdBy, accountId))
    .orderBy(desc(pendingMarkets.createdAt))
    .limit(limit);
}

type Decided = { row: PendingMarket; how: 'opened' | 'failed' };

/**
 * Open or fail every pending market whose check has ended (only those on one
 * challenge and verifier, given `pair`). Idempotent: the outbox calls it when
 * a check ends, the cron every minute. Returns how many it decided.
 */
export async function settlePendingMarkets(
  pair: { challengeId: string; verifierId: string } | null = null,
  database: Db = getDb(),
  now: Date = new Date(),
): Promise<number> {
  const waiting = await database
    .select()
    .from(pendingMarkets)
    .where(
      and(
        eq(pendingMarkets.status, 'checking'),
        pair ? eq(pendingMarkets.challengeId, pair.challengeId) : undefined,
        pair ? eq(pendingMarkets.verifierId, pair.verifierId) : undefined,
      ),
    )
    .orderBy(pendingMarkets.createdAt)
    .limit(200);
  const decided: Decided[] = [];
  for (const row of waiting) {
    const done = await settleOne(row, database, now);
    if (done) decided.push(done);
  }
  for (const d of decided) await mailCreator(d, database).catch(() => {});
  return decided.length;
}

async function settleOne(row: PendingMarket, database: Db, now: Date): Promise<Decided | null> {
  const [challenge] = await database.select().from(challenges).where(eq(challenges.id, row.challengeId));
  const [verifier] = await database.select().from(verifiers).where(eq(verifiers.id, row.verifierId));
  if (!(row.dueAt.getTime() > now.getTime())) {
    return fail(row, 'invalid_due_date', 'the due date passed before the check ended', database, now);
  }
  if (verifier.blockedReason) {
    return fail(row, 'verifier_unusable', `the verifier was blocked: ${verifier.blockedReason}`, database, now);
  }
  // Deprecated before it opened: it isn't opened, as a new market wouldn't be (issue #154).
  if (verifier.deprecatedAt) {
    try {
      await requireCurrent(database, verifier.id);
    } catch (err) {
      if (err instanceof EngineError) return fail(row, err.code, err.message, database, now);
      throw err;
    }
  }
  // Asked for before its creator was banned (issue #80): a banned account opens no markets.
  const [creator] = await database
    .select({ bannedAt: accounts.bannedAt, isAdmin: accounts.isAdmin, isPlatform: accounts.isPlatform })
    .from(accounts)
    .where(eq(accounts.id, row.createdBy));
  if (creator?.bannedAt) {
    return fail(row, 'account_banned', 'the account that asked for it was banned', database, now);
  }
  // Or made an admin since (#335): an admin's account opens no markets either.
  if (creator && marketOpeningBarred(creator)) {
    return fail(row, 'admin_cannot_trade', MARKET_OPENING_BARRED_MESSAGE, database, now);
  }
  const check = await checkState(challenge, verifier, database, now, true);
  if (check.state === 'running') return null;
  if (check.state === 'failed') return fail(row, check.error.code, check.error.message, database, now);
  if (check.state === 'unasked') {
    // Nothing checks it (its check was never started): start one, as the creator.
    try {
      await requireChecked(challenge, verifier, row.createdBy, database, now);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'challenge_being_checked') return null;
      if (err instanceof ApiError || err instanceof EngineError) {
        return fail(row, err.code, err.message, database, now);
      }
      throw err;
    }
  }
  return open(row, database, now);
}

/**
 * Opens it, in one transaction with marking it opened. The row stays locked
 * meanwhile, so a cancel waits and then sees it opened, and two settlers open
 * it once.
 */
async function open(row: PendingMarket, database: Db, now: Date): Promise<Decided | null> {
  try {
    const opened = await database.transaction(async (tx) => {
      const [locked] = await tx
        .select()
        .from(pendingMarkets)
        .where(and(eq(pendingMarkets.id, row.id), eq(pendingMarkets.status, 'checking')))
        .for('update', { skipLocked: true });
      if (!locked) return null;
      // A transaction can stand in for the database: Drizzle nests the market's own as a savepoint.
      const market = await createMarket(
        {
          problemId: row.problemId ?? undefined,
          challengeId: row.challengeId,
          verifierId: row.verifierId,
          dueAt: row.dueAt,
          creatorId: row.createdBy,
          slug: row.slug ?? undefined,
          collateralMicro: row.collateralMicro ?? undefined,
          requireGift: row.requireGift,
          now,
        },
        tx as unknown as Db,
      );
      const [updated] = await tx
        .update(pendingMarkets)
        .set({ status: 'opened', marketId: market.marketId, decidedAt: now })
        .where(eq(pendingMarkets.id, row.id))
        .returning();
      return updated;
    });
    return opened ? { row: opened, how: 'opened' } : null;
  } catch (err) {
    if (err instanceof EngineError) return fail(row, err.code, err.message, database, now);
    throw err;
  }
}

async function fail(
  row: PendingMarket,
  reason: string,
  message: string,
  database: Db,
  now: Date,
): Promise<Decided | null> {
  const [failed] = await database
    .update(pendingMarkets)
    .set({ status: 'failed', reason, message: message.slice(0, 2000), decidedAt: now })
    .where(and(eq(pendingMarkets.id, row.id), eq(pendingMarkets.status, 'checking')))
    .returning();
  return failed ? { row: failed, how: 'failed' } : null;
}

async function mailCreator({ row, how }: Decided, database: Db): Promise<void> {
  if (!siteOrigin()) return;
  const [to] = await database
    .select({ email: user.email, verified: user.emailVerified })
    .from(accounts)
    .innerJoin(user, eq(user.id, accounts.userId))
    .where(eq(accounts.id, row.createdBy));
  if (!to?.verified) return;
  const [challenge] = await database.select().from(challenges).where(eq(challenges.id, row.challengeId));
  const title = challenge.title.length > 90 ? `${challenge.title.slice(0, 89).trimEnd()}…` : challenge.title;
  const url = pageUrl(pendingMarketPath(row.id));
  const opened = how === 'opened';
  const mail = renderMail({
    siteUrl: siteOrigin()!,
    subject: opened ? `Your market on “${title}” is open` : `Your market on “${title}” could not be opened`,
    title: opened ? 'Your market is open' : 'Your market was not opened',
    byline: challenge.title,
    blocks: [
      {
        kind: 'p',
        text: opened
          ? 'The verifier checked the statement, and your market is open for trading.'
          : `The market was not opened: ${row.message ?? row.reason ?? 'the check failed'}. Nothing was charged for it.`,
      },
      { kind: 'link', label: opened ? 'See the market' : 'See what happened', url },
    ],
    notes: ['You get this because you asked for this market on qedmarket.'],
  });
  await sendMail({ to: to.email, ...mail });
}

/** What the API and the page show of one (`PendingMarket` in `api/schemas.ts`). */
export async function presentPendingMarket(row: PendingMarket, database: Executor = getDb()) {
  const [challenge] = await database.select().from(challenges).where(eq(challenges.id, row.challengeId));
  const [verifier] = await database.select().from(verifiers).where(eq(verifiers.id, row.verifierId));
  const [creator] = await database.select().from(accounts).where(eq(accounts.id, row.createdBy));
  const [market] = row.marketId
    ? await database
        .select({
          id: markets.id,
          slug: markets.slug,
          number: problems.number,
          problemSlug: problems.slug,
          collateralMicro: markets.collateralMicro,
          collateralSponsorId: markets.collateralSponsorId,
          sponsoredCollateralMicro: markets.sponsoredCollateralMicro,
        })
        .from(markets)
        .innerJoin(problems, eq(problems.id, markets.problemId))
        .where(eq(markets.id, row.marketId))
    : [];
  const standardCollateral = marketCollateralMicro();
  const requestedCollateral = row.collateralMicro ?? standardCollateral;
  return {
    id: row.id,
    url: pageUrl(pendingMarketPath(row.id)),
    status: row.status,
    reason: row.reason,
    message: row.message,
    creator: creator.handle,
    challenge: { id: challenge.id, slug: challenge.slug, title: challenge.title },
    verifier: { id: verifier.id, slug: verifier.slug, name: verifier.name },
    problemId: row.problemId,
    dueAt: row.dueAt,
    slug: row.slug,
    // Before opening, show the maximum charge under the request's gift requirement.
    collateralMicro: market
      ? market.collateralMicro - marketSponsoredCollateral(market)
      : requestedCollateral -
        (row.requireGift ? (requestedCollateral < standardCollateral ? requestedCollateral : standardCollateral) : 0n),
    market: market
      ? {
          id: market.id,
          slug: market.slug,
          url: pageUrl(marketPath({ number: market.number, slug: market.problemSlug }, market.slug)),
        }
      : null,
    createdAt: row.createdAt,
    decidedAt: row.decidedAt,
  };
}

export type PendingMarketView = Awaited<ReturnType<typeof presentPendingMarket>>;
