/** #335: who can be an admin, and whose account stays out of trading. */
import { describe, expect, it } from 'vitest';
import { isStaffAddress, tradingBarred } from '@/lib/staff';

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

describe('tradingBarred (#335)', () => {
  it('bars an admin, and no one else; the platform’s own account is the exception', () => {
    expect(tradingBarred({ isAdmin: true, isPlatform: false })).toBe(true);
    expect(tradingBarred({ isAdmin: false, isPlatform: false })).toBe(false);
    expect(tradingBarred({ isAdmin: false, isPlatform: true })).toBe(false);
    expect(tradingBarred({ isAdmin: true, isPlatform: true })).toBe(false);
  });
});
