import { describe, expect, it } from 'vitest';
import { bForCollateral, boundaryPositions, buildBook, reach, type Book } from '@/lib/book';
import { tradeFeeMicro } from '@/lib/fee';
import {
  BookMaker,
  LmsrMaker,
  bookMarkets,
  boundaryBook,
  levelsTouched,
  lmsrCashAt,
  makeRng,
  repaidMicro,
  replay,
  roundTripBp,
  runMarket,
  shadowMarkets,
  standardSpacings,
  subSeed,
  sweepFromPrice,
  uniformPrices,
  washCell,
  washCycleBp,
  worstChordGapMicro,
} from '../../scripts/sim-book-lib';
import { report, runSim } from '../../scripts/sim-book-report';

/**
 * Issue #219: the simulation of the book against the LMSR (`scripts/sim-book.ts`, `npm run sim:book`). These run it
 * tiny and fast: three small scenarios (the shadow fills, the book as the maker under a fee, the cap), the invariants of
 * `specs/market-maker.md` holding in each, a check that the checks can fail, and the same seed giving the same output.
 */

const B = bForCollateral(100_000_000n);
const spacing = (id: string) => {
  const found = standardSpacings().find((s) => s.id === id);
  if (!found) throw new Error(`no spacing ${id}`);
  return found;
};

describe('F-219-sim: the random numbers and the spacings', () => {
  it('F-219-sim-prng: the same seed gives the same numbers, another seed or tag gives others, and the shapes are right', () => {
    const a = makeRng(42);
    const b = makeRng(42);
    const first = Array.from({ length: 50 }, () => a.next());
    expect(Array.from({ length: 50 }, () => b.next())).toEqual(first);
    expect(first.every((x) => x >= 0 && x < 1)).toBe(true);
    expect(makeRng(43).next()).not.toBe(first[0]);

    expect(subSeed(1, 'shadow', 3)).toBe(subSeed(1, 'shadow', 3));
    expect(
      new Set([subSeed(1, 'shadow', 3), subSeed(2, 'shadow', 3), subSeed(1, 'fee', 3), subSeed(1, 'shadow', 4)]).size,
    ).toBe(4);

    const r = makeRng(7);
    const normals = Array.from({ length: 4000 }, () => r.normal());
    const mean = normals.reduce((s, x) => s + x, 0) / normals.length;
    const variance = normals.reduce((s, x) => s + (x - mean) ** 2, 0) / normals.length;
    expect(Math.abs(mean)).toBeLessThan(0.1);
    expect(Math.abs(variance - 1)).toBeLessThan(0.15);
    const sizes = Array.from({ length: 4001 }, () => r.logNormal(3, 1)).sort((x, y) => x - y);
    expect(sizes[2000]).toBeGreaterThan(2.5);
    expect(sizes[2000]).toBeLessThan(3.6);
  });

  it('F-219-sim-spacing: the 1% spacing is `buildBook`, every spacing has the same reach, and a finer spacing has a smaller chord gap', () => {
    const one = buildBook(B, { step: 0.01 });
    const built = boundaryBook(B, uniformPrices(0.01));
    expect(built.up).toEqual(one.up);
    expect(built.down).toEqual(one.down);
    const reference = reach(buildBook(B, { step: 0.01 }));
    for (const s of standardSpacings()) {
      const book = boundaryBook(B, s.prices);
      expect(reach(book)).toEqual(reference);
      expect(book.up.every((l) => l.size > 0n && l.cost > 0n && l.cost < l.size)).toBe(true);
    }
    const gap = (step: number) => worstChordGapMicro(boundaryBook(B, uniformPrices(step)));
    expect(gap(0.005)).toBeLessThan(gap(0.01));
    expect(gap(0.01)).toBeLessThan(gap(0.02));
    // The spec's number (3.2): at most about 0.126 credits at the ends for 1% levels, and it halves with 0.5% levels.
    expect(gap(0.01)).toBeGreaterThan(100_000);
    expect(gap(0.01)).toBeLessThan(135_000);
    expect(gap(0.005) / gap(0.01)).toBeLessThan(0.6);
  });

  it('F-219-sim-levels: the levels an order takes a piece of are counted by level boundary, and a 100-credit order from 50% ends at 75%', () => {
    const book = buildBook(B, { step: 0.01 });
    const bounds = boundaryPositions(book).map(Number);
    const zero = bounds.indexOf(0);
    expect(levelsTouched(bounds, 5, 5)).toBe(0);
    expect(levelsTouched(bounds, bounds[zero + 10], bounds[zero + 13])).toBe(3);
    expect(levelsTouched(bounds, bounds[zero + 10] + 1, bounds[zero + 13] - 1)).toBe(3);
    expect(levelsTouched(bounds, bounds[zero + 10] + 1, bounds[zero + 11] - 1)).toBe(1);
    expect(levelsTouched(bounds, bounds[zero + 11] - 1, bounds[zero + 11] + 1)).toBe(2);
    // Across the opening position it takes a piece of a level on each side.
    expect(levelsTouched(bounds, bounds[zero - 2], bounds[zero + 2])).toBe(4);
    expect(levelsTouched(bounds, bounds[zero + 2], bounds[zero - 2])).toBe(4);
    // 10.2: spending exactly K from 50% gives 75%, which is 25 levels of 1%.
    const sweep = sweepFromPrice(book, 0.5, 100);
    expect(sweep.to).toBeCloseTo(0.75, 3);
    expect(sweep.levels).toBe(25);
  });
});

describe('F-219-sim: the book against the LMSR in the shadow (scenarios 1 and 2)', () => {
  const runs = shadowMarkets(11, 10, 0.5);

  it('F-219-sim-invariants: the spec’s claims hold on every spacing: cash at least the LMSR’s, loss at most b ln 2, no round trip profits, reserve is the brute-force worst case', () => {
    const fills = runs.reduce((s, r) => s + r.fills.length, 0);
    expect(fills).toBeGreaterThan(60);
    // No account holds both outcomes, sells what it has not, or spends what it has not: the markets are real markets.
    for (const run of runs) {
      expect(run.conservation).toBeNull();
      expect(run.byKind.wash.pnl).toBeLessThanOrEqual(0n);
    }
    for (const id of ['price 5%', 'price 1%', 'price 0.25%', 'arcsine 49', 'geometric 98']) {
      const r = replay(spacing(id), runs, true);
      expect(r.inv.fills).toBe(fills);
      expect(r.inv.cashBelowLmsr).toBe(0);
      expect(r.inv.lossAboveBound).toBe(0);
      expect(r.inv.maxLossShare).toBeLessThanOrEqual(1);
      expect(r.inv.roundTrips).toBeGreaterThan(0);
      expect(r.inv.roundTripProfits).toBe(0);
      expect(r.inv.maxRoundTripMicro).toBeLessThanOrEqual(2n);
      expect(r.inv.reserveMismatches).toBe(0);
      expect(r.inv.boundaryChecks).toBe(2 * r.levelsPerSide);
      expect(r.inv.boundaryMisses).toBe(0);
      // The book never holds less than the LMSR at the end of a market, and the gap is the chord's.
      for (const end of r.endGap) expect(end.gap).toBeGreaterThanOrEqual(0);
    }
    expect(replay(spacing('price 1%'), runs, true).inv.reserveChecks).toBeGreaterThan(0);
  });

  it('F-219-sim-invariants-bite: a book that undercharges is caught by the same checks', () => {
    const good = boundaryBook(B, uniformPrices(0.05));
    const undercharging: Book = {
      ...good,
      up: good.up.map((l) => ({ size: l.size, cost: (l.cost * 98n) / 100n })),
      down: good.down.map((l) => ({ size: l.size, cost: (l.cost * 98n) / 100n })),
    };
    const r = replay(spacing('price 5%'), runs, true, undercharging);
    expect(r.inv.cashBelowLmsr).toBeGreaterThan(0);
    expect(r.inv.boundaryMisses).toBeGreaterThan(0);
  });

  it('F-219-sim-gap: a fill is priced by the levels it takes a piece of, and a finer spacing has a smaller gap', () => {
    const mean = (id: string) => {
      const r = replay(spacing(id), runs, false);
      const gaps = r.counted.map((f) => f.absBp);
      expect(gaps.length).toBeGreaterThan(20);
      return gaps.reduce((s, x) => s + x, 0) / gaps.length;
    };
    expect(mean('price 0.5%')).toBeLessThan(mean('price 2%'));
    expect(mean('price 0.1%')).toBeLessThan(mean('price 0.5%'));
    // A fill inside one level is the book's average price against the curve's local one: signed, up to a fraction of a level.
    const one = replay(spacing('price 1%'), runs, false);
    expect(one.levelsTouched.length).toBe(runs.reduce((s, r) => s + r.fills.length, 0));
    expect(one.levelsTouched.every((n) => n >= 1)).toBe(true);
  });
});

describe('F-219-sim: the book as the maker under a fee (scenario 3)', () => {
  it('F-219-sim-fee: the fee is the integer formula of #408, never more than the cash, and the creator is repaid its loss and no more', () => {
    // ceil(bps * min(cash, shares - cash) / 10000): half of the pair's value at 50%, a tenth at 90%.
    expect(tradeFeeMicro(1_000_000n, 500_000n, 50)).toBe(2_500n);
    expect(tradeFeeMicro(-1_000_000n, -500_000n, 50)).toBe(2_500n);
    expect(tradeFeeMicro(1_000_000n, 900_000n, 50)).toBe(500n);
    expect(tradeFeeMicro(1_000_000n, 100_000n, 50)).toBe(500n);
    expect(tradeFeeMicro(1_000_000n, 500_000n, 0)).toBe(0n);
    expect(tradeFeeMicro(10n, 1n, 500)).toBe(1n);
    expect(repaidMicro(10n, 4n)).toBe(4n);
    expect(repaidMicro(10n, 40n)).toBe(10n);
    expect(repaidMicro(-5n, 40n)).toBe(0n);
  });

  it('F-219-sim-fee-money: the accounts’ P&L plus the pot is the book’s own loss to the micro-unit, and the same market is traded at each fee', () => {
    for (const fee of [0, 50, 100]) {
      const runs = bookMarkets(3, 'medium', 4, fee, 0.5, true);
      const same = bookMarkets(3, 'medium', 4, 0, 0.5, true);
      runs.forEach((run, i) => {
        expect(run.conservation).toBe(0n);
        expect(run.fills.length).toBeGreaterThan(0);
        // The pot is exactly the fees of the fills.
        expect(run.pot).toBe(run.fills.reduce((s, f) => s + f.fee, 0n));
        // A paired comparison: the true probability and the outcome do not depend on the fee.
        expect(run.pTrue).toBe(same[i].pTrue);
        expect(run.outcomeYes).toBe(same[i].outcomeYes);
        if (fee === 0) expect(run.pot).toBe(0n);
        else expect(run.pot).toBeGreaterThan(0n);
      });
    }
  });

  it('F-219-sim-wash: a wash pair loses only the fee (and rounding, against it), more at 50% than near the ends', () => {
    const free = washCell(0, bookMarkets(3, 'high', 3, 0, 0.1, true));
    expect(free.gains).toBe(0);
    expect(free.meanPnl).toBeLessThanOrEqual(0);
    expect(free.meanPnl).toBeGreaterThan(-0.01);
    const paid = washCell(50, bookMarkets(3, 'high', 3, 50, 0.1, true));
    expect(paid.gains).toBe(0);
    expect(paid.meanPnl).toBeLessThan(-0.001);
    expect(paid.feeBpsOfVolume).toBeGreaterThan(5);
    expect(paid.feeBpsOfVolume).toBeLessThan(50);

    const book = boundaryBook(B, uniformPrices(0.01));
    // A complete set costs exactly 1: at 50% the cycle's fee is delta of its volume, at 10% and 90% a fifth of it.
    expect(washCycleBp(book, 0.5, 5, 50)).toBeGreaterThan(45);
    expect(washCycleBp(book, 0.5, 5, 50)).toBeLessThan(50);
    expect(washCycleBp(book, 0.1, 5, 50)).toBeLessThan(washCycleBp(book, 0.5, 5, 50) / 4);
    expect(washCycleBp(book, 0.9, 5, 50)).toBeLessThan(washCycleBp(book, 0.5, 5, 50) / 4);
    expect(washCycleBp(book, 0.5, 5, 0)).toBeLessThan(0.05);
  });

  it('F-219-sim-roundtrip: an honest round trip costs the fee twice and nothing else: 2 delta at 50%, much less near 90%, nothing at no fee', () => {
    const book = boundaryBook(B, uniformPrices(0.01));
    expect(roundTripBp(book, 0.5, 1, 0)).toBeGreaterThanOrEqual(0);
    expect(roundTripBp(book, 0.5, 1, 0)).toBeLessThan(0.05);
    expect(roundTripBp(book, 0.5, 1, 50)).toBeGreaterThan(90);
    expect(roundTripBp(book, 0.5, 1, 50)).toBeLessThan(100);
    expect(roundTripBp(book, 0.9, 1, 50)).toBeLessThan(roundTripBp(book, 0.5, 1, 50) / 5);
  });

  it('F-219-sim-makers: the LMSR maker and the book maker end at the same position after the same orders, and the book holds at least the LMSR’s cash there', () => {
    const limit = reach(buildBook(B, { step: 0.01 }));
    const run = runMarket(5, { turnover: 1, feeBps: 0, wash: true }, new LmsrMaker(B, limit));
    const book = new BookMaker(boundaryBook(B, uniformPrices(0.01)));
    for (const fill of run.fills) book.fill(fill.index, fill.shares);
    expect(run.fills.length).toBeGreaterThan(5);
    expect(book.d).toBe(run.d);
    expect(Number(book.state.cash)).toBeGreaterThanOrEqual(lmsrCashAt(B, book.d) - 1e-3);
  });
});

describe('F-219-sim: the whole report, small', () => {
  const options = { seed: 5, markets: 3, markdown: false, scale: 0.05 };

  it(
    'F-219-sim-deterministic: the same seed prints the same report, another seed another one, and no number is missing',
    { timeout: 60_000 },
    () => {
      const text = report(options);
      expect(report(options)).toBe(text);
      expect(report({ ...options, seed: 6 })).not.toBe(text);
      expect(text).not.toContain('NaN');
      expect(text).not.toContain('undefined');
      expect(text).toContain('1. The book against the LMSR');
      expect(text).toContain('4. Order size and the cap');
      const markdown = report({ ...options, markdown: true });
      expect(markdown).toContain('| --- |');
      expect(markdown).toContain('## 3. The spread');
    },
  );

  it(
    'F-219-sim-scenarios: the three scenarios hold the invariants, the money adds up, and the rules give a spacing, a fee range and a cap',
    { timeout: 60_000 },
    () => {
      const { facts } = runSim(options);
      expect(facts.fills).toBeGreaterThan(0);
      expect(facts.checks).toBeGreaterThan(100);
      expect(facts.violations).toBe(0);
      expect(facts.moneyMiss).toBe(0n);
      expect(facts.meetsTargets === 'none' || facts.meetsTargets.startsWith('price ')).toBe(true);
      expect(facts.recommended === 'none' || facts.recommended.startsWith('price ')).toBe(true);
      expect([25, 50, 100, 250, 490]).toContain(facts.capLevels);
      expect(facts.capShare).toBeGreaterThanOrEqual(0);
      expect(facts.capShare).toBeLessThanOrEqual(1);
    },
  );
});
