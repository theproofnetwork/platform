import { describe, expect, it } from 'vitest';
import { pickedMarket, type MarketJson } from '@/components/market-types';

const market = (id: string) => ({ id, slug: id }) as MarketJson;

describe('pickedMarket: the market in the trade box', () => {
  it('picks none of several until one is picked', () => {
    expect(pickedMarket([market('a'), market('b')], null)).toBeNull();
  });

  it('picks the one with the id', () => {
    const b = market('b');
    expect(pickedMarket([market('a'), b], 'b')).toBe(b);
  });

  it('picks none for an id that is not among them', () => {
    expect(pickedMarket([market('a'), market('b')], 'gone')).toBeNull();
  });

  it('always picks a single market: there is nothing to choose', () => {
    const a = market('a');
    expect(pickedMarket([a], null)).toBe(a);
  });
});
