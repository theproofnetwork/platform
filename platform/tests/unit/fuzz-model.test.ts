import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { creatorPayout, tradeFeeMicro } from '@/lib/fee';
import { getMaker } from '@/server/makers';
import {
  decideTrade,
  modelFee,
  Model,
  NO_LIMIT,
  pairsAfter,
  potSplit,
  priceNow,
  sharesFor,
  stateOf,
  type MMarket,
} from '../integration/fuzz/model';

/**
 * The model of the money fuzz (`tests/integration/fuzz/model.ts`, #219) writes the rules of `MONEY.md` again, in its own
 * arithmetic, and holds the engine to them. A model that is wrong in the same way as the engine would hide a bug, and one
 * that is wrong the other way would cry wolf, so the rules are held here against `lib/fee.ts`, which the engine uses.
 */

function market(maker = 'lmsr', collateral = 100_000_000n): MMarket {
  const { b } = getMaker(maker).open(collateral);
  return {
    name: 'm0',
    id: 'm0',
    yesId: 'y',
    noId: 'n',
    makerAccountId: 'mk',
    maker,
    b,
    params: null,
    creator: 't0',
    collateral,
    shareBps: 0,
    status: 'open',
    paused: false,
    yes: 0n,
    no: 0n,
    pot: 0n,
    held: new Map(),
    orders: [],
    opaque: false,
  };
}

function world(m: MMarket, balance: bigint): Model {
  const model = new Model();
  model.markets.push(m);
  model.balance.set('t0', balance);
  model.balance.set('t1', balance);
  return model;
}

describe('F-219-fuzz-model: the fuzz model agrees with the rules the engine uses', () => {
  it('the fee is the engine’s (lib/fee.ts), for any trade and any setting', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 1n, max: 10n ** 12n }),
        fc.bigInt({ min: 1n, max: 10n ** 12n }),
        fc.boolean(),
        fc.integer({ min: 0, max: 500 }),
        (shares, cost, sell, bps) => {
          // A buy costs at most what it pays, so the cash is up to the shares; a sell takes the same cash out.
          const cash = cost % (shares + 1n);
          const signed = sell ? -shares : shares;
          expect(modelFee(signed, sell ? -cash : cash, bps)).toBe(tradeFeeMicro(signed, sell ? -cash : cash, bps));
        },
      ),
      { numRuns: 500 },
    );
  });

  it('what a resolved market pays its creator and the treasury is the engine’s (creatorPayout)', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: 10n ** 11n }),
        fc.bigInt({ min: 0n, max: 10n ** 11n }),
        fc.bigInt({ min: 0n, max: 10n ** 10n }),
        fc.integer({ min: 0, max: 5000 }),
        (collateral, remainder, pot, share) => {
          const engine = creatorPayout(collateral, remainder, pot, share);
          const split = potSplit(collateral, remainder, pot, share);
          expect(split.creator).toBe(engine.creatorMicro);
          expect(split.treasury).toBe(engine.treasuryMicro);
          expect(split.creator + split.treasury).toBe(remainder + pot);
        },
      ),
      { numRuns: 500 },
    );
  });

  it('a buy of the side not held redeems as many pairs as it buys, up to the other side (MONEY rule 8)', () => {
    expect(pairsAfter({ yes: 5n, no: 0n }, 'no', 3n)).toBe(3n);
    expect(pairsAfter({ yes: 5n, no: 0n }, 'no', 9n)).toBe(5n);
    expect(pairsAfter({ yes: 5n, no: 0n }, 'yes', 4n)).toBe(0n);
    expect(pairsAfter({ yes: 5n, no: 0n }, 'yes', -2n)).toBe(0n);
  });

  it('a size "up to a price" is the smallest that gets there, and "all one can pay" the largest that is accepted', () => {
    for (const maker of ['lmsr']) {
      const m = market(maker);
      const model = world(m, 150_000_000n);
      for (const target of [51, 75, 98, 99]) {
        const shares = sharesFor(model, m, 't1', 'yes', { k: 'price', target, delta: 0 });
        const after = (n: bigint) => getMaker(maker).prices(getMaker(maker).apply(stateOf(m), 0, n))[0];
        expect(after(shares), `${target}%`).toBeGreaterThanOrEqual(target / 100);
        expect(after(shares - 1n), `${target}% less one`).toBeLessThan(target / 100);
      }
      const afford = sharesFor(model, m, 't1', 'yes', { k: 'afford', pct: 100, delta: 0 });
      const plan = { trader: 't1', market: 0, side: 'yes' as const, maxCost: NO_LIMIT };
      expect('cost' in decideTrade(model, { ...plan, shares: afford })).toBe(true);
      expect(decideTrade(model, { ...plan, shares: afford + 1n })).toEqual({ refused: 'insufficient_balance' });
    }
  });

  it('the checks of an order come in the engine’s order: the market, a ban, the size, the limit, the position, the balance', () => {
    const m = market();
    const model = world(m, 1_000_000n);
    const plan = { trader: 't0', market: 0, side: 'yes' as const, shares: 1_000_000_000n, maxCost: NO_LIMIT };
    expect(decideTrade(model, plan)).toEqual({ refused: 'insufficient_balance' });
    expect(decideTrade(model, { ...plan, shares: -500_000n })).toEqual({ refused: 'insufficient_shares' });
    // A sell of one micro-share is worth less than a micro-unit and is rounded to nothing: dust, refused before the position is asked.
    expect(decideTrade(model, { ...plan, shares: -1n })).toEqual({ refused: 'invalid_size' });
    expect(decideTrade(model, { ...plan, shares: 500_000n, maxCost: 1n })).toEqual({ refused: 'slippage_exceeded' });
    model.banned.add('t0');
    expect(decideTrade(model, plan)).toEqual({ refused: 'account_banned' });
    m.paused = true;
    expect(decideTrade(model, plan)).toEqual({ refused: 'market_paused' });
    m.status = 'resolved';
    expect(decideTrade(model, plan)).toEqual({ refused: 'market_not_open' });
    expect(priceNow(m, 'yes')).toBeCloseTo(0.5, 12);
  });
});
