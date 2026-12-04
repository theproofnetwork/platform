import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { costBasis, withRedeems, type OrderFill } from '@/lib/cost-basis';
import { cost, costToTrade, prices } from '@/lib/lmsr';
import { pairs, money } from '@/lib/format';
import { costToMicro } from '@/lib/money';
import { heldIn, RedeemNote, redeemSentence } from '@/app/problems/[slug]/RedeemNote';
import { heldAfter, otherSide, pairsIn, redeemedBy, redeemPays } from '@/lib/redeem';
import type { PositionJson } from '@/components/market-types';

/**
 * Issue #218: a YES and a NO share held together are redeemed for 1 credit a pair. The rule (`lib/redeem.ts`), what
 * the cost function says about it, and what the trade box says before an order. The engine's side is in
 * `tests/integration/redeem.test.ts`.
 */

describe('the redeem rule (#218)', () => {
  it('F-218-rule: an order closes every pair the account holds once it is filled, and a pair pays 1', () => {
    // Holding 10 YES, buying 4 NO closes 4: the 4 NO and 4 of the YES.
    expect(redeemedBy({ yes: 10n, no: 0n }, 'no', 4n)).toBe(4n);
    // Buying 10 and 15 NO closes the 10 YES held: no more than either side has.
    expect(redeemedBy({ yes: 10n, no: 0n }, 'no', 10n)).toBe(10n);
    expect(redeemedBy({ yes: 10n, no: 0n }, 'no', 15n)).toBe(10n);
    // Buying the side already held, or in a market where nothing is held, closes nothing.
    expect(redeemedBy({ yes: 10n, no: 0n }, 'yes', 5n)).toBe(0n);
    expect(redeemedBy({ yes: 0n, no: 0n }, 'yes', 5n)).toBe(0n);
    // A sell closes a pair only if one is left, as for an account that held one from before.
    expect(redeemedBy({ yes: 10n, no: 0n }, 'yes', -10n)).toBe(0n);
    expect(redeemedBy({ yes: 10n, no: 6n }, 'yes', -3n)).toBe(6n);
    expect(redeemedBy({ yes: 10n, no: 6n }, 'yes', -5n)).toBe(5n);
    // One micro-pair pays one micro-unit: nothing is rounded.
    expect(redeemPays(7n)).toBe(7n);
    expect(pairsIn({ yes: 3n, no: 8n })).toBe(3n);
    expect(pairsIn({ yes: 0n, no: 8n })).toBe(0n);
    expect(heldAfter({ yes: 1n, no: 2n }, 'no', 5n)).toEqual({ yes: 1n, no: 7n });
    expect(otherSide('yes')).toBe('no');
  });

  it('F-218-rule-property: after the order no pair is left, and what leaves is the same of both sides', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: 10n ** 12n }),
        fc.bigInt({ min: 0n, max: 10n ** 12n }),
        fc.constantFrom('yes' as const, 'no' as const),
        fc.bigInt({ min: 1n, max: 10n ** 12n }),
        (yes, no, side, bought) => {
          const held = { yes, no };
          const pairs = redeemedBy(held, side, bought);
          const after = heldAfter(held, side, bought);
          const left = { yes: after.yes - pairs, no: after.no - pairs };
          expect(left.yes).toBeGreaterThanOrEqual(0n);
          expect(left.no).toBeGreaterThanOrEqual(0n);
          expect(pairsIn(left)).toBe(0n);
          // It never closes more than was bought or held on the other side.
          expect(pairs).toBeLessThanOrEqual(bought + held[side]);
          expect(pairs).toBeLessThanOrEqual(held[otherSide(side)]);
        },
      ),
      { numRuns: 500 },
    );
  });
});

describe('what the cost function says about a pair (#218)', () => {
  // A market as the engine opens it, for a collateral of 10 to 1000 credits (b = collateral / ln 2, in micro-units),
  // and a share vector it could have reached.
  const marketArb = fc
    .record({
      collateralUnits: fc.integer({ min: 10, max: 1000 }),
      yesRel: fc.double({ min: 0.001, max: 8, noNaN: true }),
      noRel: fc.double({ min: 0, max: 8, noNaN: true }),
    })
    .map(({ collateralUnits, yesRel, noRel }) => {
      const b = (collateralUnits * 1e6) / Math.LN2;
      return { b, q: [Math.round(yesRel * b), Math.round(noRel * b)] };
    });

  it('F-218-lmsr: lowering both outcomes by k lowers the cost by exactly k, and the price does not move', () => {
    fc.assert(
      fc.property(marketArb, fc.double({ min: 0, max: 1, noNaN: true }), ({ b, q }, part) => {
        const k = Math.floor(Math.min(q[0], q[1]) * part);
        const lowered = [q[0] - k, q[1] - k];
        // A float, at about 1e9 micro-units: a thousandth of a micro-unit is far above its error, far below a rounding step.
        expect(Math.abs(cost(q, b) - k - cost(lowered, b))).toBeLessThan(1e-3);
        const [p, p2] = [prices(q, b), prices(lowered, b)];
        expect(Math.abs(p[0] - p2[0])).toBeLessThan(1e-9);
      }),
      { numRuns: 2000 },
    );
  });

  it('F-218-cash: buying the other side and redeeming pays what selling the shares held would, to within a micro-unit that goes to the market', () => {
    fc.assert(
      fc.property(
        marketArb,
        fc.double({ min: 0, max: 1, noNaN: true }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        ({ b, q }, heldPart, soldPart) => {
          // The account holds some of the YES shares there are, and closes some of what it holds.
          const held = 1 + Math.floor((q[0] - 1) * heldPart);
          const y = 1 + Math.floor((held - 1) * soldPart);
          // Selling y YES: the proceeds, rounded down to the micro-unit.
          const sold = -costToMicro(costToTrade(q, 0, -y, b));
          // Buying y NO costs, rounded up; the redeem pays y for the y pairs.
          const bought = BigInt(y) - costToMicro(costToTrade(q, 1, y, b));
          // The same cash: in exact arithmetic the two are equal. Where the float tips a rounding, the market keeps the micro-unit.
          expect(sold - bought).toBeGreaterThanOrEqual(0n);
          expect(sold - bought).toBeLessThanOrEqual(1n);
        },
      ),
      { numRuns: 5000 },
    );
  });
});

describe('the cost basis of an account that redeemed (#218)', () => {
  const fill = (
    outcomeId: string,
    sharesMicro: bigint,
    costMicro: bigint,
    redeemedMicro = 0n,
    marketId = 'm',
  ): OrderFill => ({ outcomeId, marketId, sharesMicro, costMicro, redeemedMicro });
  const outcomesOf = () => ['y', 'n'];

  it('F-218-basis: pairs closed take shares from both outcomes, and what is kept keeps its average price', () => {
    // 100 YES for 60, then 40 NO for 15 that closes 40 pairs: 60 YES are left, and they cost 60% of the first 60.
    const fills = withRedeems([fill('y', 100n, 60n), fill('n', 40n, 15n, 40n)], outcomesOf);
    expect(costBasis(fills.filter((f) => f.outcomeId === 'y'))).toEqual({ sharesMicro: 60n, basisMicro: 36n });
    // The NO bought was closed whole: nothing of it is left, and it has no cost basis.
    expect(costBasis(fills.filter((f) => f.outcomeId === 'n'))).toEqual({ sharesMicro: 0n, basisMicro: 0n });
  });

  it('F-218-basis-property: the shares an account is left with are what it bought less what it closed, on both outcomes', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            side: fc.constantFrom('y', 'n'),
            shares: fc.bigInt({ min: 1n, max: 10n ** 9n }),
            price: fc.integer({ min: 1, max: 999 }),
          }),
          { minLength: 1, maxLength: 20 },
        ),
        (buys) => {
          // What the engine does: after each buy, close the pairs held.
          const held = { y: 0n, n: 0n };
          const rows: OrderFill[] = [];
          for (const b of buys) {
            held[b.side as 'y' | 'n'] += b.shares;
            const pairs = held.y < held.n ? held.y : held.n;
            held.y -= pairs;
            held.n -= pairs;
            rows.push(fill(b.side, b.shares, (b.shares * BigInt(b.price)) / 1000n + 1n, pairs));
          }
          const replayed = withRedeems(rows, outcomesOf);
          for (const side of ['y', 'n'] as const) {
            const { sharesMicro, basisMicro } = costBasis(replayed.filter((f) => f.outcomeId === side));
            expect(sharesMicro).toBe(held[side]);
            expect(basisMicro).toBeGreaterThanOrEqual(0n);
          }
        },
      ),
      { numRuns: 300 },
    );
  });

  it('F-218-basis-markets: a redeem in one market takes nothing from another', () => {
    const fills = withRedeems(
      [fill('y1', 10n, 6n, 0n, 'm1'), fill('n1', 4n, 2n, 4n, 'm1'), fill('y2', 10n, 6n, 0n, 'm2')],
      (m) => (m === 'm1' ? ['y1', 'n1'] : ['y2', 'n2']),
    );
    expect(costBasis(fills.filter((f) => f.outcomeId === 'y1')).sharesMicro).toBe(6n);
    expect(costBasis(fills.filter((f) => f.outcomeId === 'y2')).sharesMicro).toBe(10n);
  });
});

describe('the trade box says it before the order (#218)', () => {
  const position = (marketId: string, outcome: 'yes' | 'no', sharesMicro: string) =>
    ({ marketId, outcome, sharesMicro }) as PositionJson;

  it('F-218-sentence: "This closes 10 of your YES and returns 10.00 $𝕚."', () => {
    // Buying NO against 10 YES: the other side is the one that is closed.
    expect(redeemSentence({ pairsMicro: 10_000_000n, side: 'no', mode: 'buy' })).toBe(
      'This closes 10 of your YES and returns 10.00 $\u{1D55A}.',
    );
    expect(redeemSentence({ pairsMicro: 4_200_000n, side: 'yes', mode: 'buy' })).toBe(
      'This closes 4.2 of your NO and returns 4.20 $\u{1D55A}.',
    );
    // The number of pairs and the amount read alike: 4.185 closes "4.19" and returns "4.19", not 4.18 and 4.19.
    expect(redeemSentence({ pairsMicro: 4_185_300n, side: 'no', mode: 'buy' })).toContain(
      'This closes 4.19 of your YES and returns 4.19',
    );
    // The count is rounded to the cent like the money: the same micro-units, the same digits.
    for (const micro of [4_185_300n, 4_184_999n, 999_999n, 10_000_000n, 1_234_567_890n]) {
      expect(money(redeemPays(micro)).startsWith(pairs(micro))).toBe(true);
    }
    expect(pairs(4_200_000n)).toBe('4.2');
    // Nothing closed, nothing said.
    expect(redeemSentence({ pairsMicro: 0n, side: 'no', mode: 'buy' })).toBeNull();
    // A sell closes one only for a pair held from before.
    expect(redeemSentence({ pairsMicro: 5_000_000n, side: 'yes', mode: 'sell' })).toContain(
      'also closes 5 of your YES',
    );
  });

  it('F-218-note: the sentence is on the page when pairs are closed, and not otherwise', () => {
    const shown = renderToStaticMarkup(createElement(RedeemNote, { pairsMicro: 10_000_000n, side: 'no', mode: 'buy' }));
    expect(shown).toContain('This closes 10 of your YES and returns 10.00');
    expect(renderToStaticMarkup(createElement(RedeemNote, { pairsMicro: 0n, side: 'no', mode: 'buy' }))).toBe('');
  });

  it('F-218-held: what the page shows the account holds of this market, and of no other', () => {
    const positions = [position('m1', 'yes', '10000000'), position('m2', 'no', '3000000')];
    expect(heldIn(positions, 'm1')).toEqual({ yes: 10_000_000n, no: 0n });
    expect(heldIn(positions, 'm3')).toEqual({ yes: 0n, no: 0n });
    // The sentence the box would say for buying 4 NO in m1: the same rule as the engine's.
    const pairs = redeemedBy(heldIn(positions, 'm1'), 'no', 4_000_000n);
    expect(redeemSentence({ pairsMicro: pairs, side: 'no', mode: 'buy' })).toMatch(/^This closes 4 of your YES/);
    // And for buying NO in m2, where NO is already held: nothing.
    expect(redeemedBy(heldIn(positions, 'm2'), 'no', 4_000_000n)).toBe(0n);
  });
});
