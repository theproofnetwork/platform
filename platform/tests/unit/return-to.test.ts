import { describe, expect, it } from 'vitest';
import { authHref, safeReturnTo } from '@/lib/return-to';

describe('safeReturnTo', () => {
  it('keeps a same-site path with its query', () => {
    expect(safeReturnTo('/markets/foo?tab=bar')).toBe('/markets/foo?tab=bar');
    expect(safeReturnTo(['/account', '/x'])).toBe('/account');
  });

  it.each([
    [undefined],
    [''],
    ['https://evil.example/'],
    ['//evil.example'],
    ['/\\evil.example'],
    ['/\t/evil.example'],
    ['/\n/evil.example'],
    ['javascript:alert(1)'],
    ['papers/foo'],
    ['/sign-in'],
    ['/sign-up?next=/x'],
    ['/set-password'],
    ['/verify-email?next=/x'],
    ['/verify-email'],
    ['/x'.repeat(1001)],
  ])('falls back to / for %j', (raw) => {
    expect(safeReturnTo(raw)).toBe('/');
  });

  it('does not mistake a page that merely starts with an auth name for one', () => {
    expect(safeReturnTo('/sign-in-guide')).toBe('/sign-in-guide');
  });
});

describe('authHref', () => {
  it('F-001-AC16 adds next only when it is not the home page', () => {
    expect(authHref('/sign-in', '/')).toBe('/sign-in');
    expect(authHref('/sign-in', '//evil')).toBe('/sign-in');
    expect(authHref('/sign-in', '/papers/a?market=b')).toBe('/sign-in?next=%2Fpapers%2Fa%3Fmarket%3Db');
    expect(authHref('/verify-email', '/p', { email: 'a@b.org' })).toBe('/verify-email?email=a%40b.org&next=%2Fp');
  });
});
