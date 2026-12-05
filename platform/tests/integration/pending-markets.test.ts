import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { accounts, markets, pendingMarkets, verifiers } from '@/db/schema';
import { runs } from '@/db/verify-schema';
import { clearDevOutbox, devOutbox } from '@/server/mail';
import { marketCollateralMicro } from '@/server/engine';
import { settlePendingMarkets } from '@/server/pending-markets';
import { decideCheck, standInChecking } from '../../scripts/stand-in';
import { api, personWithToken } from './api-client';
import {
  balanceOf,
  closePool,
  db,
  givenGiftTreasury,
  makeChallenge,
  makeVerifier,
  resetDatabase,
  totalBalance,
  clearMarketGift,
} from './helpers';

/**
 * Issue #72: a market asked for while the verifier still checks its challenge
 * is kept as a pending market, and opens by itself when the check passes, or
 * fails with the check's reason. Nothing is charged until it opens.
 */

beforeEach(async () => {
  await resetDatabase();
  clearDevOutbox();
}, 60_000);

afterAll(async () => {
  await closePool();
});

const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();

async function checkingVerifier() {
  const made = await makeVerifier('lean');
  const [verifier] = await db
    .update(verifiers)
    .set({ manifest: standInChecking })
    .where(eq(verifiers.id, made.id))
    .returning();
  return verifier;
}

async function setup({ withGift = false } = {}) {
  const verifier = await checkingVerifier();
  const challenge = await makeChallenge('collatz', verifier.id);
  const alice = await personWithToken('alice');
  if (!withGift) await clearMarketGift(alice.account.id);
  const pair = { challengeId: challenge.id, verifierId: verifier.id };
  return { verifier, challenge, alice, pair };
}

const ask = (token: string, challenge: string, dueAt = inDays(30)) =>
  api('POST', '/markets', { token, body: { challenge, dueAt } });

describe('pending markets (issue #72)', () => {
  it('I72-AC1: asking for a market on an unchecked challenge keeps it as pending, charging nothing', async () => {
    const { challenge, alice } = await setup();
    const before = await balanceOf(alice.account.id);
    const first = await ask(alice.token, challenge.slug);
    expect(first.status).toBe(202);
    expect(first.body).toMatchObject({
      status: 'checking',
      creator: 'alice',
      challenge: { slug: 'collatz' },
      market: null,
      collateralMicro: marketCollateralMicro().toString(),
    });
    expect(first.body.url).toMatch(new RegExp(`/create/${first.body.id}$`));
    expect(await db.select().from(markets)).toEqual([]);
    expect(await balanceOf(alice.account.id)).toBe(before);
    // One check, and asking again is asking once.
    const again = await ask(alice.token, challenge.slug, first.body.dueAt);
    expect(again.status).toBe(202);
    expect(again.body.id).toBe(first.body.id);
    expect(await db.select().from(runs)).toHaveLength(1);
    // Public by id; listed for its creator.
    expect((await api('GET', `/pending-markets/${first.body.id}`)).body.id).toBe(first.body.id);
    const mine = await api('GET', '/me/pending-markets', { token: alice.token });
    expect(mine.body.items.map((p: { id: string }) => p.id)).toEqual([first.body.id]);
  });

  it('I72-AC2: when the check passes, the market opens by itself, the creator pays and is mailed', async () => {
    const { challenge, alice, pair } = await setup();
    const before = await balanceOf(alice.account.id);
    const pending = (await ask(alice.token, challenge.slug)).body;
    await decideCheck(db, pair, { verdict: 'passed', reason: 'ok' });
    const after = (await api('GET', `/pending-markets/${pending.id}`)).body;
    expect(after.status).toBe('opened');
    expect(after.decidedAt).not.toBeNull();
    const [market] = await db.select().from(markets);
    expect(after.market).toMatchObject({ id: market.id, slug: market.slug });
    expect(market.createdBy).toBe(alice.account.id);
    expect(market.dueAt.getTime()).toBe(new Date(pending.dueAt).getTime());
    expect(await balanceOf(alice.account.id)).toBe(before - marketCollateralMicro());
    const mail = devOutbox().find((m) => m.to === 'alice@example.org');
    expect(mail?.subject).toMatch(/is open/);
    expect(mail?.text).toContain(`/create/${pending.id}`);
    // A checked challenge gets its markets at once.
    expect((await ask(alice.token, challenge.slug, inDays(60))).status).toBe(201);
    // Settling again changes nothing.
    expect(await settlePendingMarkets(null, db)).toBe(0);
    expect(await db.select().from(markets)).toHaveLength(2);
  });

  it('I72-AC3: when the verifier can’t use the challenge, it fails with the reason, and nothing is charged', async () => {
    const { challenge, alice, pair } = await setup();
    const before = await balanceOf(alice.account.id);
    const pending = (await ask(alice.token, challenge.slug)).body;
    await decideCheck(db, pair, { verdict: 'rejected', reason: 'challenge_invalid' });
    const after = (await api('GET', `/pending-markets/${pending.id}`)).body;
    expect(after).toMatchObject({ status: 'failed', reason: 'challenge_invalid', market: null });
    expect(after.message).toMatch(/can't use this challenge/);
    expect(await db.select().from(markets)).toEqual([]);
    expect(await balanceOf(alice.account.id)).toBe(before);
    expect(devOutbox().find((m) => m.to === 'alice@example.org')?.subject).toMatch(/could not be opened/);
  });

  it('uses a gift for a pending market’s standard collateral and only charges the excess', async () => {
    const { challenge, alice, pair } = await setup({ withGift: true });
    const collateral = marketCollateralMicro();
    const extra = 50_000_000n;
    const treasuryId = await givenGiftTreasury(0n);
    const before = await balanceOf(alice.account.id);
    const supply = await totalBalance();
    const request = (days: number) =>
      api('POST', '/markets', {
        token: alice.token,
        body: {
          challenge: challenge.slug,
          dueAt: inDays(days),
          collateralMicro: String(collateral + extra),
          requireGift: true,
        },
      });

    const first = await request(30);
    const second = await request(60);
    expect(first).toMatchObject({ status: 202, body: { collateralMicro: String(extra) } });
    expect(second.status).toBe(202);
    expect((await api('GET', '/me', { token: alice.token })).body).toMatchObject({
      freeMarketCreations: 1,
      marketGiftAvailable: true,
    });
    expect(await totalBalance()).toBe(supply);
    expect(await balanceOf(alice.account.id)).toBe(before);

    await decideCheck(db, pair, { verdict: 'passed', reason: 'ok' });
    expect((await api('GET', `/pending-markets/${first.body.id}`)).body).toMatchObject({
      status: 'opened',
      collateralMicro: String(extra),
    });
    expect((await api('GET', `/pending-markets/${second.body.id}`)).body).toMatchObject({
      status: 'failed',
      reason: 'market_gift_unavailable',
    });
    expect((await api('GET', '/me', { token: alice.token })).body).toMatchObject({
      freeMarketCreations: 0,
      marketGiftAvailable: false,
    });
    const [gift] = await db.select().from(markets);
    expect((await api('GET', `/markets/${gift.id}`)).body).toMatchObject({
      gifted: true,
      sponsoredCollateralMicro: String(collateral),
    });
    expect(await balanceOf(treasuryId)).toBe(0n);
    expect(await balanceOf(alice.account.id)).toBe(before - extra);
    expect(await totalBalance()).toBe(supply + collateral);
  });

  it('keeps the gift when a pending market fails because the creator can no longer pay the excess', async () => {
    const { challenge, alice, pair } = await setup({ withGift: true });
    const collateral = marketCollateralMicro();
    const treasuryId = await givenGiftTreasury(0n);
    const extra = 50_000_000n;
    const pending = await api('POST', '/markets', {
      token: alice.token,
      body: {
        challenge: challenge.slug,
        dueAt: inDays(30),
        collateralMicro: String(collateral + extra),
        requireGift: true,
      },
    });
    expect(pending.status).toBe(202);
    await db
      .update(accounts)
      .set({ balanceMicro: extra - 1n })
      .where(eq(accounts.id, alice.account.id));
    await decideCheck(db, pair, { verdict: 'passed', reason: 'ok' });

    expect((await api('GET', `/pending-markets/${pending.body.id}`)).body).toMatchObject({
      status: 'failed',
      reason: 'insufficient_balance',
    });
    expect((await api('GET', '/me', { token: alice.token })).body.freeMarketCreations).toBe(1);
    expect(await balanceOf(alice.account.id)).toBe(extra - 1n);
    expect(await balanceOf(treasuryId)).toBe(0n);
    expect(await db.select().from(markets)).toEqual([]);
  });

  it('I72-AC3: a check that ends without a verdict fails it too, with the reason', async () => {
    const { challenge, alice, pair } = await setup();
    const pending = (await ask(alice.token, challenge.slug)).body;
    await decideCheck(db, pair, { verdict: 'couldnt_finish', reason: 'timeout' });
    const after = (await api('GET', `/pending-markets/${pending.id}`)).body;
    expect(after).toMatchObject({ status: 'failed', reason: 'challenge_not_checked' });
  });

  it('I72-AC4: its creator, and only its creator, can cancel it while it is checked', async () => {
    const { challenge, alice, pair } = await setup();
    const bob = await personWithToken('bob');
    const pending = (await ask(alice.token, challenge.slug)).body;
    expect((await api('DELETE', `/pending-markets/${pending.id}`, { token: bob.token })).status).toBe(403);
    expect((await api('DELETE', `/pending-markets/${pending.id}`)).status).toBe(401);
    const cancelled = await api('DELETE', `/pending-markets/${pending.id}`, { token: alice.token });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.status).toBe('cancelled');
    await decideCheck(db, pair, { verdict: 'passed', reason: 'ok' });
    expect(await db.select().from(markets)).toEqual([]);
    expect((await api('GET', `/pending-markets/${pending.id}`)).body.status).toBe('cancelled');
    // Once decided, cancelling changes nothing.
    expect((await api('DELETE', `/pending-markets/${pending.id}`, { token: alice.token })).body.status).toBe(
      'cancelled',
    );
  });

  it('I72-AC5: the sweep opens what the outbox missed, and fails what can no longer open', async () => {
    const { challenge, alice } = await setup();
    const opening = (await ask(alice.token, challenge.slug)).body;
    const late = (await ask(alice.token, challenge.slug, inDays(1))).body;
    const broke = await personWithToken('carol');
    await clearMarketGift(broke.account.id);
    const unpaid = (await ask(broke.token, challenge.slug, inDays(2))).body;
    // The due date passes, and carol spends her balance, while it is checked.
    await db
      .update(pendingMarkets)
      .set({ dueAt: new Date(Date.now() - 1000) })
      .where(eq(pendingMarkets.id, late.id));
    await db.update(accounts).set({ balanceMicro: 0n }).where(eq(accounts.id, broke.account.id));
    // The check passed, but nothing acted on it yet.
    await db
      .update(runs)
      .set({ status: 'done', result: { outcome: 'ran', verdict: 'passed', reason: 'ok', message: '' } });
    expect(await settlePendingMarkets(null, db)).toBe(3);
    const status = async (id: string) => (await api('GET', `/pending-markets/${id}`)).body;
    expect((await status(opening.id)).status).toBe('opened');
    expect(await status(late.id)).toMatchObject({ status: 'failed', reason: 'invalid_due_date' });
    expect(await status(unpaid.id)).toMatchObject({ status: 'failed', reason: 'insufficient_balance' });
  });

  it('I72-AC6: what can be refused at once is refused at once', async () => {
    const { challenge, alice } = await setup();
    const poor = await personWithToken('dave');
    await clearMarketGift(poor.account.id);
    await db.update(accounts).set({ balanceMicro: 0n }).where(eq(accounts.id, poor.account.id));
    expect((await ask(poor.token, challenge.slug)).body.error.code).toBe('insufficient_balance');
    expect((await ask(alice.token, challenge.slug, new Date(Date.now() - 1000).toISOString())).body.error.code).toBe(
      'invalid_due_date',
    );
    expect(await db.select().from(pendingMarkets)).toEqual([]);
  });

  it('I72-AC7: a verifier with no check opens the market at once, and lists the collateral', async () => {
    await makeVerifier('lean');
    const challenge = await makeChallenge('twin');
    const alice = await personWithToken('alice');
    expect((await ask(alice.token, challenge.slug)).status).toBe(201);
    const listed = await api('GET', '/verifiers');
    expect(listed.body.marketCollateralMicro).toBe(marketCollateralMicro().toString());
  });
});
