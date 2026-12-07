import { and, eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { events, markets, settings } from '@/db/schema';
import { CREATOR_FEE_SHARE_BPS, TRADE_FEE_BPS } from '@/lib/fee';
import { registerMaker, unregisterMaker } from '@/server/makers';
import { lmsr } from '@/server/makers/lmsr';
import {
  CREATOR_FEE_SHARE_BPS_KEY,
  DEFAULT_MARKET_MAKER_KEY,
  getCreatorFeeShareBps,
  getDefaultMarketMaker,
  getSettings,
  getTradeFeeBps,
  TRADE_FEE_BPS_KEY,
} from '@/server/settings';
import { api, personWithToken } from './api-client';
import { clearSettings, closePool, db, makeMarket, makeTrader, resetDatabase } from './helpers';

/**
 * Issue #408: the admins' settings, `GET`/`PATCH /api/v1/admin/settings`: admin scope, validated, kept in the
 * `settings` table, read on every request, and written to the event log like the other admin actions.
 */

beforeEach(async () => {
  await resetDatabase();
  // These tests are about the defaults: no row the other tests pin (`helpers.ts`).
  await clearSettings();
}, 60_000);

afterAll(closePool);

const admin = () => personWithToken('root', ['read', 'trade', 'admin']);
const patch = (token: string | undefined, body: unknown) => api('PATCH', '/admin/settings', { token, body });

// The book and a fee of 0.5% since Dec 5 (owner, #219).
const DEFAULTS = {
  defaultMarketMaker: 'book',
  tradeFeeBps: 50,
  creatorFeeShareBps: 0,
  // The daily trading bonus (#223): 50, for a fill of at least a quarter of it.
  dailyTradingBonusMicro: '50000000',
  dailyTradingBonusMinFillBps: 2500,
  allowed: {
    defaultMarketMaker: ['lmsr', 'book'],
    tradeFeeBps: { min: 0, max: 500 },
    creatorFeeShareBps: { min: 0, max: 5000 },
    dailyTradingBonusMicro: { min: '0', max: '1000000000' },
    dailyTradingBonusMinFillBps: { min: 0, max: 10000 },
  },
  updatedAt: null,
  updatedBy: null,
};

describe('admin settings (issue #408)', () => {
  it('F-408-settings-auth: admin scope only: nobody gets 401, a trader 403, on both methods; other methods say what is allowed', async () => {
    const trader = await personWithToken('alice');
    expect((await api('GET', '/admin/settings')).status).toBe(401);
    expect((await patch(undefined, { tradeFeeBps: 100 })).status).toBe(401);
    expect((await api('GET', '/admin/settings', { token: trader.token })).status).toBe(403);
    expect((await patch(trader.token, { tradeFeeBps: 100 })).status).toBe(403);
    // Nothing was written by the refused ones.
    expect(await db.select().from(settings)).toEqual([]);
    const root = await admin();
    expect((await api('GET', '/admin/settings', { token: root.token })).status).toBe(200);
    const post = await api('POST', '/admin/settings', { token: root.token, body: {} });
    expect(post.status).toBe(405);
    expect(post.headers.get('allow')).toBe('GET, PATCH');
  });

  it('F-408-settings-defaults: nothing set, every setting has its default, with what each may be', async () => {
    const root = await admin();
    expect(await getDefaultMarketMaker()).toBe('book');
    expect(await getTradeFeeBps()).toBe(TRADE_FEE_BPS.default);
    expect(await getCreatorFeeShareBps()).toBe(CREATOR_FEE_SHARE_BPS.default);
    const res = await api('GET', '/admin/settings', { token: root.token });
    expect(res.status).toBe(200);
    expect(res.body).toEqual(DEFAULTS);
  });

  it('F-408-settings-change: a change is read back with who and when, applies at once, and is one row a key', async () => {
    const root = await admin();
    const res = await patch(root.token, { tradeFeeBps: 100, creatorFeeShareBps: 2500, defaultMarketMaker: 'lmsr' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      defaultMarketMaker: 'lmsr',
      tradeFeeBps: 100,
      creatorFeeShareBps: 2500,
      updatedBy: root.account.handle,
    });
    expect(typeof res.body.updatedAt).toBe('string');
    expect((await api('GET', '/admin/settings', { token: root.token })).body).toEqual(res.body);
    expect(await getTradeFeeBps()).toBe(100);
    expect(await getCreatorFeeShareBps()).toBe(2500);
    const rows = await db.select().from(settings);
    expect(rows.map((r) => [r.key, r.value, r.updatedBy]).sort()).toEqual(
      [
        [CREATOR_FEE_SHARE_BPS_KEY, 2500, root.account.id],
        [DEFAULT_MARKET_MAKER_KEY, 'lmsr', root.account.id],
        [TRADE_FEE_BPS_KEY, 100, root.account.id],
      ].sort(),
    );
    // Again: the same row changes, it doesn't grow; the setting not given stays.
    expect((await patch(root.token, { tradeFeeBps: 500 })).body).toMatchObject({
      tradeFeeBps: 500,
      creatorFeeShareBps: 2500,
    });
    expect(await db.select().from(settings)).toHaveLength(3);
    expect((await getSettings()).tradeFeeBps).toBe(500);
  });

  it('F-408-settings-validation: the fee is a whole 0 to 500, the share 0 to 5000, the maker a registered type, nothing else; a refusal changes nothing', async () => {
    const root = await admin();
    expect((await patch(root.token, { tradeFeeBps: 100 })).status).toBe(200);
    for (const bad of [-1, 501, 1.5, '100', null, true, [100], {}]) {
      const res = await patch(root.token, { tradeFeeBps: bad });
      expect(res.status, JSON.stringify(bad)).toBe(400);
      expect(res.body.error.code).toBe('validation_error');
    }
    for (const bad of [-1, 5001, 0.5, '50', null, false]) {
      const res = await patch(root.token, { creatorFeeShareBps: bad });
      expect(res.status, JSON.stringify(bad)).toBe(400);
    }
    // A type nobody registered, with a message that lists the ones there are; a wrong shape is a 400 too.
    const unknown = await patch(root.token, { defaultMarketMaker: 'order-book' });
    expect(unknown.status).toBe(400);
    expect(unknown.body.error.message).toContain('lmsr');
    for (const bad of [1, null, '', ['lmsr']]) {
      expect((await patch(root.token, { defaultMarketMaker: bad })).status, JSON.stringify(bad)).toBe(400);
    }
    // One bad value refuses the whole request: the good one beside it is not written.
    expect((await patch(root.token, { creatorFeeShareBps: 1000, tradeFeeBps: 999 })).status).toBe(400);
    // An unknown setting is refused too, so a typo isn't taken for a change.
    expect((await patch(root.token, { tradeFeeBp: 3 })).status).toBe(400);
    expect((await api('PATCH', '/admin/settings', { token: root.token })).status).toBe(400);
    expect((await api('GET', '/admin/settings', { token: root.token })).body).toMatchObject({
      tradeFeeBps: 100,
      creatorFeeShareBps: 0,
    });
    // The ends are fine.
    for (const body of [
      { tradeFeeBps: 0 },
      { tradeFeeBps: 500 },
      { creatorFeeShareBps: 0 },
      { creatorFeeShareBps: 5000 },
    ]) {
      expect((await patch(root.token, body)).status, JSON.stringify(body)).toBe(200);
    }
  });

  it('F-408-settings-empty: nothing to change changes nothing, and logs nothing', async () => {
    const root = await admin();
    const res = await patch(root.token, {});
    expect(res.status).toBe(200);
    expect(res.body).toEqual(DEFAULTS);
    expect(await db.select().from(settings)).toEqual([]);
  });

  it('F-408-settings-log: every change is in the event log, under the admin that made it', async () => {
    const root = await admin();
    const other = await personWithToken('other', ['read', 'trade', 'admin']);
    const logged = async (who: string) =>
      (
        await db
          .select()
          .from(events)
          .where(and(eq(events.kind, 'settings.changed'), eq(events.accountId, who)))
      ).length;
    // The log is written in the background, after the commit.
    const until = async (who: string, n: number) => {
      for (let i = 0; i < 100 && (await logged(who)) < n; i += 1) await new Promise((r) => setTimeout(r, 20));
    };
    await patch(root.token, { tradeFeeBps: 30 });
    await until(root.account.id, 1);
    expect(await logged(root.account.id)).toBe(1);
    await patch(other.token, { tradeFeeBps: 50 });
    await patch(root.token, { creatorFeeShareBps: 100 });
    await until(other.account.id, 1);
    await until(root.account.id, 2);
    expect(await logged(root.account.id)).toBe(2);
    expect(await logged(other.account.id)).toBe(1);
    // The row keeps only the last change: root's.
    expect((await api('GET', '/admin/settings', { token: root.token })).body.updatedBy).toBe(root.account.handle);
    // A refused or empty request logs nothing.
    await patch(root.token, { tradeFeeBps: 501 });
    await patch(root.token, {});
    await new Promise((r) => setTimeout(r, 100));
    expect(await logged(root.account.id)).toBe(2);
  });

  it('F-408-settings-bad-rows: a value in the database that is not valid counts as the default, never an error', async () => {
    await db.insert(settings).values([
      { key: TRADE_FEE_BPS_KEY, value: 'lots' },
      { key: CREATOR_FEE_SHARE_BPS_KEY, value: 9000 },
      { key: DEFAULT_MARKET_MAKER_KEY, value: 'nobody-registered-this' },
    ]);
    expect(await getTradeFeeBps()).toBe(TRADE_FEE_BPS.default);
    expect(await getCreatorFeeShareBps()).toBe(0);
    expect(await getDefaultMarketMaker()).toBe('book');
    await db.update(settings).set({ value: 250 }).where(eq(settings.key, TRADE_FEE_BPS_KEY));
    expect(await getTradeFeeBps()).toBe(250);
  });

  it('F-408-settings-types: the allowed makers are the registered ones, and a registered type can be the default', async () => {
    const root = await admin();
    registerMaker({ ...lmsr, type: 'second' });
    try {
      expect((await api('GET', '/admin/settings', { token: root.token })).body.allowed.defaultMarketMaker).toEqual([
        'lmsr',
        'book',
        'second',
      ]);
      expect((await patch(root.token, { defaultMarketMaker: 'second' })).body.defaultMarketMaker).toBe('second');
      // A market opened now gets it, and keeps it when the default changes (issue #408).
      const creator = await makeTrader('creator');
      const first = await makeMarket(creator.id, 'second-type');
      const [row] = await db.select().from(markets).where(eq(markets.id, first.marketId));
      expect(row.maker).toBe('second');
      await patch(root.token, { defaultMarketMaker: 'lmsr' });
      const later = await makeMarket(creator.id, 'back-to-lmsr');
      const rows = await db.select().from(markets);
      expect(rows.find((m) => m.id === first.marketId)?.maker).toBe('second');
      expect(rows.find((m) => m.id === later.marketId)?.maker).toBe('lmsr');
    } finally {
      unregisterMaker('second');
    }
  });

  it('F-408-settings-openapi: the OpenAPI document describes both methods, admin only, with the three settings', async () => {
    const doc = (await api('GET', '/openapi.json')).body;
    const path = doc.paths['/admin/settings'];
    expect(Object.keys(path).sort()).toEqual(['get', 'patch']);
    for (const op of [path.get, path.patch]) expect(op.security).toEqual([{ bearer: ['admin'] }, { session: [] }]);
    expect(path.patch.requestBody.content['application/json'].schema).toBeDefined();
    const request = JSON.stringify(doc.components.schemas.AdminSettingsRequest);
    for (const key of ['defaultMarketMaker', 'tradeFeeBps', 'creatorFeeShareBps']) expect(request).toContain(key);
    expect(request).toContain('"maximum":500');
    expect(request).toContain('"maximum":5000');
  });
});
