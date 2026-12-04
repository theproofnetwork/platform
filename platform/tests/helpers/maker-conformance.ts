import { expect } from 'vitest';
import { clampPrice, UNPRICED } from '@/lib/price-curve';
import type { MakerUi } from '@/lib/maker-ui';
import { EngineError } from '@/server/errors';
import type { MakerQuote, MakerState, MarketMaker } from '@/server/makers/types';

/**
 * What the engine, `money-check.ts` and the pages assume of every market maker, as checks to run on one (issue #408).
 * `tests/unit/maker-conformance.test.ts` runs them on each registered type, so a maker added later is held to them
 * without anyone remembering to. The contract is written in `server/makers/types.ts`; these are its tests.
 */

const UNIT = 1_000_000n;

/** The collaterals a market may open with, in micro-units: the least, an odd one, a round one and the most. */
export const COLLATERALS = [10n * UNIT, 48_123_457n, 100n * UNIT, 500n * UNIT];

/** Share vectors a market could be in, as bigints: untraded, lopsided either way, deep, and close to even. */
function states(): bigint[][] {
  return [
    [0n, 0n],
    [5n * UNIT, 0n],
    [0n, 5n * UNIT],
    [60n * UNIT, 25n * UNIT],
    [25n * UNIT, 60n * UNIT],
    [400n * UNIT + 17n, 395n * UNIT + 3n],
    [300n * UNIT, 100n * UNIT],
    [1n, 2n],
  ];
}

/**
 * What the maker quotes, or `null` when it refuses the order: clause 5 of the contract lets a maker say `invalid_size`
 * for an order it cannot take (the book ends at its last level and takes only so many levels for one order).
 * Anything else it throws is a failure.
 */
function offered(impl: MarketMaker, state: MakerState, index: number, size: bigint): MakerQuote | null {
  try {
    return impl.quote(state, index, size);
  } catch (err) {
    if (err instanceof EngineError && err.code === 'invalid_size') return null;
    throw err;
  }
}

/** `a` and `b` agree to within `tolerance`, with a message that says what was compared. */
function near(a: number, b: number, tolerance: number, what: string) {
  expect(Math.abs(a - b), `${what}: ${a} vs ${b}`).toBeLessThanOrEqual(tolerance);
}

/**
 * The server side of the contract: what the engine and the money check read from `impl` for any state and any order.
 * Throws (through `expect`) at the first thing a maker gets wrong.
 */
export function checkMakerContract(impl: MarketMaker): void {
  for (const collateral of COLLATERALS) {
    const { b } = impl.open(collateral);
    const label = `${impl.type}, collateral ${collateral}`;
    expect(Number.isFinite(b) && b > 0, `${label}: opens with a positive size`).toBe(true);

    // Opening: the creator pays exactly the collateral, and it covers the pool of the untraded market and the worst loss.
    const open = impl.stateOf(b, [0n, 0n]);
    for (const index of [0, 1]) {
      expect(offered(impl, open, index, 1_500n), `${label}: the untraded market takes a small order`).not.toBeNull();
    }
    expect(impl.poolMicro(open), `${label}: the opening pool is within the collateral`).toBeLessThanOrEqual(collateral);
    expect(impl.maxLossMicro(b), `${label}: the most it can lose is within the collateral`).toBeLessThanOrEqual(
      collateral,
    );

    for (const shares of states()) {
      const state = impl.stateOf(b, shares);
      const where = `${label}, shares ${shares}`;

      // Prices: probabilities that add up to one, and the YES price is the first.
      const prices = impl.prices(state);
      expect(prices, where).toHaveLength(2);
      for (const p of prices) expect(p > 0 && p < 1, `${where}: price ${p}`).toBe(true);
      near(prices[0] + prices[1], 1, 1e-12, `${where}: prices add up`);
      expect(impl.yesPrice(state), `${where}: YES is the first price`).toBe(prices[0]);

      // The pool covers what a resolution could pay (the winning outcome's shares), and the value is what it is set
      // against: the pool is the value rounded up, so never below it.
      const claim = shares[0] > shares[1] ? shares[0] : shares[1];
      expect(impl.poolMicro(state) >= claim, `${where}: the pool covers the claim`).toBe(true);
      expect(
        Number(impl.poolMicro(state)) - impl.valueMicro(state),
        `${where}: pool is value rounded up`,
      ).toBeGreaterThanOrEqual(-1e-3);
      expect(Number(impl.poolMicro(state)) - impl.valueMicro(state), where).toBeLessThanOrEqual(1 + 1e-3);

      // A YES and NO pair is worth one unit: what a redeem takes out of the pool (the engine's, for every maker).
      if (shares[0] >= UNIT && shares[1] >= UNIT) {
        const less = impl.stateOf(b, [shares[0] - UNIT, shares[1] - UNIT]);
        near(
          impl.valueMicro(less),
          impl.valueMicro(state) - Number(UNIT),
          1e-3 + 1e-9 * impl.valueMicro(state),
          `${where}: closing a pair takes exactly its unit out of the value`,
        );
      }

      for (const index of [0, 1]) {
        // Nothing traded costs nothing and moves nothing.
        const none = impl.quote(state, index, 0n);
        expect(none.costMicro, `${where}: a zero order costs nothing`).toBe(0n);
        near(none.priceBefore, none.priceAfter, 1e-12, `${where}: a zero order moves nothing`);

        for (const size of [1_500n, 3n * UNIT, 40n * UNIT]) {
          // A buy costs more than nothing and raises the price of what was bought; the quote's prices are the state's.
          const buy = offered(impl, state, index, size);
          // A maker may refuse an order it cannot take (clause 5): there is nothing more to check of this one.
          if (!buy) continue;
          expect(buy.costMicro > 0n, `${where}: buying ${size} of ${index} costs something`).toBe(true);
          expect(buy.priceAfter, `${where}: a buy raises its price`).toBeGreaterThanOrEqual(buy.priceBefore);
          const after = impl.apply(state, index, size);
          near(buy.priceBefore, impl.prices(state)[index], 1e-12, `${where}: priceBefore is the state's`);
          near(buy.priceAfter, impl.prices(after)[index], 1e-12, `${where}: priceAfter is the state after`);

          // A round trip never profits: what a sale pays back of a buy is at most what the buy cost (rounding is the
          // market's, once per order).
          const back = impl.quote(after, index, -size);
          expect(buy.costMicro + back.costMicro >= 0n, `${where}: buy ${size}, sell back: no free lunch`).toBe(true);
          expect(
            buy.costMicro + back.costMicro <= 2n,
            `${where}: buy ${size}, sell back: loses at most the roundings`,
          ).toBe(true);

          // The value is a function of the state, not of the path: two orders cost what one of the sum does, to the
          // rounding of each. This is what lets the pool be the value (`money-check.ts`).
          const second = offered(impl, after, index, size);
          const both = offered(impl, state, index, 2n * size);
          if (second && both) {
            const gap = buy.costMicro + second.costMicro - both.costMicro;
            expect(gap >= -1n && gap <= 2n, `${where}: ${size} twice is ${size * 2n} once, to the roundings`).toBe(
              true,
            );
          }

          // The pool grows by the cost, to the rounding: `pool = value`, whatever order it was reached by.
          const poolGrew = Number(impl.poolMicro(after) - impl.poolMicro(state));
          near(poolGrew, Number(buy.costMicro), 2, `${where}: the pool grows by the cost`);
        }
      }
    }
  }
}

/**
 * The pages' side of the contract: the descriptor's closed forms say what the server's maker does, for the same
 * market. A page that sizes a bet from its curve gets, from the server, the price and the cost it was shown.
 */
export function checkDescriptorMatchesMaker(impl: MarketMaker, ui: MakerUi): void {
  expect(impl.ui, `${impl.type}: the maker carries the descriptor the pages read`).toBe(ui);
  const { b } = impl.open(100n * UNIT);
  const curve = ui.curve(b);

  // The trade box's extra lines are a label, an amount and one line of hover each; a maker with none shows none. The
  // "?" next to the fee is one line, or absent.
  for (const line of ui.tradeLines({ collateralMicro: (100n * UNIT).toString(), b })) {
    expect(line.label, `${impl.type}: a trade line has a label`).not.toBe('');
    expect(() => BigInt(line.valueMicro), `${impl.type}: a trade line's amount is in micro-units`).not.toThrow();
    expect(line.tip, `${impl.type}: a trade line says what it is, in one line`).toMatch(/^[^\n]+$/);
  }
  if (ui.feeTip !== null) expect(ui.feeTip, `${impl.type}: the fee tip is one line`).toMatch(/^[^\n]+$/);
  for (const shares of states().filter((s) => s[0] > 0n || s[1] > 0n)) {
    const state = impl.stateOf(b, shares);
    const p = impl.yesPrice(state);
    const where = `${impl.type}, shares ${shares}`;
    // A maker whose page has no closed forms (`UNPRICED`, the book's) says nothing of its curve: no trade is staged.
    const priced = curve !== UNPRICED;

    if (priced) {
      // The price after some shares is what the server's state after them says.
      for (const yes of [3_000_000, -2_000_000, 40_000_000]) {
        const mine = curve.priceAfterShares(p, yes);
        const theirs = impl.yesPrice(impl.apply(state, 0, BigInt(yes)));
        expect(mine, `${where}: price after ${yes} YES`).not.toBeNull();
        near(mine!, theirs, 1e-9, `${where}: price after ${yes} YES shares`);
      }

      // A bet to a target price costs what the server would charge for those shares, and lands on that price.
      for (const target of [0.1, 0.35, 0.65, 0.9]) {
        const bet = curve.betToPrice(p, target);
        if (!bet) continue;
        const index = bet.side === 'yes' ? 0 : 1;
        const whole = BigInt(Math.floor(bet.shares));
        const quote = impl.quote(state, index, whole);
        near(Number(quote.costMicro), bet.cost, 3, `${where}: cost of the bet from ${p} to ${target}`);
        const reached = impl.yesPrice(impl.apply(state, index, whole));
        near(reached, clampPrice(target), 1e-6, `${where}: the bet reaches ${target}`);
        // The shares the curve says move one price to the other are the ones the bet buys.
        const between = curve.sharesBetween(p, clampPrice(target), bet.side);
        expect(between, where).not.toBeNull();
        near(between!, bet.shares, 1e-6 * Math.max(1, bet.shares), `${where}: shares between ${p} and ${target}`);
      }

      // Spending an amount buys the shares the curve says: the price it leaves is the server's after that many.
      for (const spend of [1_000_000, 25_000_000, 300_000_000, -2_000_000, -20_000_000]) {
        const q = curve.priceAfterSpend(p, 'yes', spend);
        expect(q, `${where}: spending ${spend}`).not.toBeNull();
        const shares = curve.sharesBetween(p, q!, 'yes')!;
        const whole = BigInt(Math.floor(shares));
        const quote = impl.quote(state, 0, whole);
        near(Number(quote.costMicro), spend, 3, `${where}: ${whole} shares cost the spend`);
        near(impl.yesPrice(impl.apply(state, 0, whole)), q!, 1e-6, `${where}: the price after spending ${spend}`);
      }
    }

    // The trade box's estimate of the shares a stake buys is never more than what the stake pays for at the server.
    const board = shares.map((s) => ({ sharesMicro: s.toString() }));
    for (const stake of [1_000_000n, 10n * UNIT]) {
      const n = ui.sharesForStake(board, 0, stake, b);
      expect(n > 0n, `${where}: a stake of ${stake} buys something`).toBe(true);
      expect(impl.quote(state, 0, n).costMicro <= stake + 2n, `${where}: ${n} shares cost at most ${stake}`).toBe(true);
    }
  }
}
