import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { cashAt } from '@/lib/orders-client';
import {
  dragTo,
  keyFor,
  orderForBelief,
  planOrders,
  requestOf,
  sizeTo,
  touchOf,
  type BeliefOrder,
} from '@/lib/timeline-limit';

/**
 * Issue #219: "Estimate the timeline" from the Limit tab turns each belief on a book market into a limit order at the
 * believed price (`lib/timeline-limit.ts`): above the best ask a buy of YES, below the best bid a buy of NO, inside the
 * spread nothing; sized by the amount, never holding more; each with an idempotency key kept for a retry; LMSR
 * markets left out.
 */

const M = 1_000_000;
const level = (lvl: number, maker = 0, others = 0, own = 0) => ({
  level: lvl,
  makerMicro: String(maker),
  othersMicro: String(others),
  ownMicro: String(own),
});

describe('F-219-timeline-limit-map: a belief becomes a limit order at its price', () => {
  // A book opened at 50%: the maker asks from 51 and bids from 49 (its 50.5% and 49.5% levels, rounded outward).
  const touch = touchOf({ asks: [level(51, 5 * M), level(52, 5 * M)], bids: [level(49, 5 * M), level(48, 5 * M)] });

  it('the touch is the best non-empty level on each side', () => {
    expect(touch).toEqual({ bid: 49, ask: 51 });
    expect(touchOf({ asks: [level(40), level(45, 0, 3)], bids: [level(44, 0, 0, 0), level(30, 0, 0, 1)] })).toEqual({
      ask: 45,
      bid: 30,
    });
    expect(touchOf({ asks: [], bids: [] })).toEqual({ ask: null, bid: null });
  });

  it('above the best ask: a buy of YES at the belief, which crosses', () => {
    const plan = orderForBelief(0.62, touch, 31 * M);
    expect('order' in plan && plan.order).toMatchObject({ outcome: 'yes', side: 'buy', limitLevel: 62, yesLevel: 62 });
    const order = (plan as { order: BeliefOrder }).order;
    expect(order.sharesMicro).toBe(50_000_000n);
    expect(order.holdMicro).toBe(31_000_000n);
    expect(order.limitLevel).toBeGreaterThanOrEqual(touch.ask!);
  });

  it('below the best bid: a buy of NO at the other side of the belief', () => {
    const plan = orderForBelief(0.3, touch, 14 * M);
    expect('order' in plan && plan.order).toMatchObject({ outcome: 'no', limitLevel: 70, yesLevel: 30 });
    expect((plan as { order: BeliefOrder }).order.sharesMicro).toBe(20_000_000n);
  });

  it('inside the spread, or at a side, no order', () => {
    for (const q of [0.49, 0.495, 0.5, 0.505, 0.51])
      expect(orderForBelief(q, touch, 10 * M)).toEqual({
        none: 'Within the spread: no order.',
      });
    // An empty side is never crossed.
    expect('none' in orderForBelief(0.9, { bid: 40, ask: null }, 10 * M)).toBe(true);
    expect('order' in orderForBelief(0.2, { bid: 40, ask: null }, 10 * M)).toBe(true);
  });

  it('for any belief and amount: on the tick, the right side, never holding more than the amount', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 2, max: 97 }),
        fc.integer({ min: 0, max: 5 }),
        fc.double({ min: 0.005, max: 0.995, noNaN: true }),
        fc.integer({ min: 1, max: 10_000 * M }),
        (bid, gap, q, amount) => {
          const t = { bid, ask: Math.min(99, bid + 1 + gap) };
          const plan = orderForBelief(q, t, amount);
          if ('none' in plan) {
            if (q * 100 > t.ask || q * 100 < t.bid) expect(plan.none).toBe('Too small to trade.');
            return;
          }
          const o = plan.order;
          expect(Number.isInteger(o.limitLevel) && o.limitLevel >= 1 && o.limitLevel <= 99).toBe(true);
          if (o.outcome === 'yes') expect(q * 100 > t.ask && o.limitLevel >= t.ask).toBe(true);
          else expect(q * 100 < t.bid && 100 - o.limitLevel <= t.bid).toBe(true);
          expect(o.holdMicro).toBe(cashAt(o.limitLevel, o.sharesMicro));
          expect(o.holdMicro <= BigInt(amount)).toBe(true);
          // And the largest such size: one micro-share more would not fit.
          expect(cashAt(o.limitLevel, o.sharesMicro + 1n) > BigInt(amount)).toBe(true);
        },
      ),
      { numRuns: 500 },
    );
  });

  it('the request is good till cancelled and not post-only, so what crosses fills now', () => {
    const plan = orderForBelief(0.62, touch, 31 * M) as { order: BeliefOrder };
    expect(requestOf(plan.order)).toEqual({
      outcome: 'yes',
      side: 'buy',
      sharesMicro: '50000000',
      limitLevel: 62,
      timeInForce: 'GTC',
      postOnly: false,
    });
  });
});

describe('F-219-timeline-limit-key: one key per order, kept for a retry', () => {
  it('the same order keeps its key, a changed one gets a new key, each market its own', () => {
    let n = 0;
    const fresh = () => `k${++n}`;
    const keys = new Map<string, { signature: string; key: string }>();
    const a = (orderForBelief(0.7, { bid: 49, ask: 51 }, 10 * M) as { order: BeliefOrder }).order;
    const b = (orderForBelief(0.7, { bid: 49, ask: 51 }, 12 * M) as { order: BeliefOrder }).order;
    expect(keyFor(keys, 'm1', a, fresh)).toBe('k1');
    // No answer came: Place again sends the same key, so the server returns the first order, not a second.
    expect(keyFor(keys, 'm1', a, fresh)).toBe('k1');
    expect(keyFor(keys, 'm2', a, fresh)).toBe('k2');
    // The amount changed: another order, another key.
    expect(keyFor(keys, 'm1', b, fresh)).toBe('k3');
    // Placed: the widget forgets the key, and the next order on that market is a new one.
    keys.delete('m1');
    expect(keyFor(keys, 'm1', b, fresh)).toBe('k4');
  });
});

describe('F-219-timeline-limit-mixed: a problem with book and LMSR markets', () => {
  it('orders on the book markets only, the LMSR ones counted as left out, the hold totalled', () => {
    const markets = [
      { id: 'lmsr-a', hasBook: false },
      { id: 'book-b' },
      { id: 'book-c', hasBook: true },
      { id: 'book-d', hasBook: true },
      { id: 'book-e', hasBook: true },
      { id: 'lmsr-f' },
    ].map((m, i) => (i === 1 ? { ...m, hasBook: true } : m));
    const beliefs = new Map([
      ['lmsr-a', { q: 0.9, amountMicro: 10 * M }],
      ['book-b', { q: 0.8, amountMicro: 40 * M }],
      ['book-c', { q: 0.5, amountMicro: 10 * M }],
      ['book-d', { q: 0.2, amountMicro: 16 * M }],
      ['book-e', { q: 0.9, amountMicro: 9 * M }],
    ]);
    const touches = new Map([
      ['book-b', { bid: 49, ask: 51 }],
      ['book-c', { bid: 49, ask: 51 }],
      ['book-d', { bid: 49, ask: 51 }],
    ]);
    const plan = planOrders(markets, beliefs, touches);
    expect(plan.left).toBe(2);
    expect(plan.rows.map((r) => r.marketId)).toEqual(['book-b', 'book-c', 'book-d', 'book-e']);
    const [b, c, d, e] = plan.rows.map((r) => r.plan);
    expect('order' in b && b.order).toMatchObject({ outcome: 'yes', limitLevel: 80, sharesMicro: 50_000_000n });
    expect(c).toEqual({ none: 'Within the spread: no order.' });
    expect('order' in d && d.order).toMatchObject({ outcome: 'no', limitLevel: 80, sharesMicro: 20_000_000n });
    // A book not read yet gives no order until it is.
    expect(e).toEqual({ none: 'Reading the book…' });
    expect(plan.totalHoldMicro).toBe(40_000_000n + 16_000_000n);
  });
});

describe('F-219-timeline-limit-size: on the Limit tab the size never moves the limit price', () => {
  const touch = { bid: 49, ask: 51 };

  it('a drag sets the price on the tick and keeps the size; a new market starts at the last amount', () => {
    const first = dragTo(undefined, 0.6234, 10 * M);
    expect(first).toEqual({ q: 0.62, amountMicro: 10 * M });
    const sized = sizeTo(first, 37 * M);
    expect(sized).toEqual({ q: 0.62, amountMicro: 37 * M });
    // Dragged again: the new price, the size typed before.
    expect(dragTo(sized, 0.3, 10 * M)).toEqual({ q: 0.3, amountMicro: 37 * M });
  });

  it('for any size: the dot, the limit and the side stay put; only shares and hold follow the size', () => {
    fc.assert(
      fc.property(
        fc.double({ min: 0.01, max: 0.99, noNaN: true }),
        fc.integer({ min: 1, max: 10_000 * M }),
        fc.integer({ min: 1, max: 10_000 * M }),
        (q, a, b) => {
          const belief = dragTo(undefined, q, a);
          const resized = sizeTo(belief, b);
          expect(resized.q).toBe(belief.q);
          const one = orderForBelief(belief.q, touch, a);
          const two = orderForBelief(resized.q, touch, b);
          if ('order' in one && 'order' in two) {
            expect([two.order.outcome, two.order.limitLevel, two.order.yesLevel]).toEqual([
              one.order.outcome,
              one.order.limitLevel,
              one.order.yesLevel,
            ]);
            expect(two.order.sharesMicro >= one.order.sharesMicro).toBe(b >= a);
            expect(two.order.holdMicro <= BigInt(b)).toBe(true);
          } else if ('none' in one && 'none' in two) {
            expect(one.none === 'Within the spread: no order.').toBe(two.none === 'Within the spread: no order.');
          } else {
            // Only a size too small for one micro-share changes whether there is an order, never at which price.
            expect(['none' in one ? one.none : '', 'none' in two ? two.none : '']).toContain('Too small to trade.');
          }
        },
      ),
      { numRuns: 500 },
    );
  });
});
