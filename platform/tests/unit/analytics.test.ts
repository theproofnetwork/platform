import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { ANALYTICS_PARAMS, analyticsUrl } from '@/lib/analytics';

const ORIGIN = 'https://proofexchange.org';

describe('analyticsUrl', () => {
  it('drops unlisted parameters such as a return path', () => {
    expect(analyticsUrl(`${ORIGIN}/markets?next=%2Fme&token=abc&page=2`, ORIGIN)).toBe(`${ORIGIN}/markets?page=2`);
  });

  it('keeps the browsing state, in order', () => {
    const url = `${ORIGIN}/markets?q=riemann&status=open&sort=volume&page=3`;
    expect(analyticsUrl(url, ORIGIN)).toBe(url);
  });

  it('drops the hash', () => {
    expect(analyticsUrl(`${ORIGIN}/markets/x#proof`, ORIGIN)).toBe(`${ORIGIN}/markets/x`);
  });

  it('keeps only origin and path of another site', () => {
    expect(analyticsUrl('https://news.example/item?id=1&q=secret#c', ORIGIN)).toBe('https://news.example/item');
  });

  it('strips credentials and returns empty for garbage', () => {
    expect(analyticsUrl('https://u:p@other.example/', ORIGIN)).toBe('https://other.example/');
    expect(analyticsUrl('http://[', ORIGIN)).toBe('');
  });

  it('never lets an unlisted parameter through', () => {
    const key = fc.stringMatching(/^[a-z_]{1,12}$/).filter((k) => !ANALYTICS_PARAMS.has(k));
    fc.assert(
      fc.property(key, fc.string(), (k, v) => {
        const url = new URL(`${ORIGIN}/markets`);
        url.searchParams.set(k, v);
        url.searchParams.set('page', '2');
        const out = new URL(analyticsUrl(url.toString(), ORIGIN));
        expect(out.searchParams.has(k)).toBe(false);
        expect(out.searchParams.get('page')).toBe('2');
      }),
    );
  });
});
