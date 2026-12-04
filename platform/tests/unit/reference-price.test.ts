import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  depthWeight,
  NEAR_BAND,
  REFERENCE_CUTOFF,
  realDepthNear,
  realLevelsOfBook,
  referencePrice,
  shownYes,
  type MakerQuote,
  type RealLevel,
} from '@/lib/reference-price';

/**
 * Issue #219, step 9 of `specs/market-maker.md`: the reference price. The rule is in `lib/reference-price.ts`; these
 * are what it promises: the maker's price exactly while no real order rests near it, never outside the maker's quote,
 * a move toward the anchor that grows with the real depth and never turns back, deterministic.
 */

const B = 144_270_000; // b for a collateral of 100, in micro-shares

/** A maker standing at a level boundary: it bids the level below its price and asks the level above, a point either side. */
const quote = (price: number, spread = 0.01): MakerQuote => ({
  price,
  bid: price - spread / 2,
  ask: price + spread / 2,
  depth: B,
});

const priceArb = fc.double({ min: 0.05, max: 0.95, noNaN: true });
const sizeArb = fc.double({ min: 0, max: 5e8, noNaN: true });
const levelArb = fc.record({
  price: fc.integer({ min: 1, max: 99 }).map((t) => t / 100),
  bid: sizeArb,
  ask: sizeArb,
});
const levelsArb = fc.array(levelArb, { maxLength: 12 });
const makerArb = fc
  .record({
    price: priceArb,
    below: fc.double({ min: 0, max: 0.03, noNaN: true }),
    above: fc.double({ min: 0, max: 0.03, noNaN: true }),
    bidNull: fc.boolean(),
    askNull: fc.boolean(),
    depth: fc.double({ min: 1e6, max: 1e9, noNaN: true }),
  })
  .map(({ price, below, above, bidNull, askNull, depth }): MakerQuote => ({
    price,
    bid: bidNull ? null : price - below,
    ask: askNull ? null : price + above,
    depth,
  }));
const lastArb = fc.option(priceArb, { nil: null });

describe('F-219-refprice-rule: the reference price from the maker, the last trade and the real depth', () => {
  it('with no real depth it is the maker’s price, exactly', () => {
    fc.assert(
      fc.property(makerArb, lastArb, (maker, last) => {
        const r = referencePrice({ maker, last });
        expect(r.price).toBe(maker.price);
        expect(r.realDepth).toBe(0);
        expect(r.basis).toBe('maker');
        expect(referencePrice({ maker, last, real: [] }).price).toBe(maker.price);
      }),
    );
  });

  it('real orders with no size, or far from the price, change nothing', () => {
    fc.assert(
      fc.property(makerArb, lastArb, levelsArb, (maker, last, levels) => {
        const empty = levels.map((l) => ({ ...l, bid: 0, ask: 0 }));
        expect(referencePrice({ maker, last, real: empty }).price).toBe(maker.price);
        const far = levels
          .filter((l) => Math.abs(l.price - maker.price) > NEAR_BAND + 1e-6)
          .filter((l) => l.bid + l.ask > 0);
        // Depth out of the band is not depth near the price: no weight, so the price is the maker's.
        expect(referencePrice({ maker, last, real: far }).price).toBe(maker.price);
      }),
    );
  });

  it('it never leaves the maker’s quote, and lies between the maker’s price and the anchor', () => {
    fc.assert(
      fc.property(makerArb, lastArb, levelsArb, (maker, last, real) => {
        const r = referencePrice({ maker, last, real });
        const low = Math.min(maker.bid ?? 0, maker.price);
        const high = Math.max(maker.ask ?? 1, maker.price);
        expect(r.price).toBeGreaterThanOrEqual(low);
        expect(r.price).toBeLessThanOrEqual(high);
        if (r.bid !== null && r.ask !== null) expect(r.bid).toBeLessThanOrEqual(r.ask);
        for (const side of [r.bid, r.ask]) if (side !== null) expect(side).toBeGreaterThanOrEqual(low);
        for (const side of [r.bid, r.ask]) if (side !== null) expect(side).toBeLessThanOrEqual(high);
      }),
    );
  });

  it('it is deterministic and does not depend on the order of the levels', () => {
    fc.assert(
      fc.property(makerArb, lastArb, levelsArb, fc.integer(), (maker, last, real, seed) => {
        const first = referencePrice({ maker, last, real });
        expect(referencePrice({ maker, last, real })).toEqual(first);
        // Any other order of the same levels, by a rotation and a reversal.
        const k = real.length === 0 ? 0 : Math.abs(seed) % real.length;
        const shuffled = [...real.slice(k), ...real.slice(0, k)].reverse();
        expect(referencePrice({ maker, last, real: shuffled })).toEqual(first);
      }),
    );
  });

  it('more real size at the same prices moves it further toward the anchor, never back', () => {
    fc.assert(
      fc.property(
        makerArb,
        lastArb,
        levelsArb,
        fc.double({ min: 1, max: 20, noNaN: true }),
        fc.double({ min: 1, max: 20, noNaN: true }),
        (maker, last, real, a, extra) => {
          const small = referencePrice({
            maker,
            last,
            real: real.map((l) => ({ ...l, bid: l.bid * a, ask: l.ask * a })),
          });
          const k = a * extra;
          const big = referencePrice({
            maker,
            last,
            real: real.map((l) => ({ ...l, bid: l.bid * k, ask: l.ask * k })),
          });
          // The same levels are positive in both, so the best bid and ask and the anchor are the same: only the weight grows.
          expect(big.bid).toBe(small.bid);
          expect(big.ask).toBe(small.ask);
          expect(big.realDepth).toBeGreaterThanOrEqual(small.realDepth);
          const move = (r: { price: number }) => r.price - maker.price;
          expect(Math.abs(move(big))).toBeGreaterThanOrEqual(Math.abs(move(small)) - 1e-12);
          if (Math.abs(move(small)) > 1e-12) expect(Math.sign(move(big))).toBe(Math.sign(move(small)));
        },
      ),
    );
  });

  it('it grows continuously from the maker’s price: a sliver of real size moves it by a sliver', () => {
    // A real bid at 50% inside the maker's quote of 49.5% to 50.5% lifts the mid from 50% to 50.25%.
    const maker = quote(0.5);
    const tiny = referencePrice({ maker, real: [{ price: 0.5, bid: 1, ask: 0 }] });
    expect(tiny.price).toBeGreaterThan(0.5);
    expect(tiny.price - 0.5).toBeLessThan(1e-6);
    const some = referencePrice({ maker, real: [{ price: 0.5, bid: 3e7, ask: 0 }] });
    expect(some.price).toBeGreaterThan(0.5005);
    expect(some.price).toBeLessThan(0.5025);
  });

  it('as much real depth as the maker has weighs one half; far more, and the anchor is the price', () => {
    // A real bid at 51% inside the maker's quote of 50.5% to 51.5% pulls the mid up from the maker's 50.9%.
    const maker: MakerQuote = { price: 0.509, bid: 0.505, ask: 0.515, depth: B };
    const real: RealLevel[] = [{ price: 0.51, bid: 1, ask: 0 }];
    const size = (share: number) => {
      // The size whose depth near 0.509 is `share` times the maker's.
      const per = realDepthNear([{ price: 0.51, bid: 1, ask: 0 }], 0.509);
      return (share * B) / per;
    };
    const anchor = (0.51 + 0.515) / 2;
    const half = referencePrice({ maker, real: [{ ...real[0], bid: size(1) }] });
    expect(half.basis).toBe('mid');
    expect(half.bid).toBe(0.51);
    expect(half.ask).toBe(0.515);
    expect(half.price).toBeCloseTo(0.509 + 0.5 * (anchor - 0.509), 9);
    const deep = referencePrice({ maker, real: [{ ...real[0], bid: size(1e6) }] });
    expect(deep.price).toBeCloseTo(anchor, 6);
  });

  it('a wide spread reads the last trade; none, the maker’s price; the last trade is held inside the maker’s quote', () => {
    // The maker has faded out of its levels: it buys nothing below and sells nothing above, so the real orders alone
    // make a spread wider than the cutoff.
    const gone: MakerQuote = { price: 0.5, bid: null, ask: null, depth: 1 };
    const real: RealLevel[] = [
      { price: 0.49, bid: 5e7, ask: 0 },
      { price: 0.5 + REFERENCE_CUTOFF + 0.02, bid: 0, ask: 5e7 },
    ];
    const noLast = referencePrice({ maker: gone, real });
    expect(noLast.basis).toBe('maker');
    expect(noLast.price).toBe(0.5);
    const withLast = referencePrice({ maker: gone, real, last: 0.53 });
    expect(withLast.basis).toBe('last');
    expect(withLast.price).toBeGreaterThan(0.5);
    expect(withLast.price).toBeLessThanOrEqual(0.53);
    // A last trade outside the maker's quote is held at its edge.
    const wide: MakerQuote = { price: 0.5, bid: 0.3, ask: 0.7, depth: 1 };
    const held = referencePrice({ maker: wide, real: [{ price: 0.51, bid: 0, ask: 1e9 }], last: 0.9 });
    expect(held.basis).toBe('last');
    expect(held.price).toBeGreaterThan(0.5);
    expect(held.price).toBeLessThanOrEqual(0.7);
  });

  it('with a wide spread it rises with the last trade', () => {
    fc.assert(
      fc.property(levelsArb, priceArb, priceArb, (levels, x, y) => {
        // No maker bid or ask, so the spread of what is real is wide whenever it is not tight.
        const maker: MakerQuote = { price: 0.5, bid: null, ask: null, depth: 1e8 };
        const real = [...levels, { price: 0.45, bid: 1e8, ask: 0 }, { price: 0.55, bid: 0, ask: 1e8 }];
        const [low, high] = x < y ? [x, y] : [y, x];
        const a = referencePrice({ maker, last: low, real });
        const b = referencePrice({ maker, last: high, real });
        expect(b.price).toBeGreaterThanOrEqual(a.price - 1e-12);
      }),
    );
  });

  it('it survives a crossed or odd input: no throw, a price in [0, 1]', () => {
    const odd = referencePrice({
      maker: { price: 0.5, bid: 0.6, ask: 0.4, depth: 0 },
      last: Number.NaN,
      real: [
        { price: 0.5, bid: 1e9, ask: 1e9 },
        { price: 2, bid: 1, ask: 1 },
        { price: 0.5, bid: Number.NaN, ask: -3 },
      ],
    });
    expect(odd.price).toBeGreaterThanOrEqual(0);
    expect(odd.price).toBeLessThanOrEqual(1);
  });
});

describe('F-219-refprice-depth: the real depth as a b, and the weight of a market in a forecast', () => {
  it('the depth near a price is the b that moves the price as far per share', () => {
    // 100 shares spread over the band's 4 points at 50% move it one point for 25 shares: b = 25 / (0.01 / 0.25).
    const real: RealLevel[] = [{ price: 0.5, bid: 50, ask: 50 }];
    expect(realDepthNear(real, 0.5)).toBeCloseTo((100 * 0.25) / (2 * NEAR_BAND), 9);
    // A maker of size b takes b·(logit 52% − logit 48%) shares to cross the band; as many real shares are the same b.
    const b = 1000;
    const shares = b * 2 * Math.log(0.52 / 0.48);
    expect(realDepthNear([{ price: 0.5, bid: shares, ask: 0 }], 0.5)).toBeCloseTo(b, -1);
  });

  it('adding real depth never lowers the weight, and an empty market weighs less than any with depth', () => {
    fc.assert(
      fc.property(
        fc.double({ min: 0, max: 1e9, noNaN: true }),
        fc.double({ min: 0, max: 1e9, noNaN: true }),
        fc.double({ min: 0, max: 1e9, noNaN: true }),
        (maker, real, more) => {
          expect(depthWeight(maker, real + more)).toBeGreaterThanOrEqual(depthWeight(maker, real));
        },
      ),
    );
    expect(depthWeight(0, 0)).toBeGreaterThan(0);
    expect(depthWeight(0, 0)).toBeLessThan(depthWeight(1e8, 0));
    // The depths add (spec 7.1), and nothing is read as a weight but a finite, non-negative number.
    expect(depthWeight(3e8, 1e8)).toBe(4e8);
    expect(depthWeight(Number.NaN, -5)).toBe(1);
  });

  it('the limit orders’ book view gives the real levels: the resting shares of others and of the viewer, never the maker’s', () => {
    const levels = realLevelsOfBook({
      asks: [
        { level: 52, othersMicro: 7n, ownMicro: 3n },
        { level: 53, othersMicro: 0n, ownMicro: 0n },
      ],
      bids: [
        { level: 51, othersMicro: 4n, ownMicro: 0n },
        { level: 52, othersMicro: 0n, ownMicro: 2n },
      ],
    });
    expect(levels).toEqual([
      { price: 0.52, bid: 2, ask: 10 },
      { price: 0.51, bid: 4, ask: 0 },
    ]);
    expect(realLevelsOfBook({ asks: [], bids: [] })).toEqual([]);
  });

  it('shownYes is the reference price when a market has one, else the maker’s', () => {
    expect(shownYes(0.4, null)).toBe(0.4);
    expect(shownYes(0.4, undefined)).toBe(0.4);
    expect(shownYes(0.4, { price: 0.43 })).toBe(0.43);
  });
});
