import { EngineError } from '../errors';
import { lmsr } from './lmsr';
import { lsLmsr } from './ls-lmsr';
import type { MarketMaker } from './types';

export type { MakerQuote, MakerState, MarketMaker } from './types';

/**
 * The market makers, by `markets.maker` (issue #408). To add a type: write it next to `lmsr.ts`, register it here and
 * describe it for the pages in `lib/maker-ui.ts` (a descriptor in a file of its own, as `lib/lmsr-ui.ts`, with its
 * closed forms: `curve`, `weight`, `depthModel`). `tests/helpers/maker-conformance.ts` then holds it to what the engine
 * assumes (`types.ts`). The default type for new markets (`default_market_maker`,
 * `server/settings.ts`) is one of these, and so is every type a market has.
 *
 * Everything that has to know which type a market is goes through `getMaker`. Nothing but this file and a maker's own
 * file names a type.
 */
const REGISTRY = new Map<string, MarketMaker>([
  [lmsr.type, lmsr],
  [lsLmsr.type, lsLmsr],
]);

/** The maker of a market's type. A type nobody registered is a broken market, not a user's mistake. */
export function getMaker(type: string): MarketMaker {
  const maker = REGISTRY.get(type);
  if (!maker) throw new EngineError('invalid_market', `no market maker of type "${type}"`);
  return maker;
}

/** The registered types, in the order they were registered. */
export function makerTypes(): string[] {
  return [...REGISTRY.keys()];
}

/** Whether `type` is a registered maker type. */
export function isMakerType(type: string): boolean {
  return REGISTRY.has(type);
}

/** The type new markets get until an admin picks another (the setting's default). */
export const DEFAULT_MAKER_TYPE = lmsr.type;

/** Registers a maker: how a new type joins (and a test's fake one). */
export function registerMaker(maker: MarketMaker): void {
  REGISTRY.set(maker.type, maker);
}

/** Removes a maker; for a test that registered a fake. */
export function unregisterMaker(type: string): void {
  REGISTRY.delete(type);
}
