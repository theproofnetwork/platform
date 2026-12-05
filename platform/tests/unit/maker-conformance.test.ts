import { afterAll, describe, expect, it } from 'vitest';
import { makerUi, makerUiTypes } from '@/lib/maker-ui';
import { getMaker, makerTypes } from '@/server/makers';
import { HYPERBOLIC_TYPE, registerHyperbolicMaker } from '../helpers/hyperbolic-maker';
import { checkDescriptorMatchesMaker, checkMakerContract } from '../helpers/maker-conformance';

/**
 * Issue #408: what the engine, the money check and the pages assume of a market maker is a contract
 * (`server/makers/types.ts`), and every registered type is held to it: the LMSR, and a second maker with a price
 * function that is not the LMSR's (`tests/helpers/hyperbolic-maker.ts`). A maker that is added later is in
 * `makerTypes()` and is checked without a line here.
 */

// Registered while the file is read, so that the loop below, which is over the registry, has it in it.
const remove = registerHyperbolicMaker();
afterAll(remove);

describe('F-408-conformance: every market maker keeps the contract', () => {
  it('the second maker is registered, and is not the LMSR', () => {
    expect(makerTypes()).toEqual(['lmsr', 'ls-lmsr', HYPERBOLIC_TYPE]);
    expect(makerUiTypes()).toEqual(['lmsr', 'ls-lmsr', HYPERBOLIC_TYPE]);
    const [a, b] = [getMaker('lmsr'), getMaker(HYPERBOLIC_TYPE)];
    const state = (m: typeof a) => m.stateOf(m.open(100_000_000n).b, [60_000_000n, 25_000_000n]);
    // Same collateral, same shares: another price and another cost.
    expect(a.yesPrice(state(a))).not.toBeCloseTo(b.yesPrice(state(b)), 3);
    expect(a.quote(state(a), 0, 10_000_000n).costMicro).not.toBe(b.quote(state(b), 0, 10_000_000n).costMicro);
  });

  for (const type of makerTypes()) {
    it(`${type}: prices, costs, the pool, closing a pair and a round trip are as the engine and the money check assume`, () => {
      checkMakerContract(getMaker(type));
    });

    it(`${type}: the descriptor's closed forms are what the server's maker does for the same market`, () => {
      checkDescriptorMatchesMaker(getMaker(type), makerUi(type));
    });
  }
});
