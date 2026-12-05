import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { accounts } from '@/db/schema';
import { handleFrom, platformAccount, setPlatformAccount } from '@/server/accounts';
import { previewVoid, resolve, voidMarket } from '@/server/engine';
import { mintToken } from '@/server/tokens';
import { api, personWithToken } from './api-client';
import { balanceOf, closePool, db, givenGiftTreasury, makeMarket, makeTrader, resetDatabase } from './helpers';

/** #78: the platform's own account, @qedmarket, with the official tick: one account, by its flag, not by scope. */

beforeEach(async () => {
  await resetDatabase();
}, 60_000);

afterAll(async () => {
  await closePool();
});

describe('#78: the platform account', () => {
  it('keeps its balance and open sponsorship when the platform login changes', async () => {
    const first = await personWithToken('first');
    const second = await personWithToken('second');
    const treasuryId = await givenGiftTreasury(2n);
    const platform = await setPlatformAccount(first.account, db);
    expect(platform).toMatchObject({ id: treasuryId, handle: 'qedmarket', isPlatform: true });
    expect((await api('GET', '/me', { token: first.token })).status).toBe(401);
    const previousKey = await mintToken({ account: platform, name: 'official', scopes: ['read'] });
    const gifted = await makeMarket((await makeTrader('gifted', 0n, 1)).id, 'gifted');
    const before = await balanceOf(treasuryId);
    expect((await previewVoid(gifted.marketId, treasuryId, db)).stake).toBe(true);
    await expect(voidMarket(gifted.marketId, treasuryId, 'test', db)).rejects.toMatchObject({
      code: 'admin_has_stake',
    });

    await expect(setPlatformAccount(second.account, db)).rejects.toThrow('--replace');
    const rotated = await setPlatformAccount(second.account, db, { replace: true });
    expect(rotated).toMatchObject({ id: treasuryId, userId: second.account.userId, balanceMicro: before });
    expect((await api('GET', '/me', { token: previousKey.token })).status).toBe(401);
    expect((await api('GET', '/me', { token: second.token })).status).toBe(401);
    expect(await resolve(gifted.marketId, 'no', null, db)).toBe(true);
    expect(await balanceOf(treasuryId)).toBe(before + gifted.collateralMicro);
    expect((await platformAccount(db)).id).toBe(treasuryId);
    expect(await balanceOf(first.account.id)).toBe(first.account.balanceMicro);
    expect(await balanceOf(second.account.id)).toBe(second.account.balanceMicro);
    await expect(
      db.update(accounts).set({ isPlatform: true }).where(eq(accounts.id, first.account.id)),
    ).rejects.toThrow();
  });

  it('keeps its handle from sign-ups named after it', () => {
    expect(handleFrom('qedmarket')).toBe('qedmarket-trader');
    expect(handleFrom('QEDMarket')).toBe('qedmarket-trader');
    expect(handleFrom('qed market')).toBe('qed-market');
  });

  it('is official wherever the API names an account, and an admin is not', async () => {
    const login = await personWithToken('platform');
    const admin = await personWithToken('root', ['read', 'trade', 'admin']);
    await givenGiftTreasury(1n);
    const account = await setPlatformAccount(login.account, db);
    const { token } = await mintToken({ account, name: 'official', scopes: ['read', 'trade'] });
    const platform = { account, token };
    const market = await makeMarket(platform.account.id, 'by-us', 'Opened by the platform');
    const problemId = (await api('GET', `/markets/${market.marketId}`)).body.problem.id;
    for (const who of [platform, admin]) {
      const res = await api('POST', `/problems/${problemId}/comments`, { token: who.token, body: { body: 'hello' } });
      expect(res.status).toBe(201);
    }
    await api('POST', `/markets/${market.marketId}/orders`, {
      token: admin.token,
      body: { outcome: 'yes', sharesMicro: '1000000', maxCostMicro: '1000000000' },
    });
    await api('POST', `/markets/${market.marketId}/orders`, {
      token: platform.token,
      body: { outcome: 'no', sharesMicro: '1000000', maxCostMicro: '1000000000' },
    });
    await resolve(market.marketId, 'no', null, db);

    const problem = (await api('GET', `/problems/${problemId}`)).body;
    expect(problem.creator).toMatchObject({ handle: 'qedmarket', official: true });

    const comments = (await api('GET', `/problems/${problemId}/comments`)).body.comments as {
      author: { handle: string; official: boolean };
    }[];
    const officialOf = Object.fromEntries(comments.map((c) => [c.author.handle, c.author.official]));
    expect(officialOf).toEqual({ qedmarket: true, root: false });

    expect((await api('GET', '/accounts/qedmarket')).body.official).toBe(true);
    expect((await api('GET', '/accounts/root')).body.official).toBe(false);
    const entries = (await api('GET', '/comments')).body.items as { author: { handle: string; official: boolean } }[];
    expect(Object.fromEntries(entries.map((e) => [e.author.handle, e.author.official]))).toEqual({
      qedmarket: true,
      root: false,
    });

    // The platform's own account isn't on the ranking (#299); the admin account still is, and isn't official.
    const ranked = (await api('GET', '/ranking')).body.items as { handle: string; official: boolean }[];
    expect(ranked).toContainEqual(expect.objectContaining({ handle: 'root', official: false }));
    expect(ranked.some((r) => r.handle === 'qedmarket')).toBe(false);
  });
});
