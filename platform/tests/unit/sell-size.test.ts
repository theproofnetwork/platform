import { describe, expect, it } from 'vitest';
import { sellSize } from '@/components/SellDialog';

const held = 30_000_000n; // 30 shares

describe('sellSize: how much of a position the sell dialog sells', () => {
  it('sells a preset share of the holding, rounded down', () => {
    expect(sellSize(held, '10', '').sizeMicro).toBe(3_000_000n);
    expect(sellSize(7n, '50', '').sizeMicro).toBe(3n);
  });

  it('sells all of it at 100%, to the last micro-share', () => {
    expect(sellSize(held, '100', '').sizeMicro).toBe(held);
  });

  it('sells a typed number of shares', () => {
    expect(sellSize(held, 'custom', '12.5')).toEqual({ sizeMicro: 12_500_000n, tooMany: false });
  });

  it('refuses more than is held, nothing, or what it cannot read', () => {
    expect(sellSize(held, 'custom', '31')).toEqual({ sizeMicro: null, tooMany: true });
    expect(sellSize(held, 'custom', '0').sizeMicro).toBeNull();
    expect(sellSize(held, 'custom', 'abc').sizeMicro).toBeNull();
  });
});
