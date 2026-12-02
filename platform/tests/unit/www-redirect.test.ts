import { describe, expect, it } from 'vitest';
import { wwwRedirect } from '@/server/www-redirect';

describe('wwwRedirect', () => {
  it('sends www to the apex, keeping path and query', () => {
    const res = wwwRedirect(new Request('https://www.qedmarket.com/markets?a=1'));
    expect(res?.status).toBe(301);
    expect(res?.headers.get('location')).toBe('https://qedmarket.com/markets?a=1');
  });

  it('leaves other hosts alone', () => {
    expect(wwwRedirect(new Request('https://qedmarket.com/'))).toBeNull();
    expect(wwwRedirect(new Request('https://staging.qedmarket.com/'))).toBeNull();
  });
});
