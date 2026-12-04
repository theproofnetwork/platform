import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { creatorPayout, feeText, MAX_CREATOR_FEE_SHARE_BPS, tradeFeeMicro, TRADE_FEE_BPS } from '@/lib/fee';
import { lmsr } from '@/server/makers/lmsr';

/**
 * Issue #408: the fee of a trade and what the creator is paid. Pure maths, so the rules are proved here without a
 * database; `tests/integration/maker-fee.test.ts` proves the engine does what these say.
 */

describe('the fee of a trade (issue #408)', () => {
  it('F-408-fee-zero: no fee while the setting is 0, whatever the trade', () => {
    expect(tradeFeeMicro(100_000_000n, 40_000_000n, 0)).toBe(0n);
    expect(tradeFeeMicro(-100_000_000n, -60_000_000n, 0)).toBe(0n);
  });

  it('F-408-fee-form: f · min(a, 1 − a) · shares, rounded up to a micro-unit', () => {
    // 100 shares bought for 40: a = 0.4, so 1% of 0.4 · 100 = 0.4 credits.
    expect(tradeFeeMicro(100_000_000n, 40_000_000n, 100)).toBe(400_000n);
    // The same trade at an average of 0.6 is charged on the 0.4 too: 1% of 0.4 · 100.
    expect(tradeFeeMicro(100_000_000n, 60_000_000n, 100)).toBe(400_000n);
    // A sell's cash is the proceeds, negative; the fee is as for the buy of the same cash.
    expect(tradeFeeMicro(-100_000_000n, -40_000_000n, 100)).toBe(400_000n);
    // Rounded up, never down: 1 bp of 3 micro-units is 0.0003, so 1.
    expect(tradeFeeMicro(10n, 3n, 1)).toBe(1n);
    expect(tradeFeeMicro(1_000_000n, 500_000n, 1)).toBe(50n);
    expect(tradeFeeMicro(1_000_001n, 500_001n, 1)).toBe(50n);
    // 50.0001 micro-units: up to 51.
    expect(tradeFeeMicro(2_000_000n, 500_001n, 1)).toBe(51n);
  });

  it('F-408-fee-bounds: never more than the cash of the trade, so a sell always covers it; only whole basis points', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 1n, max: 10n ** 12n }),
        fc.integer({ min: 0, max: 10_000 }),
        fc.integer({ min: 0, max: TRADE_FEE_BPS.max }),
        (shares, permille, bps) => {
          const cash = (shares * BigInt(permille)) / 10_000n;
          if (cash === 0n) return;
          const fee = tradeFeeMicro(shares, cash, bps);
          expect(fee).toBeGreaterThanOrEqual(0n);
          expect(fee).toBeLessThanOrEqual(cash);
          // At most f of the cash, to the micro-unit that the rounding up adds.
          expect(fee * 10_000n).toBeLessThanOrEqual(BigInt(bps) * cash + 10_000n - 1n);
        },
      ),
    );
    expect(() => tradeFeeMicro(1n, 1n, 1.5)).toThrow(RangeError);
    expect(() => tradeFeeMicro(1n, 1n, -1)).toThrow(RangeError);
  });

  it('F-408-fee-closing: selling a position and buying the other side cost the same fee, to the micro-unit', () => {
    // Close `t` shares of YES from a market in some state: sell them (fee on the proceeds of the YES), or buy `t` NO
    // and redeem the pairs (fee on the cost of the NO). The LMSR's pair identity makes the two cash legs sum to `t`.
    fc.assert(
      fc.property(
        fc.integer({ min: 1_000_000, max: 400_000_000 }),
        fc.integer({ min: 0, max: 300_000_000 }),
        fc.integer({ min: 0, max: 300_000_000 }),
        fc.integer({ min: 1, max: 100 }),
        fc.integer({ min: 1, max: TRADE_FEE_BPS.max }),
        (b, yes, no, percent, bps) => {
          const state = { b, q: [yes + 50_000_000, no] };
          const t = BigInt(Math.max(1_000_000, Math.floor((yes + 50_000_000) * (percent / 100))));
          const sell = lmsr.quote(state, 0, -t);
          const buyNo = lmsr.quote(state, 1, t);
          // The pair identity: what selling pays and what buying the other side costs add up to t, to rounding.
          expect(-sell.costMicro + buyNo.costMicro - t).toBeGreaterThanOrEqual(-1n);
          expect(-sell.costMicro + buyNo.costMicro - t).toBeLessThanOrEqual(1n);
          const feeSell = tradeFeeMicro(-t, sell.costMicro, bps);
          const feeBuy = tradeFeeMicro(t, buyNo.costMicro, bps);
          // The same to the micro-unit, plus what rounding up the two costs by one micro-unit each can move.
          const gap = feeSell > feeBuy ? feeSell - feeBuy : feeBuy - feeSell;
          expect(gap).toBeLessThanOrEqual(2n);
        },
      ),
      { numRuns: 300 },
    );
  });

  it('F-408-fee-text: basis points as a percentage', () => {
    expect(feeText(0)).toBe('0%');
    expect(feeText(100)).toBe('1%');
    expect(feeText(25)).toBe('0.25%');
    expect(feeText(500)).toBe('5%');
    expect(feeText(5000)).toBe('50%');
  });
});

describe('what the creator is paid (issue #408)', () => {
  const K = 100_000_000n;

  it('F-408-payout-no-fee: without fees the creator gets what the maker has left, as before', () => {
    for (const remainder of [0n, 40_000_000n, K, 130_000_000n]) {
      expect(creatorPayout(K, remainder, 0n)).toEqual({
        creatorMicro: remainder,
        repaidMicro: 0n,
        shareMicro: 0n,
        treasuryMicro: 0n,
      });
    }
  });

  it('F-408-payout-repays-loss: fees first repay the loss, up to the collateral; the rest goes to the treasury', () => {
    // The maker lost 30: 70 left, a pot of 20 repays 20 of it.
    expect(creatorPayout(K, 70_000_000n, 20_000_000n)).toMatchObject({
      creatorMicro: 90_000_000n,
      treasuryMicro: 0n,
    });
    // A pot of 50 repays 30 (to K) and 20 goes to the treasury.
    expect(creatorPayout(K, 70_000_000n, 50_000_000n)).toMatchObject({
      creatorMicro: K,
      repaidMicro: 30_000_000n,
      treasuryMicro: 20_000_000n,
    });
    // A maker that made money (130 left) pays its creator all of it, and the whole pot goes to the treasury.
    expect(creatorPayout(K, 130_000_000n, 5_000_000n)).toMatchObject({
      creatorMicro: 130_000_000n,
      treasuryMicro: 5_000_000n,
    });
  });

  it('F-408-payout-share: of what is left after the loss is repaid, the share goes to the creator on top', () => {
    // 70 left, pot 50: 30 repay, 20 are left, half of them (5000 bps) to the creator.
    expect(creatorPayout(K, 70_000_000n, 50_000_000n, 5000)).toEqual({
      creatorMicro: 110_000_000n,
      repaidMicro: 30_000_000n,
      shareMicro: 10_000_000n,
      treasuryMicro: 10_000_000n,
    });
    // A maker that made money: no loss to repay, so the share is of the whole pot.
    expect(creatorPayout(K, 130_000_000n, 8_000_000n, 2500)).toMatchObject({
      creatorMicro: 132_000_000n,
      shareMicro: 2_000_000n,
      treasuryMicro: 6_000_000n,
    });
    // Rounded down: the odd micro-unit goes to the treasury.
    expect(creatorPayout(K, K, 3n, 5000)).toMatchObject({ shareMicro: 1n, treasuryMicro: 2n });
    expect(() => creatorPayout(K, K, 1n, MAX_CREATOR_FEE_SHARE_BPS + 1)).toThrow(RangeError);
    expect(() => creatorPayout(K, K, 1n, -1)).toThrow(RangeError);
  });

  it('F-408-payout-bounds: the pot is paid out whole, the creator never gets less than the remainder, and fees alone never lift it above K', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: 10n ** 9n }),
        fc.bigInt({ min: 0n, max: 2n * 10n ** 9n }),
        fc.bigInt({ min: 0n, max: 10n ** 9n }),
        fc.integer({ min: 0, max: MAX_CREATOR_FEE_SHARE_BPS }),
        (collateral, remainder, pot, share) => {
          const p = creatorPayout(collateral, remainder, pot, share);
          expect(p.creatorMicro + p.treasuryMicro).toBe(remainder + pot);
          expect(p.creatorMicro).toBeGreaterThanOrEqual(remainder);
          expect(p.treasuryMicro).toBeGreaterThanOrEqual(0n);
          expect(p.repaidMicro + p.shareMicro).toBe(p.creatorMicro - remainder);
          // What the creator gets from the fees: the repaid loss, which never takes it past K, and its share of the rest.
          expect(remainder + p.repaidMicro).toBeLessThanOrEqual(collateral > remainder ? collateral : remainder);
          expect(p.shareMicro * 10_000n).toBeLessThanOrEqual((pot - p.repaidMicro) * BigInt(share));
          if (share === 0)
            expect(p.creatorMicro).toBe(
              remainder > collateral
                ? remainder
                : remainder + (pot < collateral - remainder ? pot : collateral - remainder),
            );
        },
      ),
      { numRuns: 500 },
    );
  });
});
