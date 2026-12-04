import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { accounts, bookFadeEvents, markets } from '@/db/schema';
import type { RealDepth } from '@/lib/book-fade';
import { depthSource, fadeMarket, getFadeSettings, makerState } from '@/server/book-fade';
import { resolve, trade, voidMarket } from '@/server/engine';
import { checkMoney } from '@/server/money-check';
import { api, personWithToken } from './api-client';
import { closePool, db, makeMarket, makeTrader, resetDatabase, totalBalance } from './helpers';

/**
 * Issue #219, step 10 of `specs/market-maker.md`: the reversible fade of the book maker. The maker's unfilled levels
 * are taken back where real orders give the depth, and offered again when it goes. The rule itself is
 * `tests/unit/book-fade.test.ts`; here is the stored state, the engine hook, the settings and the money.
 */

afterAll(closePool);
beforeEach(async () => {
  depthSource.read = async () => none();
  await resetDatabase();
}, 60_000);

const M = 1_000_000n;
const MAX = 10n ** 15n;
const HUGE = 10n ** 18n;
const T0 = 1_800_000_000_000;
const HOLD = 12 * 3_600_000 + 1000;

/** Real orders all round the middle: enough to cover every level of the band at once. */
function deep(): RealDepth {
  const bid = new Map<number, bigint>();
  const ask = new Map<number, bigint>();
  for (let t = 30; t <= 49; t++) bid.set(t, HUGE);
  for (let t = 51; t <= 70; t++) ask.set(t, HUGE);
  return { bid, ask };
}
function none(): RealDepth {
  return { bid: new Map(), ask: new Map() };
}

const row = async (id: string) => (await db.select().from(markets).where(eq(markets.id, id)))[0];
const events = async (id: string) => db.select().from(bookFadeEvents).where(eq(bookFadeEvents.marketId, id));

async function bookMarket(slug = 'fade') {
  const creator = await makeTrader(`creator-${slug}`);
  const m = await makeMarket(creator.id, slug, slug, 'book');
  return { creator, m };
}

/** Takes the levels back: one run to start the hold, one after it. */
async function fadeOut(id: string, at = T0) {
  await fadeMarket(id, { depth: deep(), now: at });
  return fadeMarket(id, { depth: deep(), now: at + HOLD });
}

async function admin() {
  const a = await personWithToken('root', ['read', 'trade', 'admin']);
  await db.update(accounts).set({ isAdmin: true }).where(eq(accounts.id, a.account.id));
  return a;
}

describe('the fade of the book maker (issue #219)', () => {
  it('F-219-fade-none: a book with no real orders never fades, and a market of another maker has no state', async () => {
    const { m } = await bookMarket();
    const before = (await row(m.marketId)).makerParams;
    expect(await fadeMarket(m.marketId, { depth: none(), now: T0 })).toBe(false);
    expect(await fadeMarket(m.marketId, { depth: none(), now: T0 + 3_600_000 })).toBe(false);
    expect((await row(m.marketId)).makerParams).toBe(before);
    expect(makerState(await row(m.marketId))).toEqual({ state: 'whole', since: null, reason: null });
    const lmsr = await makeMarket((await makeTrader('c2')).id, 'plain', 'plain');
    expect(await fadeMarket(lmsr.marketId, { depth: deep(), now: T0 })).toBe(false);
    expect((await events(m.marketId)).length).toBe(0);
  });

  it('F-219-fade-out-in: real depth takes the levels back after the hold, and its going brings them back', async () => {
    const { m } = await bookMarket();
    // Inside the hold nothing is taken back: the call only starts the timers.
    await fadeMarket(m.marketId, { depth: deep(), now: T0 });
    expect(makerState(await row(m.marketId)).state).toBe('whole');
    // After it the levels in the band are on the shelf.
    expect(await fadeMarket(m.marketId, { depth: deep(), now: T0 + HOLD })).toBe(true);
    const faded = makerState(await row(m.marketId));
    expect(faded.state).toBe('faded');
    expect(faded.reason).toBe('real_depth');
    expect(faded.since?.getTime()).toBe(T0 + HOLD);
    expect((await events(m.marketId)).length).toBeGreaterThan(0);
    // The depth goes: the levels are offered again, the state is whole.
    expect(await fadeMarket(m.marketId, { depth: none(), now: T0 + 2 * HOLD })).toBe(true);
    expect(makerState(await row(m.marketId)).state).toBe('whole');
    // No money moved: a fade is not a trade.
    expect((await checkMoney(db)).problems).toEqual([]);
  });

  it('F-219-fade-market-field: the Market response carries makerState on a book market only, with no numbers', async () => {
    const { m } = await bookMarket();
    await fadeOut(m.marketId);
    const res = await api('GET', `/markets/${m.marketId}`);
    expect(res.status).toBe(200);
    expect(Object.keys(res.body.makerState).sort()).toEqual(['reason', 'since', 'state']);
    expect(res.body.makerState.state).toBe('faded');
    const plain = await makeMarket((await makeTrader('c3')).id, 'plain2', 'plain2');
    expect((await api('GET', `/markets/${plain.marketId}`)).body.makerState).toBeUndefined();
  });

  it('F-219-fade-kill-switch: book_fade off brings every faded book back at once and keeps it whole', async () => {
    const { m } = await bookMarket();
    await fadeOut(m.marketId);
    expect(makerState(await row(m.marketId)).state).toBe('faded');
    const root = await admin();
    expect((await getFadeSettings()).mode).toBe('auto');
    const off = await api('PATCH', '/admin/book-fade', { token: root.token, body: { mode: 'off' } });
    expect(off.status).toBe(200);
    expect(makerState(await row(m.marketId)).state).toBe('whole');
    expect(await fadeOut(m.marketId, T0 + 10 * HOLD)).toBe(false);
    expect(makerState(await row(m.marketId)).state).toBe('whole');
    await api('PATCH', '/admin/book-fade', { token: root.token, body: { mode: 'auto' } });
    expect(await fadeOut(m.marketId, T0 + 20 * HOLD)).toBe(true);
  });

  it('F-219-fade-market-override: a market’s own mode beats the setting, and null goes back to it', async () => {
    const { m } = await bookMarket();
    const root = await admin();
    const set = await api('PATCH', `/admin/book-fade/${m.marketId}`, { token: root.token, body: { mode: 'off' } });
    expect(set.status).toBe(200);
    expect(await fadeOut(m.marketId)).toBe(false);
    const read = await api('GET', `/admin/book-fade/${m.marketId}`, { token: root.token });
    expect(read.body.mode).toBe('off');
    expect(read.body.modeSource).toBe('market');
    await api('PATCH', `/admin/book-fade/${m.marketId}`, { token: root.token, body: { mode: null } });
    expect(await fadeOut(m.marketId, T0 + 10 * HOLD)).toBe(true);
    expect((await api('GET', `/admin/book-fade/${m.marketId}`, { token: root.token })).body.modeSource).toBe('setting');
  });

  it('F-219-fade-admin: the admin routes are for admins; the list and the read show the state and the money', async () => {
    const { m } = await bookMarket();
    const trader = await personWithToken('trader', ['read', 'trade']);
    expect((await api('GET', '/admin/book-fade')).status).toBe(401);
    expect((await api('GET', '/admin/book-fade', { token: trader.token })).status).toBe(403);
    expect((await api('PATCH', `/admin/book-fade/${m.marketId}`, { token: trader.token, body: {} })).status).toBe(403);
    const root = await admin();
    await fadeOut(m.marketId);
    const list = await api('GET', '/admin/book-fade', { token: root.token });
    expect(list.status).toBe(200);
    expect(list.body.items.find((i: { marketId: string }) => i.marketId === m.marketId).state).toBe('faded');
    const one = await api('GET', `/admin/book-fade/${m.marketId}`, { token: root.token });
    expect(one.body.state).toBe('faded');
    expect(BigInt(one.body.money.reserveMicro)).toBeLessThanOrEqual(BigInt(one.body.money.budgetMicro));
    const bad = await api('PATCH', '/admin/book-fade', {
      token: root.token,
      body: { rule: { outPct: 40, inPct: 60 } },
    });
    expect(bad.status).toBeGreaterThanOrEqual(400);
  });

  it('F-219-fade-money-resolve: a faded market resolves with the money conserved, to the micro-unit', async () => {
    const { m } = await bookMarket();
    const t = await makeTrader('t1', 5_000n * M);
    const total = await totalBalance();
    await trade(t.id, m.marketId, m.yes, 20n * M, MAX, null, db);
    await fadeOut(m.marketId);
    expect(makerState(await row(m.marketId)).state).toBe('faded');
    expect((await checkMoney(db)).problems).toEqual([]);
    expect(await resolve(m.marketId, 'yes', null, db)).toBe(true);
    expect((await checkMoney(db)).problems).toEqual([]);
    expect(await totalBalance()).toBe(total);
  });

  it('F-219-fade-money-void: a faded market voids with the money conserved, and a trade between keeps it', async () => {
    const { m } = await bookMarket();
    const t = await makeTrader('t2', 5_000n * M);
    const root = await admin();
    const total = await totalBalance();
    await trade(t.id, m.marketId, m.no, 15n * M, MAX, null, db);
    await fadeOut(m.marketId);
    await trade(t.id, m.marketId, m.yes, 5n * M, MAX, null, db);
    expect((await checkMoney(db)).problems).toEqual([]);
    await voidMarket(m.marketId, root.account.id, 'test', db, 10n ** 15n);
    expect((await checkMoney(db)).problems).toEqual([]);
    expect(await totalBalance()).toBe(total);
    expect((await row(m.marketId)).status).toBe('voided');
  });

  it('F-219-fade-hook: an order runs the rule in its transaction, and an unreadable depth never fails the order', async () => {
    const { m } = await bookMarket();
    const t = await makeTrader('t3', 5_000n * M);
    depthSource.read = async () => deep();
    await trade(t.id, m.marketId, m.yes, M, MAX, null, db);
    expect((await row(m.marketId)).orderCount).toBe(1);
    depthSource.read = async () => {
      throw new Error('depth unreadable');
    };
    await trade(t.id, m.marketId, m.yes, M, MAX, null, db);
    expect((await row(m.marketId)).orderCount).toBe(2);
    expect((await checkMoney(db)).problems).toEqual([]);
  });
});
