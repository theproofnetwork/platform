import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { accounts, events, markets, outcomes, restingOrders, settings } from '@/db/schema';
import { buildBook, maxLossMicro, reserveMicro } from '@/lib/book';
import { depthRows, rowTotal } from '@/lib/book-depth';
import { toBookView, type BookExposureJson, type BookJson } from '@/lib/book-view';
import { costToMicro } from '@/lib/money';
import { trade } from '@/server/engine';
import { mintToken } from '@/server/tokens';
import { checkMoney } from '@/server/money-check';
import { BOOK_FADE_KEY, getBookFade } from '@/server/settings';
import { api, personWithToken } from './api-client';
import { closePool, db, makeMarket, makeTrader, resetDatabase, totalBalance } from './helpers';

/**
 * Issue #219, the view of the book (`GET /admin/markets/{id}/book` and the settings' `bookFade`): what a book's maker
 * stands to lose, read only and for admins, and the switch for whether it may step back. The depth the page draws is
 * `GET /markets/{id}/book`, the limit orders' route; one test here reads it as the page does.
 */

afterAll(closePool);
beforeEach(async () => {
  await resetDatabase();
}, 60_000);

const MAX = 10n ** 15n;
const M = 1_000_000n;

type Market = Awaited<ReturnType<typeof makeMarket>>;
const buy = (accountId: string, m: Market, side: 'yes' | 'no', shares: bigint) =>
  trade(accountId, m.marketId, side === 'yes' ? m.yes : m.no, shares, MAX, null, db);

const asAdmin = () => personWithToken('root', ['read', 'trade', 'admin']);
const exposure = (token: string | undefined, ref: string) =>
  api('GET', `/admin/markets/${ref}/book`, { token }) as Promise<{ status: number; body: BookExposureJson }>;

async function bookMarket(slug = 'a-book') {
  const creator = await makeTrader(`creator-${slug}`, 5_000n * M);
  return { creator, m: await makeMarket(creator.id, slug, slug, 'book') };
}

const big = (s: string) => BigInt(s);

describe('what a book maker stands to lose (issue #219)', () => {
  it('F-219-exposure-auth: admins only; a market with no book, or none at all, is not found; by id or slug', async () => {
    const { m } = await bookMarket();
    const trader = await personWithToken('alice');
    expect((await exposure(undefined, m.marketId)).status).toBe(401);
    expect((await exposure(trader.token, m.marketId)).status).toBe(403);
    const root = await asAdmin();
    expect((await exposure(root.token, m.marketId)).status).toBe(200);
    const [{ slug }] = await db.select({ slug: markets.slug }).from(markets).where(eq(markets.id, m.marketId));
    const bySlug = await exposure(root.token, slug);
    expect(bySlug.status).toBe(200);
    expect(bySlug.body.marketId).toBe(m.marketId);
    const post = await api('POST', `/admin/markets/${m.marketId}/book`, { token: root.token, body: {} });
    expect(post.status).toBe(405);
    expect(post.headers.get('allow')).toBe('GET');

    const creator = await makeTrader('lmsr-creator', 5_000n * M);
    const plain = await makeMarket(creator.id, 'plain', 'plain', 'lmsr');
    expect((await exposure(root.token, plain.marketId)).status).toBe(404);
    expect((await exposure(root.token, '00000000-0000-4000-8000-000000000000')).status).toBe(404);
    expect((await exposure(root.token, 'no-such-market')).status).toBe(404);
  });

  it('F-219-exposure-numbers: at the opening the reserve is the asks’ b·ln(2·0.99); after trades it keeps the spec’s bounds', async () => {
    const { m } = await bookMarket();
    const row = (await db.select().from(markets).where(eq(markets.id, m.marketId)))[0];
    const root = await asAdmin();
    const first = (await exposure(root.token, m.marketId)).body;
    expect(first).toMatchObject({
      positionMicro: '0',
      cashMicro: '0',
      lossMicro: '0',
      postedMicro: first.reserveMicro,
    });
    expect(big(first.collateralMicro)).toBe(row.collateralMicro);
    expect(big(first.maxLossMicro)).toBe(maxLossMicro(row.b));
    // Spec 3.4: asks from 50% to 99% add up to b·ln(0.99/0.5) = b·ln 1.98, for K = 100, 98.55.
    const expected = costToMicro(row.b * Math.log(1.98));
    expect(Math.abs(Number(big(first.reserveMicro) - expected))).toBeLessThanOrEqual(2);
    expect(first.levels).toEqual({ total: 98, traded: 0 });

    const trader = await makeTrader('trader', 5_000n * M);
    const moves: ['yes' | 'no', bigint][] = [
      ['yes', 120n],
      ['yes', 200n],
      ['no', 300n],
      ['no', 250n],
      ['yes', 40n],
    ];
    for (const [side, shares] of moves) {
      await buy(trader.id, m, side, shares * M);
      const now = (await exposure(root.token, m.marketId)).body;
      const [yes, no] = (
        await db.select().from(outcomes).where(eq(outcomes.marketId, m.marketId)).orderBy(outcomes.ordinal)
      ).map((o) => o.sharesMicro);
      const d = yes - no;
      expect(big(now.positionMicro)).toBe(d);
      const loss = big(now.lossMicro);
      const reserve = big(now.reserveMicro);
      // The loss is what the position still owes above its cash, and the reserve is the worst the book can come to.
      expect(loss).toBe((d < 0n ? -d : d) - big(now.cashMicro));
      expect(reserve).toBeGreaterThanOrEqual(loss);
      expect(reserve).toBeLessThanOrEqual(big(now.maxLossMicro));
      expect(big(now.maxLossMicro)).toBeLessThanOrEqual(big(now.collateralMicro));
      expect(big(now.postedMicro)).toBe(reserve - (loss > 0n ? loss : 0n));
      expect(big(now.postedMicro)).toBeGreaterThanOrEqual(0n);
      expect(now.levels.traded).toBeGreaterThan(0);
      expect(now.levels.traded).toBeLessThanOrEqual(now.levels.total);
    }
    // The same number the book's own function gives for the state it is in.
    const last = (await exposure(root.token, m.marketId)).body;
    const stored = (await db.select().from(markets).where(eq(markets.id, m.marketId)))[0];
    expect(big(last.reserveMicro)).toBe(
      reserveMicro(buildBook(stored.b), { d: big(last.positionMicro), cash: big(last.cashMicro) }),
    );
  });

  it('F-219-exposure-readonly: reading it moves no money and writes nothing', async () => {
    const { m } = await bookMarket();
    const trader = await makeTrader('trader', 5_000n * M);
    await buy(trader.id, m, 'yes', 90n * M);
    const root = await asAdmin();
    const before = [await totalBalance(), (await db.select().from(events)).length];
    for (let i = 0; i < 3; i += 1) await exposure(root.token, m.marketId);
    expect([await totalBalance(), (await db.select().from(events)).length]).toEqual(before);
    expect((await checkMoney(db)).problems).toEqual([]);
  });
});

describe('the fade switch in the settings (issue #219)', () => {
  it('F-219-fade-setting: off until an admin says auto, validated, kept, and logged like the other settings', async () => {
    const root = await asAdmin();
    expect(await getBookFade()).toBe('off');
    const read = await api('GET', '/admin/settings', { token: root.token });
    expect(read.body.bookFade).toBe('off');
    expect(read.body.allowed.bookFade).toEqual(['off', 'auto']);

    const refused = await api('PATCH', '/admin/settings', { token: root.token, body: { bookFade: 'sometimes' } });
    expect(refused.status).toBe(400);
    expect(await db.select().from(settings)).toEqual([]);

    const set = await api('PATCH', '/admin/settings', { token: root.token, body: { bookFade: 'auto' } });
    expect(set.status).toBe(200);
    expect(set.body.bookFade).toBe('auto');
    expect(await getBookFade()).toBe('auto');
    const rows = await db.select().from(settings).where(eq(settings.key, BOOK_FADE_KEY));
    expect(rows.map((r) => r.value)).toEqual(['auto']);
    // (The change is in the event log like any other setting: `F-408-settings-log`.)

    // A value written by hand that is not one of the two counts as off, so a mistake cannot stop trading.
    await db.update(settings).set({ value: 'nonsense' }).where(eq(settings.key, BOOK_FADE_KEY));
    expect(await getBookFade()).toBe('off');
    // And a trader cannot.
    const trader = await personWithToken('alice');
    expect((await api('PATCH', '/admin/settings', { token: trader.token, body: { bookFade: 'off' } })).status).toBe(
      403,
    );
  });
});

describe('the depth as the page reads it (issue #219)', () => {
  it('F-219-depth-page: levels from the real route turn into rows; other people’s orders are sums, the viewer’s own are marked, nobody is named', async () => {
    const { m } = await bookMarket();
    const alice = await makeTrader('alice', 5_000n * M);
    const bob = await makeTrader('bob', 5_000n * M);
    // Resting orders by hand: placing one is the limit orders' work; the depth only reads the table. A buy of YES at
    // 40% for 10 shares (its escrow 4 credits), and a sale of YES at 60% (shares held, no escrow) for 3.
    await db.insert(restingOrders).values([
      {
        marketId: m.marketId,
        accountId: alice.id,
        outcome: 'yes',
        side: 'buy',
        limitTicks: 40,
        sizeMicro: 10n * M,
        remainingMicro: 10n * M,
        escrowMicro: 4n * M,
      },
      {
        marketId: m.marketId,
        accountId: bob.id,
        outcome: 'yes',
        side: 'buy',
        limitTicks: 40,
        sizeMicro: 5n * M,
        remainingMicro: 5n * M,
        escrowMicro: 2n * M,
      },
      {
        marketId: m.marketId,
        accountId: bob.id,
        outcome: 'yes',
        side: 'sell',
        limitTicks: 60,
        sizeMicro: 3n * M,
        remainingMicro: 3n * M,
        escrowMicro: 0n,
      },
    ]);

    const anonymous = await api('GET', `/markets/${m.marketId}/book`);
    expect(anonymous.status).toBe(200);
    const json = anonymous.body as BookJson;
    expect(json.hasBook).toBe(true);
    // Nobody is named: the answer has no account id or handle in it.
    const text = JSON.stringify(json);
    for (const who of [alice, bob]) expect(text).not.toContain(who.id);
    expect(text).not.toMatch(/alice|bob/);

    const view = toBookView(json);
    const rows = depthRows(view.depth);
    // At the opening the maker offers every level it has: up the asks from 51%, down the bids to 1%.
    expect(rows.asks[0].from).toBe(51);
    // (a bid at its price rounded down: the level from 49% to 50% is a bid at 49)
    expect(rows.bids[0].from).toBe(49);
    expect(rows.asks.every((r) => r.makerTakenMicro === 0n)).toBe(true);
    // The people's orders are on their levels, summed, not the viewer's.
    const at40 = rows.bids.find((r) => r.from === 40)!;
    expect(at40.othersMicro).toBe(15n * M);
    expect(at40.yoursMicro).toBe(0n);
    expect(rowTotal(at40)).toBe(at40.makerOpenMicro + 15n * M);
    const at60 = rows.asks.find((r) => r.from === 60)!;
    expect(at60.othersMicro).toBe(3n * M);

    // Alice sees her own 10 shares apart from Bob's 5.
    const own = toBookView((await api('GET', `/markets/${m.marketId}/book`, { token: await tokenFor(alice.id) })).body);
    const aliceAt40 = depthRows(own.depth).bids.find((r) => r.from === 40)!;
    expect([aliceAt40.yoursMicro, aliceAt40.othersMicro]).toEqual([10n * M, 5n * M]);
  });
});

/** A token for an account made with `makeTrader`, which has none. */
async function tokenFor(accountId: string): Promise<string> {
  const [account] = await db.select().from(accounts).where(eq(accounts.id, accountId));
  return (await mintToken({ account, name: 'test', scopes: ['read'] })).token;
}
