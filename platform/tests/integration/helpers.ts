import { eq, sql } from 'drizzle-orm';
import { getDb, getPool } from '@/db';
import { user as authUser } from '@/db/auth-schema';
import { accounts, challenges, settings, verifiers } from '@/db/schema';
import { createAccount } from '@/server/accounts';
import { images } from '@/db/verify-schema';
import { createMarket, marketCollateralMicro, treasuryAccount } from '@/server/engine';
import { DAILY_TRADING_BONUS_MICRO_KEY, DEFAULT_MARKET_MAKER_KEY, TRADE_FEE_BPS_KEY } from '@/server/settings';
import { credit } from '@/server/ledger';
import type { Manifest } from '@/lib/contract';
import { digestOf, imagesOf } from '@/server/compute/images';
import { standIn, STAND_IN_IMAGE } from '../../scripts/stand-in';

export const db = getDb();

/**
 * Gives the account's user a confirmed address at qedmarket.com, `<handle>@qedmarket.com`, which `setAdmin` asks
 * for (#335). Returns the address.
 */
export async function asStaff(account: { handle: string; userId: string | null }): Promise<string> {
  const email = `${account.handle}@qedmarket.com`;
  await db.update(authUser).set({ email, emailVerified: true }).where(eq(authUser.id, account.userId!));
  return email;
}

export const STARTING_MICRO = 1_000_000_000n; // 1000 credits

/** Whether Postgres gave up a statement because it was one of two that waited for each other (40P01). */
function isDeadlock(err: unknown): boolean {
  for (let e = err as { code?: string; cause?: unknown } | undefined; e; e = e.cause as typeof e) {
    if (e.code === '40P01') return true;
  }
  return false;
}

/**
 * Empties every table. A query a test left running (one that was not awaited) can hold a lock the truncate needs while
 * it waits for one the truncate has: Postgres then gives up the truncate (a deadlock, which CI showed on
 * `institutions.test.ts`), and it goes through when the other query is done, so it is tried again.
 */
export async function resetDatabase(): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await truncateAll();
      await pinTestSettings();
      return;
    } catch (err) {
      if (!isDeadlock(err) || attempt >= 5) throw err;
      await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
    }
  }
}

/**
 * The settings the tests were written against: new markets are LMSR markets, trades pay no fee and earn no daily bonus. Since Dec 5 (#219)
 * the code's defaults are the book and 0.5%; a test that needs another value sets it, and `clearSettings` takes these
 * rows out for a test of the defaults themselves.
 */
async function pinTestSettings(): Promise<void> {
  await db.insert(settings).values([
    { key: DEFAULT_MARKET_MAKER_KEY, value: 'lmsr' },
    { key: TRADE_FEE_BPS_KEY, value: 0 },
    // No daily trading bonus (#223): a test of it sets one (`daily-trading-bonus.test.ts`).
    { key: DAILY_TRADING_BONUS_MICRO_KEY, value: 0 },
  ]);
}

/** No settings row at all: every setting has the code's default. */
export async function clearSettings(): Promise<void> {
  await db.delete(settings);
}

async function truncateAll(): Promise<void> {
  await db.execute(sql`
    truncate table
      verify.outbox, verify.results, verify.steps, verify.jobs, verify.runs, verify.usage_entries, verify.wallets, verify.cloud_spend, verify.nodes, verify.run_fetches, verify.fetches, verify.fetch_usage, verify.archives, verify.images, verify.stale_objects, verify.pools,
      events, account_ban_events, rate_limit_buckets, market_mail_items, market_mail_deliveries, market_mails, follows, comment_reactions, comment_mentions, comments, verification_evidence, submissions,
      trading_days, ledger_entries, transfers, positions, book_fade_events, resting_orders, orders, outcomes, pending_markets, market_admin_events, markets, problems, challenges, verifiers, handle_history, deleted_emails, accounts,
      invites, settings, agent_codes, agent_links, institution_logos, apikey, session, account, verification, "user"
    restart identity cascade
  `);
}

export async function closePool(): Promise<void> {
  await getPool()
    .end()
    .catch(() => {});
}

/** Synthetic traders open paid markets by default. Give gift tests credits explicitly. */
export async function makeTrader(handle: string, grantMicro = STARTING_MICRO, freeMarketCreations = 0) {
  const account = await createAccount({ handle, displayName: handle, grantMicro }, db);
  await db.update(accounts).set({ freeMarketCreations }).where(eq(accounts.id, account.id));
  return { ...account, freeMarketCreations };
}

export async function clearMarketGift(accountId: string): Promise<void> {
  await db.update(accounts).set({ freeMarketCreations: 0 }).where(eq(accounts.id, accountId));
}

export async function givenGiftTreasury(credits: bigint) {
  const treasury = await treasuryAccount(db);
  await db.transaction((tx) => credit(tx, treasury.id, marketCollateralMicro() * credits, 'grant'));
  return treasury.id;
}

const hex = (char: string, length: number) => char.repeat(length);

/** On the verifier `lean`, made if it isn't there, unless another is given. */
export async function makeChallenge(slug: string, verifierId?: string) {
  const [row] = await db
    .insert(challenges)
    .values({
      slug,
      title: slug,
      repoUrl: 'https://github.com/example/challenges',
      commit: hex('a', 40),
      sha256: hex('1', 64),
      bundleSha256: hex('4', 64),
      verifierId: verifierId ?? (await makeVerifier()).id,
      params: { module: 'Challenges', theorem: `Challenges.${slug.replace(/[^A-Za-z0-9_]/g, '_')}` },
    })
    .returning();
  return row;
}

export async function makeVerifier(slug = 'lean') {
  const [known] = await db
    .select()
    .from(verifiers)
    .where(sql`${verifiers.slug} = ${slug}`);
  if (known) return known;
  const [row] = await db
    .insert(verifiers)
    .values({
      slug,
      name: slug,
      repoUrl: 'https://github.com/theproofnetwork/proofexchange.org',
      commit: hex('c', 40),
      sha256: hex('3', 64),
      folder: `verifiers/${slug}`,
      image: `ghcr.io/theproofnetwork/lean-verifier@sha256:${hex('d', 64)}`,
      manifest: standIn,
    })
    .returning();
  await db
    .insert(images)
    .values({ digest: hex('d', 64), name: STAND_IN_IMAGE, status: 'done', createdAt: new Date() })
    .onConflictDoNothing();
  return row;
}

/**
 * Marks every image of `manifest` as copied, as `makeVerifier` does for its own: a verifier whose
 * images aren't copied takes no markets and no submissions (issue #82).
 */
export async function imagesCopied(manifest: Manifest): Promise<void> {
  for (const name of imagesOf(manifest)) {
    await db
      .insert(images)
      .values({ digest: digestOf(name), name, status: 'done', createdAt: new Date() })
      .onConflictDoUpdate({ target: images.digest, set: { status: 'done', error: null } });
  }
}

/** Sum of every balance, makers included. Equals everything ever granted. */
export async function totalBalance(): Promise<bigint> {
  const [row] = await db.select({ total: sql<string>`coalesce(sum(${accounts.balanceMicro}), 0)` }).from(accounts);
  return BigInt(row.total);
}

export async function balanceOf(accountId: string): Promise<bigint> {
  const [row] = await db
    .select()
    .from(accounts)
    .where(sql`${accounts.id} = ${accountId}`);
  return row.balanceMicro;
}

const DAY_MS = 86_400_000;

/**
 * An open market on a new challenge `slug` (titled `title`) and the `lean` verifier (made if missing), due in 30 days.
 * Its market maker is the one the settings give, or `maker` (a registered type) when passed.
 */
export async function makeMarket(creatorId: string, slug = 'two-plus-two', title = slug, maker?: string) {
  const [existing] = await db
    .select()
    .from(verifiers)
    .where(sql`${verifiers.slug} = 'lean'`);
  const verifier = existing ?? (await makeVerifier());
  const challenge = await makeChallenge(slug, verifier.id);
  if (title !== slug)
    await db
      .update(challenges)
      .set({ title })
      .where(sql`${challenges.id} = ${challenge.id}`);
  const market = await createMarket(
    { challengeId: challenge.id, verifierId: verifier.id, creatorId, dueAt: new Date(Date.now() + 30 * DAY_MS), maker },
    db,
  );
  return { ...market, challenge, verifier, yes: market.outcomeIds[0], no: market.outcomeIds[1] };
}
