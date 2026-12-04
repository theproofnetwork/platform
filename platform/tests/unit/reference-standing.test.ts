import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { bForCollateral, buildBook, boundaryPositions } from '@/lib/book';
import { referencePrice } from '@/lib/reference-price';
import { getMaker } from '@/server/makers';
import { book as bookMaker } from '@/server/makers/book';
import { lmsr } from '@/server/makers/lmsr';

/**
 * Issue #219, step 9 of `specs/market-maker.md`: what a maker stands ready to trade at (`MarketMaker.standing`), the
 * input of the reference price. The rule is `tests/unit/reference-price.test.ts`; here it meets the book's own levels.
 */

const K = 100_000_000n;
const b = bForCollateral(K);
const levels = buildBook(b);
const opened = bookMaker.open(K);
const stateAt = (d: bigint) => bookMaker.stateOf(opened.b, d >= 0n ? [d, 0n] : [0n, -d], opened.params);
const positions = boundaryPositions(levels);

describe('F-219-refprice-standing: the book maker’s bid and ask, and the reference price with nothing real', () => {
  it('the LMSR stands on a curve, with no bid or ask of its own', () => {
    expect(lmsr.standing).toBeUndefined();
    expect(getMaker('book').standing).toBeTypeOf('function');
  });

  it('at a level boundary it bids the level below and asks the one above, around the curve’s price', () => {
    for (const d of positions.slice(1, -1)) {
      const state = stateAt(d);
      const { bid, ask, depth } = bookMaker.standing!(state);
      const price = bookMaker.yesPrice(state);
      expect(bid, `d = ${d}`).not.toBeNull();
      expect(ask).not.toBeNull();
      expect(bid!).toBeLessThan(price);
      expect(ask!).toBeGreaterThan(price);
      expect(ask! - bid!).toBeLessThan(0.021);
      expect(depth).toBe(opened.b);
    }
  });

  it('at the ends of the book there is nothing to sell, or nothing to buy back', () => {
    const top = bookMaker.standing!(stateAt(positions[positions.length - 1]));
    expect(top.ask).toBeNull();
    expect(top.bid).not.toBeNull();
    const bottom = bookMaker.standing!(stateAt(positions[0]));
    expect(bottom.bid).toBeNull();
    expect(bottom.ask).not.toBeNull();
  });

  it('with no real depth the reference price is the curve’s price, whatever the position and the last trade', () => {
    const top = positions[positions.length - 1];
    const bottom = positions[0];
    fc.assert(
      fc.property(
        fc.bigInt({ min: bottom, max: top }),
        fc.option(fc.double({ min: 0.01, max: 0.99, noNaN: true }), { nil: null }),
        (d, last) => {
          const state = stateAt(d);
          const price = bookMaker.yesPrice(state);
          const r = referencePrice({ maker: { price, ...bookMaker.standing!(state) }, last });
          expect(r.price).toBe(price);
        },
      ),
    );
  });

  it('inside a level the quote is the level’s flat price, which the reference price still includes the curve’s price in', () => {
    // Half way into the first level above the opening: bid and ask are both that level's price, the curve is not.
    const half = levels.up[0].size / 2n;
    const state = stateAt(half);
    const { bid, ask } = bookMaker.standing!(state);
    expect(bid).toBe(ask);
    const price = bookMaker.yesPrice(state);
    const r = referencePrice({
      maker: { price, bid, ask, depth: opened.b },
      real: [{ price: 0.5, bid: 1e9, ask: 0 }],
    });
    expect(r.price).toBeGreaterThanOrEqual(Math.min(bid!, price));
    expect(r.price).toBeLessThanOrEqual(Math.max(ask!, price));
  });
});
