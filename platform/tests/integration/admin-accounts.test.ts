/**
 * Issue #335: an admin's account runs the platform. Only an address at qedmarket.com can belong to one; the account
 * doesn't trade, open markets or appear on the ranking. The platform's own account (@qedmarket, which the seed also
 * makes an admin) is the exception: it opens the markets the site seeds. Against a real Postgres.
 */
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { user as authUser } from '@/db/auth-schema';
import { accounts } from '@/db/schema';
import { setPlatformAccount } from '@/server/accounts';
import { setAdmin } from '@/server/admins';
import { createMarket, marketCollateralMicro, trade } from '@/server/engine';
import { mintToken } from '@/server/tokens';
import { placeLimitOrder } from '@/server/limit-orders';
import { api, personWithToken } from './api-client';
import {
  asStaff,
  balanceOf,
  closePool,
  db,
  givenGiftTreasury,
  makeChallenge,
  makeMarket,
  makeVerifier,
  resetDatabase,
} from './helpers';

beforeEach(async () => {
  await resetDatabase();
}, 60_000);

afterAll(closePool);

const DAY_MS = 86_400_000;

/** A person with a token, made an admin the way an operator does it. */
async function admin(name: string, scopes: ('read' | 'trade')[] = ['read', 'trade']) {
  const person = await personWithToken(name, scopes);
  await asStaff(person.account);
  const account = await setAdmin(person.account, true, db);
  return { ...person, account };
}

const buy = (token: string, marketId: string) =>
  api('POST', `/markets/${marketId}/orders`, {
    token,
    body: { outcome: 'yes', sharesMicro: '2000000', maxCostMicro: '1000000000' },
  });

describe('who can be an admin (#335)', () => {
  it('F-335-AC1: only a confirmed address at qedmarket.com can be made one', async () => {
    const ada = await personWithToken('ada');
    // example.org, and look-alikes of qedmarket.com.
    for (const email of ['ada@example.org', 'ada@qedmarket.com.evil.example', 'ada@mail.qedmarket.com']) {
      await db.update(authUser).set({ email, emailVerified: true }).where(eq(authUser.id, ada.account.userId!));
      await expect(setAdmin(ada.account, true, db), email).rejects.toThrow(/only people there can be admins/);
    }
    // At qedmarket.com, but not confirmed.
    await db
      .update(authUser)
      .set({ email: 'ada@qedmarket.com', emailVerified: false })
      .where(eq(authUser.id, ada.account.userId!));
    await expect(setAdmin(ada.account, true, db)).rejects.toThrow(/isn't confirmed/);
    const [still] = await db.select().from(accounts).where(eq(accounts.id, ada.account.id));
    expect(still.isAdmin).toBe(false);

    // Confirmed, in any case.
    await db
      .update(authUser)
      .set({ email: 'Ada@QEDMarket.com', emailVerified: true })
      .where(eq(authUser.id, ada.account.userId!));
    expect((await setAdmin(ada.account, true, db)).isAdmin).toBe(true);
  });

  it('F-335-AC2: revoking needs no address, and an account without a user can’t be made one', async () => {
    const ada = await admin('ada');
    await db.update(authUser).set({ email: 'ada@example.org' }).where(eq(authUser.id, ada.account.userId!));
    expect((await setAdmin(ada.account, false, db)).isAdmin).toBe(false);

    const bot = await db.update(accounts).set({ userId: null }).where(eq(accounts.id, ada.account.id)).returning();
    await expect(setAdmin(bot[0], true, db)).rejects.toThrow(/only people there can be admins/);
  });
});

describe('an admin’s account doesn’t trade or open markets (#335)', () => {
  it('F-335-AC3: an order is refused with admin_cannot_trade, and nothing is written', async () => {
    const alice = await personWithToken('alice');
    const root = await admin('root');
    const m = await makeMarket(alice.account.id, 'open');
    const before = (await db.select().from(accounts).where(eq(accounts.id, root.account.id)))[0].balanceMicro;

    const res = await buy(root.token, m.marketId);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('admin_cannot_trade');
    expect((await db.select().from(accounts).where(eq(accounts.id, root.account.id)))[0].balanceMicro).toBe(before);

    // Others still can, and so can root once it is no longer an admin.
    expect((await buy(alice.token, m.marketId)).status).toBe(201);
    await setAdmin(root.account, false, db);
    expect((await buy(root.token, m.marketId)).status).toBe(201);
  });

  it('F-335-AC4: so is opening a market, over the API and in the engine', async () => {
    const root = await admin('root');
    const res = await api('POST', '/markets', { token: root.token, body: { challenge: 'x', dueAt: '2030-01-01' } });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('admin_cannot_trade');

    // The engine refuses it under the account's lock too, as it does a ban.
    const verifier = await makeVerifier();
    const challenge = await makeChallenge('direct', verifier.id);
    await expect(
      createMarket(
        {
          challengeId: challenge.id,
          verifierId: verifier.id,
          creatorId: root.account.id,
          dueAt: new Date(Date.now() + DAY_MS),
        },
        db,
      ),
    ).rejects.toMatchObject({ code: 'admin_cannot_trade' });
  });

  it('F-335-AC5: the engine refuses a trade of an admin that got past the API, and sells too', async () => {
    const alice = await personWithToken('alice');
    const root = await personWithToken('root');
    const m = await makeMarket(alice.account.id, 'open');
    // It held shares before it became an admin.
    expect((await buy(root.token, m.marketId)).status).toBe(201);
    await asStaff(root.account);
    await setAdmin(root.account, true, db);

    await expect(trade(root.account.id, m.marketId, m.yes, 1_000_000n, 1_000_000_000n, null, db)).rejects.toMatchObject(
      {
        code: 'admin_cannot_trade',
      },
    );
    await expect(trade(root.account.id, m.marketId, m.yes, -1_000_000n, 0n, null, db)).rejects.toMatchObject({
      code: 'admin_cannot_trade',
    });
  });

  it('F-335-AC6: the official platform account can open and fund markets but cannot place orders', async () => {
    const site = await personWithToken('site');
    const before = await balanceOf(site.account.id);
    const other = await makeMarket((await personWithToken('trader')).account.id, 'book', 'Book', 'book');
    await placeLimitOrder(
      {
        accountId: site.account.id,
        marketId: other.marketId,
        side: 'buy',
        outcome: 'yes',
        limitLevel: 20,
        sharesMicro: 1_000_000n,
        idempotencyKey: null,
        via: null,
      },
      db,
    );
    expect(await balanceOf(site.account.id)).toBeLessThan(before);

    await asStaff(site.account);
    await givenGiftTreasury(2n);
    const platform = await setPlatformAccount(site.account, db);
    const { token } = await mintToken({ account: platform, name: 'official', scopes: ['read', 'trade'] });
    expect(await balanceOf(site.account.id)).toBe(before);
    const challenge = await makeChallenge('official');
    const opened = await api('POST', '/markets', {
      token,
      body: { challenge: challenge.slug, dueAt: new Date(Date.now() + DAY_MS).toISOString() },
    });
    expect(opened.status).toBe(201);
    expect(await balanceOf(platform.id)).toBe(marketCollateralMicro());
    expect((await buy(token, opened.body.id)).body.error.code).toBe('admin_cannot_trade');

    await setAdmin(platform, true, db);
    const own = await makeMarket(platform.id, 'official-book', 'Official book', 'book');
    await expect(trade(platform.id, own.marketId, own.yes, 1_000_000n, 1_000_000_000n, null, db)).rejects.toMatchObject(
      {
        code: 'admin_cannot_trade',
      },
    );
    await expect(
      placeLimitOrder(
        {
          accountId: platform.id,
          marketId: own.marketId,
          side: 'buy',
          outcome: 'yes',
          limitLevel: 20,
          sharesMicro: 1_000_000n,
          idempotencyKey: null,
          via: null,
        },
        db,
      ),
    ).rejects.toMatchObject({ code: 'admin_cannot_trade' });
  });
});

describe('an admin on the ranking (#335)', () => {
  it('F-335-AC7: no ranking, no board and no institution count has an admin', async () => {
    // An institution is shown once more than 5 accounts are from it (#343): six people, and the admin from there too.
    const six: Awaited<ReturnType<typeof personWithToken>>[] = [];
    for (let i = 0; i < 6; i++) six.push(await personWithToken(`trader${i}`));
    const root = await admin('root');
    for (const p of six)
      await db.update(accounts).set({ institution: 'Other Lab' }).where(eq(accounts.id, p.account.id));
    await db.update(accounts).set({ institution: 'Other Lab' }).where(eq(accounts.id, root.account.id));

    const items = (await api('GET', '/ranking')).body.items as { handle: string }[];
    expect(items.map((i) => i.handle).sort()).toEqual(six.map((p) => p.account.handle).sort());
    const board = (await api('GET', '/ranking?institution=Other%20Lab')).body.items as { handle: string }[];
    expect(board.map((i) => i.handle)).not.toContain('root');
    const boards = (await api('GET', '/ranking/institutions')).body.items as { name: string; traders: number }[];
    expect(boards).toEqual([{ name: 'Other Lab', traders: 6 }]);
  });

  it('F-335-AC8: it is back once it is no longer an admin', async () => {
    const root = await admin('root');
    await setAdmin(root.account, false, db);
    const items = (await api('GET', '/ranking')).body.items as { handle: string }[];
    expect(items.map((i) => i.handle)).toEqual(['root']);
  });
});
