import { desc, eq } from 'drizzle-orm';
import { markets, orders, outcomes } from '@/db/schema';
import { microToFloat } from '@/lib/money';
import { referencePrice, type RealLevel, type Reference } from '@/lib/reference-price';
import type { Executor } from './ledger';
import { getMaker, type MakerState } from './makers';

/**
 * The reference price at the moment of a fill (issue #219, `specs/market-maker.md` section 7 and step 9): what the
 * pages show as the market's YES price once real orders rest in it (`lib/reference-price.ts`), computed here from the
 * maker's state, the fill, and the real resting depth, and stored beside the fill and on the market.
 *
 * ## Where the real depth comes from
 *
 * From `depthByLevel` of the limit orders (`claude/219-limit-orders`): the real resting size at each price level of a
 * market, in YES terms. It is not in this branch, so the way in is this interface and a registry: {@link setDepthSource}
 * gives it one, and with none every market has no real depth, which is every market today. When the limit orders land,
 * one line wires them, where their module is defined (it resolves its own import cycles):
 * `setDepthSource(async (ex, id) => realLevelsOfBook(await depthByLevel(ex, id)))`; tests register a fake. Only a maker
 * with levels of its own (`MarketMaker.standing`) is asked: a market priced by a curve has no orders to rest, and its
 * depth is never read, so the LMSR pays no query for it.
 *
 * ## What it writes, and when
 *
 * `orderColumns` for the fill's row and `marketColumns` for the market's update, in the statements the fill already
 * makes (no round trip of their own; the one read of the depth only for a market with levels and a source). A book
 * change that is not a fill (an order placed or cancelled) asks {@link currentReference} and the engine, the only
 * writer of market state, stores `marketColumns` of it: the history has a point for every fill, not for every order
 * that rested.
 */

/**
 * The real resting depth of a market per level, in YES terms: a buy of YES or a sell of NO rests as a bid at its YES
 * price, a sell of YES or a buy of NO as an ask. Sizes in micro-shares.
 */
export type DepthByLevel = (database: Executor, marketId: string) => Promise<RealLevel[]>;

let depthSource: DepthByLevel | null = null;

/** Gives the reference price its real depth; `null` takes it away. */
export function setDepthSource(source: DepthByLevel | null): void {
  depthSource = source;
}

/** The market as the reference reads it: which maker prices it, and so how its depth is read. */
export interface ReferenceMarket {
  id: string;
  maker: string;
}

/**
 * The reference price of a market in `state` (after a fill), with `lastYes` the YES price of the last trade.
 * Without a depth source, or for a maker with no levels of its own, it is the maker's price, exactly.
 */
export async function referenceAfter(
  database: Executor,
  market: ReferenceMarket,
  state: MakerState,
  lastYes: number | null,
): Promise<Reference> {
  const maker = getMaker(market.maker);
  const standing = maker.standing?.(state) ?? { bid: null, ask: null, depth: state.b };
  const real = maker.standing && depthSource ? await depthSource(database, market.id) : [];
  return referencePrice({ maker: { price: maker.yesPrice(state), ...standing }, last: lastYes, real });
}

/** The YES price of a trade of `sharesMicro` of outcome `index` that cost `costMicro`: its average, turned over for NO. */
export function tradeYes(index: number, costMicro: bigint, sharesMicro: bigint): number {
  const average = microToFloat(costMicro) / microToFloat(sharesMicro);
  return index === 0 ? average : 1 - average;
}

/** What a fill's row stores of the reference (`orders.reference_price` and the rest). */
export function orderColumns(reference: Reference) {
  return {
    referencePrice: reference.price,
    bestBid: reference.bid,
    bestAsk: reference.ask,
    realDepth: reference.realDepth,
    makerDepth: reference.makerDepth,
  };
}

/** What the market row caches of it: the sort price and the summary the page and the API show. */
export function marketColumns(reference: Reference) {
  return {
    headline: reference.price,
    bestBid: reference.bid,
    bestAsk: reference.ask,
    realDepth: reference.realDepth,
    makerDepth: reference.makerDepth,
  };
}

/** Reads the reference price as the book is now and keeps it on the market: after any change of the book that is not a fill. */
export async function storeReference(ex: Executor, marketId: string): Promise<void> {
  const reference = await currentReference(ex, marketId);
  if (reference) await ex.update(markets).set(marketColumns(reference)).where(eq(markets.id, marketId));
}

/**
 * The reference price of an open market that has traded, from its present state and the real depth now: what a change of
 * the book that is not a fill (a resting order placed or cancelled) leaves it at. Read-only: the engine stores it
 * (`marketColumns`) under the market's lock in the change's own transaction. `null` when the market is not open or has
 * never traded (its price has never moved, and the page reads the maker's).
 */
export async function currentReference(database: Executor, marketId: string): Promise<Reference | null> {
  const [market] = await database.select().from(markets).where(eq(markets.id, marketId));
  if (!market || market.status !== 'open' || market.orderCount === 0) return null;
  const board = await database.select().from(outcomes).where(eq(outcomes.marketId, marketId));
  const state = getMaker(market.maker).stateOf(
    market.b,
    board.toSorted((a, b) => a.ordinal - b.ordinal).map((o) => o.sharesMicro),
    market.makerParams,
  );
  const [last] = await database
    .select({ order: orders, label: outcomes.label })
    .from(orders)
    .innerJoin(outcomes, eq(outcomes.id, orders.outcomeId))
    .where(eq(orders.marketId, marketId))
    .orderBy(desc(orders.createdAt), desc(orders.id))
    .limit(1);
  const lastYes = last ? tradeYes(last.label === 'yes' ? 0 : 1, last.order.costMicro, last.order.sharesMicro) : null;
  return referenceAfter(database, market, state, lastYes);
}
