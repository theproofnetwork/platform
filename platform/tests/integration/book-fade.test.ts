import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { accounts, bookFadeEvents, markets, settings } from '@/db/schema';
import type { RealDepth, SideSteps } from '@/lib/book-fade';
import { decodeFade } from '@/lib/book-fade-params';
import { withinBudget } from '@/lib/book-fade';
import { depthSource, fadeMarket, getFadeSettings, makerState, readBookFade, setMarketFade } from '@/server/book-fade';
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

/**
 * Real depth of about 70% of b* on each side of the price (a bid at the tick below it, an ask at the tick above), where
 * the gradual fade (owner, Dec 5) pulls half of the maker's unfilled levels; then the hold, then the run that pulls them.
 * Returns the steps the market is at.
 */
async function partOut(id: string, at = T0): Promise<SideSteps> {
  const market = await row(id);
  // The maker's price now, near enough to the reference price the rule computes (the mid of the whole book).
  const ref = market.headline != null ? Math.round(market.headline * 100) : 50;
  const size = BigInt(Math.round((0.7 * market.b * 0.1) / ((ref / 100) * (1 - ref / 100))));
  const depth: RealDepth = { bid: new Map([[ref - 1, size]]), ask: new Map([[ref + 1, size]]) };
  await fadeMarket(id, { depth, now: at });
  await fadeMarket(id, { depth, now: at + HOLD });
  return decodeFade((await row(id)).makerParams!, market.b).steps ?? { up: 0, down: 0 };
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

  it('F-219-fade-partial-resolve: a market with part of its levels pulled resolves with the money conserved', async () => {
    const { m } = await bookMarket();
    const t = await makeTrader('t5', 5_000n * M);
    const total = await totalBalance();
    await trade(t.id, m.marketId, m.yes, 20n * M, MAX, null, db);
    const steps = await partOut(m.marketId);
    expect(steps.up + steps.down).toBeGreaterThan(0);
    expect(steps.up < 4 || steps.down < 4).toBe(true);
    // Some levels pulled, some still quoted: a trade between still fills against the quoted ones.
    const layer = decodeFade((await row(m.marketId)).makerParams!, (await row(m.marketId)).b).layers[0];
    expect(layer.shelf.up.length + layer.shelf.down.length).toBeGreaterThan(0);
    expect(layer.up.length + layer.down.length).toBeGreaterThan(0);
    await trade(t.id, m.marketId, m.no, 10n * M, MAX, null, db);
    expect((await checkMoney(db)).problems).toEqual([]);
    expect(await resolve(m.marketId, 'no', null, db)).toBe(true);
    expect((await checkMoney(db)).problems).toEqual([]);
    expect(await totalBalance()).toBe(total);
  });

  it('F-219-fade-partial-void: a market with part of its levels pulled voids with the money conserved', async () => {
    const { m } = await bookMarket();
    const t = await makeTrader('t6', 5_000n * M);
    const root = await admin();
    const total = await totalBalance();
    await trade(t.id, m.marketId, m.no, 15n * M, MAX, null, db);
    const steps = await partOut(m.marketId);
    expect(steps.up + steps.down).toBeGreaterThan(0);
    expect(steps.up < 4 || steps.down < 4).toBe(true);
    await trade(t.id, m.marketId, m.yes, 5n * M, MAX, null, db);
    expect((await checkMoney(db)).problems).toEqual([]);
    await voidMarket(m.marketId, root.account.id, 'test', db, 10n ** 15n);
    expect((await checkMoney(db)).problems).toEqual([]);
    expect(await totalBalance()).toBe(total);
  });

  it('F-219-fade-consolidate: a book that thins out again and again gets its market maker back each time, at its old prices', async () => {
    const { creator, m } = await bookMarket();
    const t = await makeTrader('t7', 5_000n * M);
    const root = await admin();
    const total = await totalBalance();
    await setMarketFade(m.marketId, { rule: { holdMs: 0 } }, creator, db);
    const around = (centre: number, size: bigint): RealDepth => ({
      bid: new Map([[centre - 1, size]]),
      ask: new Map([[centre + 1, size]]),
    });
    const quoting = async () => {
      const view = await readBookFade(m.marketId, db, { depth: none() });
      return ['up', 'down'].every((side) => view.levels.some((l) => l.side === side && l.status === 'open'));
    };
    let now = T0;
    for (let round = 0; round < 7; round += 1) {
      // Real orders cover the book at its price: every level is pulled. Then they thin out to a micro-share 20 points
      // away: the pulled levels look stale against that mid, but a micro-share is no price (`book-fade-anchor.test.ts`),
      // so they come back at the old state; the default rule never re-anchors (`reanchor`, the unit tests have it on).
      const here = (await readBookFade(m.marketId, db, { depth: none() })).referenceTicks!;
      const there = here + (here > 50 ? -20 : 20);
      await fadeMarket(m.marketId, { depth: around(here, HUGE), now: (now += 1000) });
      await fadeMarket(m.marketId, { depth: around(there, 1n), now: (now += 1000) });
      expect(await quoting()).toBe(true);
      // A trade between, so the layers carry inventory.
      await trade(t.id, m.marketId, round % 2 === 0 ? m.yes : m.no, 5n * M, MAX, null, db);
      const params = (await row(m.marketId)).makerParams!;
      const layers = decodeFade(params, (await row(m.marketId)).b).layers;
      expect(layers.length).toBeLessThanOrEqual(4);
      expect(withinBudget((await row(m.marketId)).b, layers)).toBe(true);
      expect((await checkMoney(db)).problems).toEqual([]);
    }
    const kinds = (await events(m.marketId)).map((e) => e.kind);
    expect(kinds.filter((k) => k === 'reanchor')).toEqual([]);
    expect(kinds.filter((k) => k === 'in').length).toBeGreaterThanOrEqual(7);
    const layers = decodeFade((await row(m.marketId)).makerParams!, (await row(m.marketId)).b).layers;
    expect(layers).toHaveLength(1);
    // The read for admins agrees: exposure plus posted reserve within the collateral.
    const view = await readBookFade(m.marketId, db, { depth: none() });
    expect(view.money.reserveMicro).toBeLessThanOrEqual(view.money.budgetMicro);
    expect(view.money.exposureMicro + view.money.postedReserveMicro).toBeLessThanOrEqual(view.money.budgetMicro);
    // And it ends with the money conserved, to the micro-unit.
    await voidMarket(m.marketId, root.account.id, 'test', db, 10n ** 15n);
    expect((await checkMoney(db)).problems).toEqual([]);
    expect(await totalBalance()).toBe(total);
  });

  it('F-219-fade-rule-inverted: a market rule the setting inverted is set aside, a setting that would invert one is refused, and a mode change alone still works', async () => {
    const { creator, m } = await bookMarket();
    const root = await admin();
    // The market's own rule: in at 90 (valid below the default out of 125).
    await setMarketFade(m.marketId, { rule: { inPct: 90 } }, creator, db);
    // A setting of out at 80 would leave that market with in 90 above out 80: refused, naming the market.
    const refused = await api('PATCH', '/admin/book-fade', { token: root.token, body: { rule: { outPct: 80 } } });
    expect(refused.status).toBe(400);
    expect(JSON.stringify(refused.body)).toContain(m.slug ?? 'fade');
    // Written past the check (an older server, by hand): the market's rule is set aside and the setting holds.
    await db.insert(settings).values({
      key: 'book_fade_rule',
      value: { bandTicks: 99, outPct: 80, inPct: 75, holdSeconds: 0 },
    });
    const read = await readBookFade(m.marketId, db, { depth: none() });
    expect(read.rule).toMatchObject({ outPct: 80, inPct: 75 });
    expect(read.rule.inPct).toBeLessThan(read.rule.outPct);
    // The fade runs on that rule and holds the money.
    await fadeMarket(m.marketId, { depth: deep(), now: T0 });
    expect(makerState(await row(m.marketId)).state).toBe('faded');
    // A change of the mode alone is not refused for the stored rule the new setting made invalid.
    await setMarketFade(m.marketId, { mode: 'off' }, creator, db);
    expect(makerState(await row(m.marketId)).state).toBe('whole');
    expect((await checkMoney(db)).problems).toEqual([]);
  });

  it('F-219-fade-savepoint: a database error inside the fade rolls back to its savepoint, and the order goes through', async () => {
    const { m } = await bookMarket();
    const t = await makeTrader('t8', 5_000n * M);
    const total = await totalBalance();
    depthSource.read = async (ex) => {
      // An error of the database itself: without a savepoint it would abort the order's transaction.
      await ex.execute(sql`select * from no_such_table_for_the_fade`);
      return none();
    };
    await trade(t.id, m.marketId, m.yes, 2n * M, MAX, null, db);
    await trade(t.id, m.marketId, m.no, M, MAX, null, db);
    expect((await row(m.marketId)).orderCount).toBe(2);
    expect((await events(m.marketId)).length).toBe(0);
    expect((await checkMoney(db)).problems).toEqual([]);
    expect(await totalBalance()).toBe(total);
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
