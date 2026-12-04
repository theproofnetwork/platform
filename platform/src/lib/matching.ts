/**
 * Limit orders against the book (issue #219, `specs/market-maker.md` sections 4, 6, 7 and 9 step 8). Pure functions
 * over integers: no storage, no accounts, no engine. The engine reads the resting orders and the book's levels
 * under the market's lock, asks {@link planOrder} what an incoming order does, and writes it. This file is that plan
 * and the cash and shares each fill moves, written and tested first.
 *
 * ## One book of YES
 *
 * Every resting order is one side of one book, priced in YES: the YES price of an order is its limit price for YES,
 * and `100 − limit` for NO (the complementary price). An order is a **bid** when it buys YES or sells NO, an
 * **ask** when it sells YES or buys NO. A taker meets the other kind: a buy of YES or a sale of NO meets asks, a sale
 * of YES or a buy of NO meets bids. Two orders cross when a bid's price is at least an ask's, and they trade at the
 * resting order's price (the one that was there first), so the taker may be paid better than its limit.
 *
 * Two orders of one outcome trade the shares from the seller to the buyer. Two orders of the two outcomes are a pair
 * (Polymarket's mint and merge, section 6): two buys together pay exactly 1 credit for each pair of YES and NO shares
 * and make the pair; two sales together hand a pair back and are paid 1 credit for it. The pair is the market's, as
 * the maker's own pair redeem is (`lib/redeem.ts`): the pool grows or falls by 1 a pair and the share counts of both
 * outcomes by 1, so the price, which depends on their difference, does not move.
 *
 * ## The order of matching
 *
 * Price first, then time: the best price of the other side first, and at one price the older order (the lower `seq`)
 * first. The maker's own standing offers, the **book** (`lib/ladder.ts`), are merged into that walk by price. At the
 * same price a resting order goes before the maker's level (a real order that has rested must not be passed by a
 * machine), so the maker takes only what is strictly better than every order left. A level is compared with an order
 * exactly, as the fractions they are. A fill never moves the maker's position except for what it takes from the book
 * itself.
 *
 * ## Cash, with nothing rounded between two users
 *
 * A price is a whole number of **ticks**, hundredths of a credit: the book's level spacing (1%). The cash of a resting order
 * is a function of the shares it has left, `⌈price × shares / 100⌉` ({@link cashAt}), and a fill is paid the *difference* of
 * it before and after: the pieces of an order add up to its whole cash to the micro-unit, whatever sizes they come in,
 * and the resting buyer's escrow, which is that function of what remains, falls by exactly what the fills pay. The two
 * parties of a fill see the same number, and the maker is not in it, so no rounding between two users is ever kept or
 * lost; at most one micro-unit moves from one to the other over the life of an order. What an order takes from the
 * maker is priced by the maker (`server/makers/`), as it is without resting orders.
 *
 * ## Limits
 *
 * An order meets at most {@link MAX_FILLS_PER_ORDER} resting orders, so that the accounts it locks stay few; the rest
 * is not filled (and, for a limit order, not rested, as it still crosses). An order never trades with its own
 * account: reaching one of its own orders is an error ({@link SelfCrossError}), not a skip, so that nobody can walk
 * past its own order to trade at a worse one.
 */

/** A price is a whole number of ticks: hundredths of a credit for one share. */
export const TICKS_PER_CREDIT = 100;
export const MIN_TICKS = 1;
export const MAX_TICKS = 99;
/** The least a resting order may hold (1 share). A taker may take less. */
export const MIN_ORDER_MICRO = 1_000_000n;
/** How many resting orders an account may have open in one market. */
export const MAX_OPEN_ORDERS = 20;
/** How many resting orders one incoming order may meet: the accounts a transaction locks stay few (spec, section 4). */
export const MAX_FILLS_PER_ORDER = 50;

export type Outcome = 'yes' | 'no';
export type Action = 'buy' | 'sell';
/** In YES terms: a `bid` buys YES (or sells NO), an `ask` sells YES (or buys NO). */
export type Lean = 'bid' | 'ask';

export interface RestingOrder {
  readonly id: string;
  readonly accountId: string;
  /** Time priority: lower is older. Fills never change it. */
  readonly seq: bigint;
  readonly outcome: Outcome;
  readonly action: Action;
  /** Whole ticks of the order's own outcome, `MIN_TICKS` to `MAX_TICKS`. */
  readonly limitTicks: number;
  /** Micro-shares still to fill. */
  readonly remainingMicro: bigint;
}

/**
 * One stretch of the maker's book that an order can take, in YES terms: `sizeMicro` micro-shares at the YES price
 * `priceNum / priceDen` (a credit for a share, strictly between 0 and 1). The levels are listed best first for the
 * side the taker meets, from the maker's position now (`makers/types.ts` `levels`).
 */
export interface MakerLevel {
  readonly sizeMicro: bigint;
  readonly priceNum: bigint;
  readonly priceDen: bigint;
}

export interface Incoming {
  readonly accountId: string;
  readonly outcome: Outcome;
  readonly action: Action;
  readonly sizeMicro: bigint;
  /** Whole ticks of the order's own outcome, or `null` for an order at any price (a market order). */
  readonly limitTicks: number | null;
}

export interface Shares {
  readonly yes: bigint;
  readonly no: bigint;
}

export type FillKind = 'transfer' | 'mint' | 'merge';

/**
 * What one fill with a resting order moves. Cash is in micro-units, shares in micro-shares, and a positive balance
 * change is a credit. The three balance changes add up to zero: money only moves.
 */
export interface Legs {
  readonly kind: FillKind;
  readonly sizeMicro: bigint;
  /** The cash of the fill at the resting order's price: what its escrow gives up (a buy) or what it is paid (a sell). */
  readonly cashMicro: bigint;
  /** The incoming order's change of balance. */
  readonly takerBalanceMicro: bigint;
  /** The resting account's: 0 for a buy, whose cash was in escrow already, and the cash for a sale. */
  readonly restingBalanceMicro: bigint;
  /** The maker's account's: the pool and the escrow it holds, which this fill changes by this much. */
  readonly makerBalanceMicro: bigint;
  /** Cash released from the resting buyer's escrow, which the maker's account holds. */
  readonly escrowMicro: bigint;
  /** The change of the pool, the maker's value for its state: +size for a pair made, −size for a pair handed back. */
  readonly poolMicro: bigint;
  /** The change of the share count of each outcome (the same for both): +size, −size, or 0. */
  readonly countsMicro: bigint;
  readonly takerShares: Shares;
  readonly restingShares: Shares;
}

export interface OrderStep {
  readonly kind: 'order';
  readonly order: RestingOrder;
  readonly sizeMicro: bigint;
  readonly legs: Legs;
}

export interface MakerStep {
  readonly kind: 'maker';
  readonly sizeMicro: bigint;
}

export type Step = OrderStep | MakerStep;

/**
 * Why a plan stopped: `filled` the whole size; `limit` the best price left is past the limit; `depth` nothing is
 * left to meet; `cap` {@link MAX_FILLS_PER_ORDER} resting orders were met and the best price left is still within the limit.
 */
export type Stop = 'filled' | 'limit' | 'depth' | 'cap';

export interface Plan {
  readonly steps: readonly Step[];
  readonly filledMicro: bigint;
  readonly remainingMicro: bigint;
  readonly stopped: Stop;
  /** How many resting orders it meets. */
  readonly fills: number;
}

/** The incoming order would meet an order of its own account, which an account never trades with. */
export class SelfCrossError extends Error {
  readonly orderId: string;
  constructor(orderId: string) {
    super(`the order would trade with the same account's own resting order ${orderId}`);
    this.name = 'SelfCrossError';
    this.orderId = orderId;
  }
}

// ---------------------------------------------------------------------------
// prices and sides
// ---------------------------------------------------------------------------

export function leanOf(outcome: Outcome, action: Action): Lean {
  return (outcome === 'yes') === (action === 'buy') ? 'bid' : 'ask';
}

/** The YES price in ticks of a limit price (in ticks) of `outcome`: the complementary price for NO. */
export function yesTicks(outcome: Outcome, limitTicks: number): number {
  return outcome === 'yes' ? limitTicks : TICKS_PER_CREDIT - limitTicks;
}

export function isValidTicks(ticks: unknown): ticks is number {
  return Number.isInteger(ticks) && (ticks as number) >= MIN_TICKS && (ticks as number) <= MAX_TICKS;
}

/** What `micro` shares at `ticks` cost, in micro-units, rounded up. */
export function cashAt(ticks: number, micro: bigint): bigint {
  return (BigInt(ticks) * micro + BigInt(TICKS_PER_CREDIT) - 1n) / BigInt(TICKS_PER_CREDIT);
}

/**
 * The cash a resting order keeps in escrow while it rests: what its remaining shares cost at its limit, for a buy;
 * nothing for a sale, which locks shares instead (`remainingMicro` of its outcome).
 */
export function escrowOf(order: Pick<RestingOrder, 'action' | 'limitTicks' | 'remainingMicro'>): bigint {
  return order.action === 'buy' ? cashAt(order.limitTicks, order.remainingMicro) : 0n;
}

const ofOutcome = (outcome: Outcome, micro: bigint): Shares => ({
  yes: outcome === 'yes' ? micro : 0n,
  no: outcome === 'no' ? micro : 0n,
});

// ---------------------------------------------------------------------------
// one fill
// ---------------------------------------------------------------------------

/**
 * What a fill of `sizeMicro` between the resting `order` and an incoming order of `outcome` and `action` moves. The
 * two must cross: one is a bid and the other an ask (the caller, {@link planOrder}, guarantees it).
 *
 * The resting order's own cash is its price for the shares ({@link cashAt}, as a difference); the incoming order pays or is
 * paid the same cash for a trade of one outcome, and the rest of the pair's credit for a trade of the two.
 */
export function fillLegs(
  order: Pick<RestingOrder, 'outcome' | 'action' | 'limitTicks' | 'remainingMicro'>,
  taker: { outcome: Outcome; action: Action },
  sizeMicro: bigint,
): Legs {
  if (sizeMicro <= 0n || sizeMicro > order.remainingMicro)
    throw new RangeError('matching: a fill is from 1 micro-share to what the order has left');
  if (leanOf(order.outcome, order.action) === leanOf(taker.outcome, taker.action)) {
    throw new RangeError('matching: two orders of the same side do not cross');
  }
  // The difference of the escrow function before and after: the pieces of an order add up to its whole cash.
  const cash =
    cashAt(order.limitTicks, order.remainingMicro) - cashAt(order.limitTicks, order.remainingMicro - sizeMicro);
  const restingBuys = order.action === 'buy';
  const own = ofOutcome(order.outcome, sizeMicro);
  const theirs = ofOutcome(taker.outcome, sizeMicro);
  const neg = (s: Shares): Shares => ({ yes: -s.yes, no: -s.no });

  if (order.outcome === taker.outcome) {
    // Shares of one outcome go from the seller to the buyer, for the cash of the resting order's price.
    return restingBuys
      ? {
          kind: 'transfer',
          sizeMicro,
          cashMicro: cash,
          takerBalanceMicro: cash,
          restingBalanceMicro: 0n,
          makerBalanceMicro: -cash,
          escrowMicro: cash,
          poolMicro: 0n,
          countsMicro: 0n,
          takerShares: neg(theirs),
          restingShares: own,
        }
      : {
          kind: 'transfer',
          sizeMicro,
          cashMicro: cash,
          takerBalanceMicro: -cash,
          restingBalanceMicro: cash,
          makerBalanceMicro: 0n,
          escrowMicro: 0n,
          poolMicro: 0n,
          countsMicro: 0n,
          takerShares: theirs,
          restingShares: neg(own),
        };
  }
  // Two outcomes: both buy (a pair is made, for exactly 1 credit) or both sell (a pair is handed back for 1).
  const rest = sizeMicro - cash;
  return restingBuys
    ? {
        kind: 'mint',
        sizeMicro,
        cashMicro: cash,
        takerBalanceMicro: -rest,
        restingBalanceMicro: 0n,
        makerBalanceMicro: rest,
        escrowMicro: cash,
        poolMicro: sizeMicro,
        countsMicro: sizeMicro,
        takerShares: theirs,
        restingShares: own,
      }
    : {
        kind: 'merge',
        sizeMicro,
        cashMicro: cash,
        takerBalanceMicro: rest,
        restingBalanceMicro: cash,
        makerBalanceMicro: -sizeMicro,
        escrowMicro: 0n,
        poolMicro: -sizeMicro,
        countsMicro: -sizeMicro,
        takerShares: neg(theirs),
        restingShares: neg(own),
      };
}

// ---------------------------------------------------------------------------
// the walk
// ---------------------------------------------------------------------------

/** Whether the YES price `ticks` (a whole number of ticks) is strictly better, for a taker who meets `lean`, than `level`'s. */
function levelBeats(lean: Lean, level: MakerLevel, ticks: number): boolean {
  const left = level.priceNum * BigInt(TICKS_PER_CREDIT);
  const right = BigInt(ticks) * level.priceDen;
  // A taker who meets asks wants the lowest price; one who meets bids the highest.
  return lean === 'ask' ? left < right : left > right;
}

/** Whether the price `num/den` (credits) is within the taker's YES limit, in ticks: no worse than it. */
function within(lean: Lean, num: bigint, den: bigint, limitYes: number | null): boolean {
  if (limitYes === null) return true;
  const left = num * BigInt(TICKS_PER_CREDIT);
  const right = BigInt(limitYes) * den;
  return lean === 'ask' ? left <= right : left >= right;
}

/** The resting orders of `lean`, best price first and, at a price, oldest first. A new array: the input is never changed. */
export function ordersOf(resting: readonly RestingOrder[], lean: Lean): RestingOrder[] {
  return resting
    .filter((o) => o.remainingMicro > 0n && leanOf(o.outcome, o.action) === lean)
    .sort((a, b) => {
      const pa = yesTicks(a.outcome, a.limitTicks);
      const pb = yesTicks(b.outcome, b.limitTicks);
      if (pa !== pb) return lean === 'ask' ? pa - pb : pb - pa;
      return a.seq < b.seq ? -1 : a.seq > b.seq ? 1 : 0;
    });
}

/**
 * What an incoming order does against the resting orders and the maker's levels: the steps in the order they happen.
 * It takes the best price on the other side, a resting order before a level of the maker's at the same price, until
 * its size is filled, the best price left is past its limit, nothing is left, or it has met
 * {@link MAX_FILLS_PER_ORDER} orders. The same orders in any order give the same plan.
 *
 * `levels` are the maker's offers on the side the order meets, best first (`MakerLevel`). The steps that take from
 * them are sizes only: the maker prices them (`server/makers/`), in the order of the steps.
 *
 * Throws {@link SelfCrossError} when the next resting order it would meet is its own account's.
 */
export function planOrder(
  incoming: Incoming,
  resting: readonly RestingOrder[],
  levels: readonly MakerLevel[],
  options: { maxFills?: number } = {},
): Plan {
  if (incoming.sizeMicro <= 0n) throw new RangeError('matching: an order has a positive size');
  if (incoming.limitTicks !== null && !isValidTicks(incoming.limitTicks)) {
    throw new RangeError(`matching: a limit is from ${MIN_TICKS} to ${MAX_TICKS} ticks, not ${incoming.limitTicks}`);
  }
  const maxFills = options.maxFills ?? MAX_FILLS_PER_ORDER;
  const meets: Lean = leanOf(incoming.outcome, incoming.action) === 'bid' ? 'ask' : 'bid';
  const limitYes = incoming.limitTicks === null ? null : yesTicks(incoming.outcome, incoming.limitTicks);
  const queue = ordersOf(resting, meets);
  const taken = new Map<string, bigint>();
  let at = 0;
  let level = 0;
  let levelLeft = levels.length > 0 ? levels[0].sizeMicro : 0n;
  let remaining = incoming.sizeMicro;
  let fills = 0;
  const steps: Step[] = [];

  const pushMaker = (size: bigint) => {
    const last = steps[steps.length - 1];
    if (last && last.kind === 'maker') steps[steps.length - 1] = { kind: 'maker', sizeMicro: last.sizeMicro + size };
    else steps.push({ kind: 'maker', sizeMicro: size });
  };

  let stopped: Stop = 'filled';
  while (remaining > 0n) {
    while (level < levels.length && levelLeft === 0n) {
      level += 1;
      levelLeft = level < levels.length ? levels[level].sizeMicro : 0n;
    }
    const order = at < queue.length ? queue[at] : undefined;
    const lv = level < levels.length ? levels[level] : undefined;
    const orderIn =
      order !== undefined &&
      within(meets, BigInt(yesTicks(order.outcome, order.limitTicks)), BigInt(TICKS_PER_CREDIT), limitYes);
    const levelIn = lv !== undefined && within(meets, lv.priceNum, lv.priceDen, limitYes);

    if (!orderIn && !levelIn) {
      // Nothing within the limit: past it, or nothing left to meet.
      stopped = order !== undefined || lv !== undefined ? 'limit' : 'depth';
      break;
    }
    // The maker's level only when strictly better than the order; at one price the resting order goes first.
    const takeLevel = levelIn && (!orderIn || levelBeats(meets, lv, yesTicks(order.outcome, order.limitTicks)));
    if (takeLevel) {
      const size = remaining < levelLeft ? remaining : levelLeft;
      pushMaker(size);
      levelLeft -= size;
      remaining -= size;
      continue;
    }
    if (order!.accountId === incoming.accountId) throw new SelfCrossError(order!.id);
    if (fills >= maxFills) {
      stopped = 'cap';
      break;
    }
    const left = order!.remainingMicro - (taken.get(order!.id) ?? 0n);
    const size = remaining < left ? remaining : left;
    const legs = fillLegs(order!, incoming, size);
    steps.push({ kind: 'order', order: order!, sizeMicro: size, legs });
    taken.set(order!.id, (taken.get(order!.id) ?? 0n) + size);
    remaining -= size;
    fills += 1;
    if (size === left) at += 1;
  }
  return { steps, filledMicro: incoming.sizeMicro - remaining, remainingMicro: remaining, stopped, fills };
}

/** The maker's total in a plan: what the book is asked for, in micro-shares. */
export function makerTotal(plan: Plan): bigint {
  return plan.steps.reduce((sum, s) => (s.kind === 'maker' ? sum + s.sizeMicro : sum), 0n);
}

// ---------------------------------------------------------------------------
// what the book shows
// ---------------------------------------------------------------------------

export interface DepthLevel {
  /** The YES price, in ticks. */
  readonly yesTicks: number;
  readonly sizeMicro: bigint;
  /** How many orders rest there. */
  readonly orders: number;
}

/** The resting orders of `lean` added up by YES price, best first: the book's depth, with no account on it. */
export function depthOf(resting: readonly RestingOrder[], lean: Lean): DepthLevel[] {
  const out: { yesTicks: number; sizeMicro: bigint; orders: number }[] = [];
  for (const order of ordersOf(resting, lean)) {
    const p = yesTicks(order.outcome, order.limitTicks);
    const last = out[out.length - 1];
    if (last && last.yesTicks === p) {
      last.sizeMicro += order.remainingMicro;
      last.orders += 1;
    } else out.push({ yesTicks: p, sizeMicro: order.remainingMicro, orders: 1 });
  }
  return out;
}
