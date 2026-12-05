import { describe, expect, it } from 'vitest';
import { buildBook } from '@/lib/book';
import type { DepthInput } from '@/lib/book-depth';
import { levelsOf } from '@/lib/book-levels';
import { orderCostMicro } from '@/lib/book-order';
import { BOOK_UI } from '@/lib/book-ui';
import { makerTotal, planOrder, type RestingOrder } from '@/lib/matching';
import { encodeFade, stateOfBook } from '@/lib/book-fade-params';
import { buildLayer } from '@/lib/book-layers';
import { book as bookMaker } from '@/server/makers/book';

const UNIT = 1_000_000n;
const B = 144_269_504;
const board = [{ sharesMicro: '0' }, { sharesMicro: '0' }];

const level = (level: number, othersMicro: bigint) => ({ level, makerMicro: 0n, othersMicro, ownMicro: 0n });

/** What the server charges for a buy of `n` against these resting orders: the engine's plan, the maker priced once. */
function charged(n: bigint, resting: RestingOrder[]): bigint {
  const book = buildBook(B);
  const plan = planOrder(
    { accountId: 'me', outcome: 'yes', action: 'buy', sizeMicro: n, limitTicks: null },
    resting,
    levelsOf(book, 0n, 'up'),
  );
  expect(plan.remainingMicro).toBe(0n);
  const maker = makerTotal(plan);
  let cost = maker > 0n ? orderCostMicro(book, [0n, 0n], 0, maker) : 0n;
  for (const step of plan.steps) if (step.kind === 'order') cost -= step.legs.takerBalanceMicro;
  return cost;
}

describe('F-219-book-stake: the shares a stake pays for are worked out against the book the server walks', () => {
  it('resting asks below the maker’s price are bought first, and the stake is spent to within one micro-share', () => {
    // 200 shares offered at 40%, under the maker's 50%.
    const depth: DepthInput = { asks: [level(40, 200n * UNIT)], bids: [] };
    const resting: RestingOrder[] = [
      {
        id: 'a',
        accountId: 'others',
        seq: 1n,
        outcome: 'yes',
        action: 'sell',
        limitTicks: 40,
        remainingMicro: 200n * UNIT,
      },
    ];
    const stake = 100n * UNIT;
    const alone = BOOK_UI.sharesForStake(board, 0, stake, B);
    const withOrders = BOOK_UI.sharesForStake(board, 0, stake, B, depth);
    // The maker alone sells fewer than 200 shares for 100; the cheaper orders sell 200 and the maker the rest.
    expect(withOrders).toBeGreaterThan(alone);
    expect(charged(alone, resting)).toBeLessThan(stake - UNIT);
    const cost = charged(withOrders, resting);
    expect(cost).toBeLessThanOrEqual(stake);
    // One more micro-share would go past the stake, and one micro-share costs under a micro-unit.
    expect(charged(withOrders + 1n, resting)).toBeGreaterThan(stake);
    expect(stake - cost).toBeLessThanOrEqual(1n);
  });

  it('no resting orders gives the maker’s own number, and the viewer’s own orders count for nothing', () => {
    const own: DepthInput = { asks: [{ level: 40, makerMicro: 0n, othersMicro: 0n, ownMicro: 50n * UNIT }], bids: [] };
    const alone = BOOK_UI.sharesForStake(board, 0, 25n * UNIT, B);
    expect(BOOK_UI.sharesForStake(board, 0, 25n * UNIT, B, { asks: [], bids: [] })).toBe(alone);
    expect(BOOK_UI.sharesForStake(board, 0, 25n * UNIT, B, own)).toBe(alone);
  });

  it('a buy of NO meets the YES bids', () => {
    const depth: DepthInput = { asks: [], bids: [level(60, 100n * UNIT)] };
    const alone = BOOK_UI.sharesForStake(board, 1, 30n * UNIT, B);
    expect(BOOK_UI.sharesForStake(board, 1, 30n * UNIT, B, depth)).toBeGreaterThan(alone);
  });

  it('F-219-book-recipe: a market that is built from its own recipe is sized from it, not from the default book', () => {
    // A coarser step than the default 0.1%: a stake buys a different number of shares.
    const params = JSON.stringify({ v: 2, step: 0.01, top: 0.99 });
    const plain = BOOK_UI.sharesForStake(board, 0, 30n * UNIT, B);
    const own = BOOK_UI.sharesForStake(board, 0, 30n * UNIT, B, undefined, params);
    expect(own).toBeGreaterThan(0n);
    expect(own).not.toBe(plain);
    // The same text gives the same curve object, and a text it cannot read falls back to the default book.
    expect(BOOK_UI.curve(B, params)).toBe(BOOK_UI.curve(B, params));
    expect(BOOK_UI.sharesForStake(board, 0, 30n * UNIT, B, undefined, 'not json')).toBe(plain);
  });

  it('F-219-book-stake-layers: on a book with more than one layer the stake is worked out on all the layers, as the server prices it', () => {
    // Layer 0 as opened, a second layer anchored at 50% (a re-anchor), which adds depth there: the server meets both, merged by price.
    const zero = stateOfBook(buildBook(B)).layers[0];
    const params = encodeFade({
      layers: [zero, buildLayer(1, B / 4, 50)],
      rested: {},
      seq: 1,
      mode: null,
      rule: null,
    });
    const q = [3n * UNIT, 0n];
    const held = [{ sharesMicro: q[0].toString() }, { sharesMicro: '0' }];
    const state = bookMaker.stateOf(B, q, params);
    for (const index of [0, 1]) {
      const stake = 40n * UNIT;
      const n = BOOK_UI.sharesForStake(held, index, stake, B, undefined, params);
      // What the server charges for it is within the stake, and one micro-share more is not.
      expect(bookMaker.quote(state, index, n).costMicro).toBeLessThanOrEqual(stake);
      expect(bookMaker.quote(state, index, n + 1n).costMicro).toBeGreaterThan(stake);
      // More than layer 0 alone would sell for it: the second layer is counted.
      expect(n).toBeGreaterThan(
        BOOK_UI.sharesForStake(held, index, stake, B, undefined, encodeFade(stateOfBook(buildBook(B)))),
      );
    }
    // The curve has no position to price layer 0 from: nothing is staged on it.
    expect(BOOK_UI.curve(B, params).priceAfterShares(0.5, 1)).toBeNull();
  });
});
