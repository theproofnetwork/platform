import { describe, expect, it } from 'vitest';
import { estimateTimeline } from '@/lib/timeline-estimate';
import { leanOf, yesTicks } from '@/lib/matching';
import { timelineOrderFor, type TimelineSnapshot } from '@/lib/timeline-ticket';

const snapshot: TimelineSnapshot = {
  marketPrice: 0.65,
  b: 100_000_000,
  outstanding: { yes: '61903920', no: '0' },
  feeBps: 100,
  balanceMicro: '100000000',
  held: { yes: '0', no: '0' },
  free: { yes: '0', no: '0' },
  book: {
    marketId: 'market',
    hasBook: true,
    asks: [{ level: 68, makerMicro: '4000000', othersMicro: '0', ownMicro: '0' }],
    bids: [{ level: 60, makerMicro: '30000000', othersMicro: '0', ownMicro: '0' }],
  },
};

describe('local timeline estimates', () => {
  it('lets a belief stay in the spread while a separate bid rests or crosses', () => {
    expect(estimateTimeline(snapshot, { kind: 'belief', belief: 0.65 }).filledMicro).toBe('0');
    const order = { kind: 'limit', outcome: 'yes', side: 'buy', size: 10_000_000n } as const;
    expect(estimateTimeline(snapshot, { ...order, limit: 62 })).toMatchObject({
      sharesMicro: '10000000',
      filledMicro: '0',
      restingMicro: '10000000',
      escrowMicro: '6200000',
    });
    expect(estimateTimeline(snapshot, { ...order, limit: 68 })).toMatchObject({
      sharesMicro: '10000000',
      filledMicro: '4000000',
      restingMicro: '6000000',
      escrowMicro: '4080000',
    });
  });

  it('uses the available balance, spending cap and fees when sizing estimates', () => {
    const input = { kind: 'belief', belief: 0.8, cap: 2_000_000n } as const;
    for (const book of [snapshot.book, null]) {
      const quote = estimateTimeline({ ...snapshot, book, balanceMicro: '1000000' }, input);
      expect(quote.limitedBy).toContain('cap');
      expect(quote.limitedBy).toContain('balance');
      expect(BigInt(quote.sharesMicro)).toBeGreaterThan(0n);
      expect(BigInt(quote.feeMicro)).toBeGreaterThan(0n);
      expect(BigInt(quote.costMicro) + BigInt(quote.feeMicro)).toBeLessThanOrEqual(1_000_000n);
      expect(quote.positionAfter).toEqual({ yes: quote.sharesMicro, no: '0' });
    }
  });

  it('reads NO from complementary depth', () => {
    const quote = estimateTimeline(snapshot, {
      kind: 'limit',
      outcome: 'no',
      side: 'buy',
      size: 10_000_000n,
      limit: 40,
    });
    expect(quote).toMatchObject({ filledMicro: '10000000', restingMicro: '0', costMicro: '4000000' });
  });
});

describe('YES-price order entry', () => {
  it.each([
    { direction: 'bid', free: null, outcome: 'yes', side: 'buy', expectedTicks: 62 },
    { direction: 'ask', free: { yes: '9000000', no: '0' }, outcome: 'no', side: 'buy', expectedTicks: 38 },
    { direction: 'ask', free: { yes: '10000000', no: '0' }, outcome: 'yes', side: 'sell', expectedTicks: 62 },
    { direction: 'bid', free: { yes: '0', no: '10000000' }, outcome: 'no', side: 'sell', expectedTicks: 38 },
  ] as const)(
    'keeps $direction at 62¢ YES when funding uses $side $outcome',
    ({ direction, free, outcome, side, expectedTicks }) => {
      const order = timelineOrderFor(direction, 10_000_000n, free);
      expect(order).toEqual({ outcome, side });
      expect(leanOf(order.outcome, order.side)).toBe(direction);
      expect(yesTicks(order.outcome, 62)).toBe(expectedTicks);
    },
  );
});
