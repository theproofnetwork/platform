import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { restingOrders } from '@/db/schema';
import { depthRows, rowTotal } from '@/lib/book-depth';
import { toBookView, type BookJson } from '@/lib/book-view';
import { api, personWithToken } from './api-client';
import { closePool, db, makeMarket, makeTrader, resetDatabase } from './helpers';

/**
 * Issue #219, the depth as the problem page reads it: the limit orders' `GET /markets/{id}/book` turned into rows.
 */

afterAll(closePool);
beforeEach(async () => {
  await resetDatabase();
}, 60_000);

const M = 1_000_000n;

async function bookMarket(slug = 'a-book') {
  const creator = await makeTrader(`creator-${slug}`, 5_000n * M);
  return { creator, m: await makeMarket(creator.id, slug, slug, 'book') };
}

describe('the depth as the page reads it (issue #219)', () => {
  it('F-219-depth-page: levels from the real route turn into rows; other people’s orders are sums, the viewer’s own are marked, nobody is named', async () => {
    const { m } = await bookMarket();
    const alice = await personWithToken('alice');
    const bob = await personWithToken('bob');
    // Resting orders by hand: placing one is the limit orders' work; the depth only reads the table. A buy of YES at
    // 40% for 10 shares (its escrow 4 credits), and a sale of YES at 60% (shares held, no escrow) for 3.
    await db.insert(restingOrders).values([
      {
        marketId: m.marketId,
        accountId: alice.account.id,
        outcome: 'yes',
        side: 'buy',
        limitTicks: 40,
        sizeMicro: 10n * M,
        remainingMicro: 10n * M,
        escrowMicro: 4n * M,
      },
      {
        marketId: m.marketId,
        accountId: bob.account.id,
        outcome: 'yes',
        side: 'buy',
        limitTicks: 40,
        sizeMicro: 5n * M,
        remainingMicro: 5n * M,
        escrowMicro: 2n * M,
      },
      {
        marketId: m.marketId,
        accountId: bob.account.id,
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
    for (const who of [alice, bob]) expect(text).not.toContain(who.account.id);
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
    const own = toBookView((await api('GET', `/markets/${m.marketId}/book`, { token: alice.token })).body);
    const aliceAt40 = depthRows(own.depth).bids.find((r) => r.from === 40)!;
    expect([aliceAt40.yoursMicro, aliceAt40.othersMicro]).toEqual([10n * M, 5n * M]);
  });
});
