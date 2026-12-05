/** #335: who can be an admin, and whose account stays out of trading. */
import { describe, expect, it } from 'vitest';
import { isStaffAddress, marketOpeningBarred, tradingBarred } from '@/lib/staff';

describe('isStaffAddress (#335)', () => {
  it('accepts an address at qedmarket.com, whatever its case or padding', () => {
    expect(isStaffAddress('ada@qedmarket.com')).toBe(true);
    expect(isStaffAddress('  Ada.Lovelace@QEDMarket.COM ')).toBe(true);
    expect(isStaffAddress('a+tag@qedmarket.com')).toBe(true);
  });

  it('refuses every other domain, look-alikes and subdomains included', () => {
    for (const email of [
      'ada@example.org',
      'ada@qedmarket.org',
      'ada@notqedmarket.com',
      'ada@qedmarket.com.evil.example',
      'ada@mail.qedmarket.com',
      'ada@qedmarket.co',
      'qedmarket.com',
      '@qedmarket.com',
      '',
    ]) {
      expect(isStaffAddress(email), email).toBe(false);
    }
    expect(isStaffAddress(null)).toBe(false);
    expect(isStaffAddress(undefined)).toBe(false);
  });
});

describe('official account permissions (#335)', () => {
  it.each([
    { isAdmin: false, isPlatform: false, blocksTrading: false, blocksOpening: false },
    { isAdmin: true, isPlatform: false, blocksTrading: true, blocksOpening: true },
    { isAdmin: false, isPlatform: true, blocksTrading: true, blocksOpening: false },
    { isAdmin: true, isPlatform: true, blocksTrading: true, blocksOpening: false },
  ])('checks trade and market opening for admin=$isAdmin, platform=$isPlatform', (account) => {
    expect(tradingBarred(account)).toBe(account.blocksTrading);
    expect(marketOpeningBarred(account)).toBe(account.blocksOpening);
  });
});
