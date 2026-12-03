import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { accounts } from '@/db/schema';
import { handleFrom, setPlatformAccount } from '@/server/accounts';
import { resolve } from '@/server/engine';
import { api, personWithToken } from './api-client';
import { closePool, db, makeMarket, resetDatabase } from './helpers';

/** #78: the platform's own account, @qedmarket, with the official tick: one account, by its flag, not by scope. */

beforeEach(async () => {
  await resetDatabase();
}, 60_000);

afterAll(async () => {
  await closePool();
});

describe('#78: the platform account', () => {
  it('takes the handle qedmarket and is the only account with the flag', async () => {
    const first = await personWithToken('first');
    const second = await personWithToken('second');
    expect((await setPlatformAccount(first.account, db)).handle).toBe('qedmarket');
    // Moving the flag renames whoever held `qedmarket` in the same transaction, so it never fails on the handle.
    const moved = await setPlatformAccount(second.account, db);
    expect(moved).toMatchObject({ handle: 'qedmarket', isPlatform: true });
    const [former] = await db.select().from(accounts).where(eq(accounts.id, first.account.id));
    expect(former.handle).toMatch(/^former-qedmarket-[0-9a-f]{4}$/);
    expect(former.isPlatform).toBe(false);
    const flagged = await db.select().from(accounts).where(eq(accounts.isPlatform, true));
    expect(flagged.map((a) => a.id)).toEqual([second.account.id]);
    // The database refuses a second one whatever writes it.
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
    const platform = await personWithToken('platform');
    const admin = await personWithToken('root', ['read', 'trade', 'admin']);
    await setPlatformAccount(platform.account, db);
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
    expect(Object.fromEntries(ranked.map((r) => [r.handle, r.official]))).toEqual({ root: false });
  });
});
