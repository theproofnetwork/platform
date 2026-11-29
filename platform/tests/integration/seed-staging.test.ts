/** Staging's seed (issue #182): `clear` removes the dev seed's made-up data and keeps everything else. */
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { accounts, comments, ledgerEntries, markets, outcomes, problems, verifiers } from '@/db/schema';
import { images, runs } from '@/db/verify-schema';
import { Manifest } from '@/lib/contract';
import { unitsToMicro } from '@/lib/money';
import { user } from '@/db/auth-schema';
import { createAccount } from '@/server/accounts';
import { postComment } from '@/server/comments';
import { createMarket, trade } from '@/server/engine';
import { clearMadeUp } from '../../scripts/seed-staging';
import { STAND_IN_IMAGE, standIn } from '../../scripts/stand-in';
import { closePool, db, makeChallenge, makeTrader, makeVerifier, resetDatabase } from './helpers';

const DAY = 86_400_000;

/** A market on a new challenge of the verifier, and its YES outcome. */
async function marketOn(verifierId: string, slug: string, creatorId: string) {
  const challenge = await makeChallenge(slug, verifierId);
  const made = await createMarket({
    challengeId: challenge.id,
    verifierId,
    creatorId,
    dueAt: new Date(Date.now() + 30 * DAY),
  });
  const [yes] = await db.select().from(outcomes).where(eq(outcomes.marketId, made.marketId)).limit(1);
  return { ...made, yes: yes.id };
}

const buy = (accountId: string, m: { marketId: string; yes: string }) =>
  trade(accountId, m.marketId, m.yes, unitsToMicro(5), unitsToMicro(1000), null, db);

const ledgerSum = async (accountId: string) => {
  const [row] = await db
    .select({ sum: sql<string>`coalesce(sum(${ledgerEntries.deltaMicro}), 0)` })
    .from(ledgerEntries)
    .where(eq(ledgerEntries.accountId, accountId));
  return BigInt(row.sum);
};

beforeEach(resetDatabase);
afterAll(closePool);

describe('clearMadeUp', () => {
  it('I182: removes the stand-in verifier and what is on it, keeps the real one, its markets and their traders', async () => {
    const standInVerifier = await makeVerifier('lean');
    const [real] = await db
      .insert(verifiers)
      .values({
        slug: 'lean-v2-9',
        name: 'Lean',
        repoUrl: 'https://github.com/theproofnetwork/lean-verifier',
        commit: 'e'.repeat(40),
        sha256: 'e'.repeat(64),
        folder: 'src',
        image: `ghcr.io/theproofnetwork/lean-build@sha256:${'e'.repeat(64)}`,
        manifest: Manifest.parse({ ...standIn, name: 'lean' }),
        official: true,
      })
      .returning();
    await db.insert(images).values({
      digest: 'f'.repeat(64),
      name: `ghcr.io/example/stand-in@sha256:${'f'.repeat(64)}`,
      status: 'failed',
      error: 'image_not_found',
      createdAt: new Date(),
    });

    const madeUp = await makeTrader('emmy');
    const keptTrader = await makeTrader('e2e-bot');
    const both = await makeTrader('ada');
    const fake = await marketOn(standInVerifier.id, 'collatz', madeUp.id);
    const kept = await marketOn(real.id, 'add-comm', keptTrader.id);
    await buy(madeUp.id, fake);
    await buy(both.id, fake);
    await buy(both.id, kept);
    await buy(keptTrader.id, fake);
    await postComment({ problemId: fake.problemId, accountId: madeUp.id, body: 'gone with the problem' });
    await postComment({ problemId: kept.problemId, accountId: keptTrader.id, body: 'stays' });

    const removed = await clearMadeUp(db);
    expect(removed).toMatchObject({ verifiers: 1, markets: 1, problems: 1, challenges: 1, 'image copies': 2 });

    expect((await db.select({ slug: verifiers.slug }).from(verifiers)).map((v) => v.slug)).toEqual(['lean-v2-9']);
    expect((await db.select({ id: markets.id }).from(markets)).map((m) => m.id)).toEqual([kept.marketId]);
    expect((await db.select({ id: problems.id }).from(problems)).map((p) => p.id)).toEqual([kept.problemId]);
    expect((await db.select({ body: comments.body }).from(comments)).map((c) => c.body)).toEqual(['stays']);
    expect(await db.select().from(images).where(eq(images.name, STAND_IN_IMAGE))).toEqual([]);
    expect((await db.select({ name: images.name }).from(images)).map((i) => i.name)).not.toContain(
      `ghcr.io/example/stand-in@sha256:${'f'.repeat(64)}`,
    );

    // The one who traded only on the stand-in's market, and that market's maker, are gone; the others stay, and
    // their balances still add up to their ledger.
    const left = await db.select().from(accounts);
    const handles = left.map((a) => a.handle);
    expect(handles).not.toContain('emmy');
    expect(handles).not.toContain(`market:${fake.slug}`);
    expect(handles).toEqual(expect.arrayContaining(['e2e-bot', 'ada', `market:${kept.slug}`]));
    for (const a of left) expect(await ledgerSum(a.id)).toBe(a.balanceMicro);
  });

  it('I182: keeps an account with a sign-in, even when nothing refers to it', async () => {
    const [u] = await db
      .insert(user)
      .values({ id: 'u-dev', name: 'Dev', email: 'dev@proofexchange.test', emailVerified: true })
      .returning();
    const signedIn = await createAccount({ handle: 'dev', displayName: 'Dev', userId: u.id }, db);
    const unused = await makeTrader('kurt');
    expect(await clearMadeUp(db)).toMatchObject({ verifiers: 0, markets: 0, accounts: 1 });
    expect((await db.select().from(accounts)).map((a) => a.id)).toEqual([signedIn.id]);
    expect(unused.id).not.toBe(signedIn.id);
    expect(await db.select().from(runs)).toEqual([]);
  });
});
