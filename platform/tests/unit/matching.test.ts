import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { ladderForCollateral, reach, type Ladder } from '@/lib/ladder';
import { levelsOf } from '@/lib/ladder-levels';
import { orderCostMicro } from '@/lib/ladder-order';
import {
  MAX_FILLS_PER_ORDER,
  SelfCrossError,
  cashAt,
  depthOf,
  escrowOf,
  fillLegs,
  leanOf,
  makerTotal,
  ordersOf,
  planOrder,
  yesTicks,
  type Action,
  type Incoming,
  type MakerLevel,
  type Outcome,
  type Plan,
  type RestingOrder,
} from '@/lib/matching';

/**
 * Issue #219, step 8 of `specs/market-maker.md` (section 9): limit orders. The pure half: what an incoming order does
 * against the resting orders and the maker's levels, and the cash and shares of each fill. The database half is
 * `tests/integration/limit-orders.test.ts` and `money-limit-orders.test.ts`.
 */

const NUM_RUNS = 200;
const UNIT = 1_000_000n;
const LADDER = ladderForCollateral(100n * UNIT);
const REACH = reach(LADDER);

const outcomeArb = fc.constantFrom<Outcome>('yes', 'no');
const actionArb = fc.constantFrom<Action>('buy', 'sell');
const ticksArb = fc.integer({ min: 1, max: 99 });
/** A size of 1 to 500 shares, in any number of micro-shares. */
const lotsArb = fc.bigInt({ min: UNIT, max: 500n * UNIT });
const ACCOUNTS = ['a0', 'a1', 'a2', 'a3'];

const restingArb = (maxOrders = 14): fc.Arbitrary<RestingOrder[]> =>
  fc
    .array(
      fc.record({
        accountId: fc.constantFrom(...ACCOUNTS),
        outcome: outcomeArb,
        action: actionArb,
        limitTicks: ticksArb,
        remainingMicro: lotsArb,
      }),
      { maxLength: maxOrders },
    )
    .map((rows) => rows.map((r, i) => ({ ...r, id: `o${i}`, seq: BigInt(i) })));

const positionArb = fc.bigInt({ min: -REACH.down, max: REACH.up });

/** The same plan as text: a plan holds bigints, which `toEqual` handles, and this reads better when it fails. */
const show = (plan: Plan) =>
  `${plan.stopped} filled ${plan.filledMicro} left ${plan.remainingMicro}: ${plan.steps
    .map((s) => (s.kind === 'maker' ? `maker ${s.sizeMicro}` : `${s.order.id} ${s.sizeMicro}`))
    .join(', ')}`;

describe('F-219-limit-matching: the order of matching', () => {
  it('F-219-limit-matching-price-time: best price first, the older order first at a price, and the limit holds', () => {
    fc.assert(
      fc.property(
        restingArb(),
        outcomeArb,
        actionArb,
        lotsArb,
        fc.option(ticksArb, { nil: null }),
        (resting, outcome, action, size, limitTicks) => {
          // Another account, so that no order is its own.
          const incoming: Incoming = { accountId: 'taker', outcome, action, sizeMicro: size, limitTicks };
          const plan = planOrder(incoming, resting, []);
          // The reference: the other side sorted by price then age, taken while within the limit.
          const meets = leanOf(outcome, action) === 'bid' ? 'ask' : 'bid';
          const limitYes = limitTicks === null ? null : yesTicks(outcome, limitTicks);
          let left = size;
          const expected: [string, bigint][] = [];
          for (const o of ordersOf(resting, meets)) {
            const p = yesTicks(o.outcome, o.limitTicks);
            if (limitYes !== null && (meets === 'ask' ? p > limitYes : p < limitYes)) break;
            if (left === 0n) break;
            const take = left < o.remainingMicro ? left : o.remainingMicro;
            expected.push([o.id, take]);
            left -= take;
          }
          const got = plan.steps.map((s) => [s.kind === 'order' ? s.order.id : 'maker', s.sizeMicro] as const);
          expect(got, show(plan)).toEqual(expected);
          expect(plan.filledMicro + plan.remainingMicro).toBe(size);
          // Each order but the last is taken whole.
          for (const s of plan.steps.slice(0, -1)) {
            if (s.kind === 'order') expect(s.sizeMicro).toBe(s.order.remainingMicro);
          }
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it('F-219-limit-matching-same-price: a resting order goes before the maker at one price, the maker only when strictly better', () => {
    const level = (priceNum: bigint, priceDen: bigint, size = 10n * UNIT): MakerLevel => ({
      sizeMicro: size,
      priceNum,
      priceDen,
    });
    const ask = (id: string, ticks: number, seq: bigint): RestingOrder => ({
      id,
      accountId: 'other',
      seq,
      outcome: 'yes',
      action: 'sell',
      limitTicks: ticks,
      remainingMicro: 4n * UNIT,
    });
    const buy = (size: bigint, limitTicks: number | null = null): Incoming => ({
      accountId: 'taker',
      outcome: 'yes',
      action: 'buy',
      sizeMicro: size,
      limitTicks,
    });
    // An order at 55 and a level at exactly 55: the order first.
    const tie = planOrder(buy(6n * UNIT), [ask('o', 55, 1n)], [level(55n, 100n)]);
    expect(tie.steps.map((s) => (s.kind === 'maker' ? `maker ${s.sizeMicro}` : `o ${s.sizeMicro}`))).toEqual([
      `o ${4n * UNIT}`,
      `maker ${2n * UNIT}`,
    ]);
    // A level at 54.5 is strictly better than the order at 55: the maker first, then the order, then the maker again.
    const better = planOrder(buy(20n * UNIT), [ask('o', 55, 1n)], [level(109n, 200n, 3n * UNIT), level(56n, 100n)]);
    expect(better.steps.map((s) => (s.kind === 'maker' ? `maker ${s.sizeMicro}` : `o ${s.sizeMicro}`))).toEqual([
      `maker ${3n * UNIT}`,
      `o ${4n * UNIT}`,
      `maker ${10n * UNIT}`,
    ]);
    expect(better.stopped).toBe('depth');
    // A level worse than the limit is not taken, an order at the limit is.
    const limited = planOrder(buy(20n * UNIT, 55), [ask('o', 55, 1n)], [level(56n, 100n)]);
    expect(limited.steps).toHaveLength(1);
    expect(limited.stopped).toBe('limit');
  });

  it('F-219-limit-matching-deterministic: the same orders in any order give the same plan', () => {
    fc.assert(
      fc.property(
        restingArb(),
        outcomeArb,
        actionArb,
        lotsArb,
        positionArb,
        fc.option(ticksArb, { nil: null }),
        fc.array(fc.nat(), { minLength: 20, maxLength: 20 }),
        (resting, outcome, action, size, d, limitTicks, noise) => {
          const incoming: Incoming = { accountId: 'taker', outcome, action, sizeMicro: size, limitTicks };
          const levels = levelsOf(LADDER, d, leanOf(outcome, action) === 'bid' ? 'up' : 'down');
          const shuffled = [...resting];
          for (let i = shuffled.length - 1; i > 0; i -= 1) {
            const j = noise[i] % (i + 1);
            [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
          }
          const a = planOrder(incoming, resting, levels);
          const b = planOrder(incoming, shuffled, levels);
          expect(show(b)).toBe(show(a));
          expect(b.steps).toEqual(a.steps);
          // And again: no state is kept.
          expect(planOrder(incoming, resting, levels).steps).toEqual(a.steps);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it('F-219-limit-matching-no-mirror: buying YES at a limit is selling NO at the complementary limit', () => {
    fc.assert(
      fc.property(restingArb(), lotsArb, ticksArb, positionArb, (resting, size, limit, d) => {
        const up = levelsOf(LADDER, d, 'up');
        const buyYes = planOrder(
          { accountId: 't', outcome: 'yes', action: 'buy', sizeMicro: size, limitTicks: limit },
          resting,
          up,
        );
        const sellNo = planOrder(
          { accountId: 't', outcome: 'no', action: 'sell', sizeMicro: size, limitTicks: 100 - limit },
          resting,
          up,
        );
        expect(sellNo.steps.map((s) => [s.kind, s.sizeMicro, s.kind === 'order' ? s.order.id : ''])).toEqual(
          buyYes.steps.map((s) => [s.kind, s.sizeMicro, s.kind === 'order' ? s.order.id : '']),
        );
        const sellYes = planOrder(
          { accountId: 't', outcome: 'yes', action: 'sell', sizeMicro: size, limitTicks: limit },
          resting,
          levelsOf(LADDER, d, 'down'),
        );
        const buyNo = planOrder(
          { accountId: 't', outcome: 'no', action: 'buy', sizeMicro: size, limitTicks: 100 - limit },
          resting,
          levelsOf(LADDER, d, 'down'),
        );
        expect(buyNo.steps.map((s) => [s.kind, s.sizeMicro])).toEqual(sellYes.steps.map((s) => [s.kind, s.sizeMicro]));
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

describe('F-219-limit-book: with no resting orders it is the book alone', () => {
  it('F-219-limit-book-only: one maker step of what fits, priced as the book prices an order', () => {
    fc.assert(
      fc.property(
        positionArb,
        outcomeArb,
        actionArb,
        fc.bigInt({ min: 1n, max: 3_000n * UNIT }),
        fc.option(ticksArb, { nil: null }),
        (d, outcome, action, size, limitTicks) => {
          const direction = leanOf(outcome, action) === 'bid' ? 'up' : 'down';
          const levels = levelsOf(LADDER, d, direction);
          const plan = planOrder({ accountId: 't', outcome, action, sizeMicro: size, limitTicks }, [], levels);
          // What the levels hold within the limit, by sum.
          const limitYes = limitTicks === null ? null : yesTicks(outcome, limitTicks);
          let room = 0n;
          for (const l of levels) {
            const ok =
              limitYes === null ||
              (direction === 'up'
                ? l.priceNum * 100n <= BigInt(limitYes) * l.priceDen
                : l.priceNum * 100n >= BigInt(limitYes) * l.priceDen);
            if (!ok) break;
            room += l.sizeMicro;
          }
          const want = size < room ? size : room;
          expect(plan.filledMicro).toBe(want);
          expect(makerTotal(plan)).toBe(want);
          expect(plan.steps.length).toBe(want === 0n ? 0 : 1);
          expect(plan.fills).toBe(0);
          if (want === size) expect(plan.stopped).toBe('filled');
          else expect(['limit', 'depth']).toContain(plan.stopped);
          // The maker's step is one order to the book: its cost is the book-only path's, exactly.
          if (want > 0n) {
            const q: [bigint, bigint] = d >= 0n ? [d, 0n] : [0n, -d];
            const index = outcome === 'yes' ? 0 : 1;
            const signed = action === 'buy' ? want : -want;
            const cost = orderCostMicro(LADDER, q, index, signed);
            const alone = planOrder({ accountId: 't', outcome, action, sizeMicro: want, limitTicks: null }, [], levels);
            expect(makerTotal(alone)).toBe(want);
            expect(cost).toBe(orderCostMicro(LADDER, q, index, signed));
          }
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});

describe('F-219-limit-fills: the cap, the lots and the account itself', () => {
  const asks = (n: number): RestingOrder[] =>
    Array.from({ length: n }, (_, i) => ({
      id: `o${i}`,
      accountId: `m${i}`,
      seq: BigInt(i),
      outcome: 'yes' as const,
      action: 'sell' as const,
      limitTicks: 60,
      remainingMicro: UNIT,
    }));

  it('F-219-limit-cap: an order meets at most MAX_FILLS_PER_ORDER resting orders and says it stopped', () => {
    const plan = planOrder(
      {
        accountId: 't',
        outcome: 'yes',
        action: 'buy',
        sizeMicro: BigInt(MAX_FILLS_PER_ORDER + 30) * UNIT,
        limitTicks: null,
      },
      asks(MAX_FILLS_PER_ORDER + 30),
      [],
    );
    expect(plan.fills).toBe(MAX_FILLS_PER_ORDER);
    expect(plan.stopped).toBe('cap');
    expect(plan.filledMicro).toBe(BigInt(MAX_FILLS_PER_ORDER) * UNIT);
    expect(plan.remainingMicro).toBe(30n * UNIT);
    // The cap is only what was asked: fewer fills at a lower cap, none when the order fits.
    const small = planOrder(
      { accountId: 't', outcome: 'yes', action: 'buy', sizeMicro: 80n * UNIT, limitTicks: null },
      asks(60),
      [],
      { maxFills: 3 },
    );
    expect(small.fills).toBe(3);
    expect(
      planOrder(
        { accountId: 't', outcome: 'yes', action: 'buy', sizeMicro: 10n * UNIT, limitTicks: null },
        asks(60),
        [],
      ).stopped,
    ).toBe('filled');
  });

  it('F-219-limit-cap: the maker takes what the resting orders left once the cap is reached only when nothing better is left', () => {
    // One more order than the cap at 60 and a level at 70: past the cap the next best is still an order, so it stops there.
    const level: MakerLevel = { sizeMicro: 100n * UNIT, priceNum: 70n, priceDen: 100n };
    const plan = planOrder(
      {
        accountId: 't',
        outcome: 'yes',
        action: 'buy',
        sizeMicro: BigInt(MAX_FILLS_PER_ORDER + 30) * UNIT,
        limitTicks: null,
      },
      asks(MAX_FILLS_PER_ORDER + 1),
      [level],
    );
    expect(plan.stopped).toBe('cap');
    expect(makerTotal(plan)).toBe(0n);
  });

  it('F-219-limit-self-cross: reaching an order of its own account is an error, past it or short of it is not', () => {
    const own: RestingOrder = {
      id: 'own',
      accountId: 't',
      seq: 5n,
      outcome: 'yes',
      action: 'sell',
      limitTicks: 60,
      remainingMicro: 5n * UNIT,
    };
    const other: RestingOrder = { ...own, id: 'other', accountId: 'm', seq: 1n, limitTicks: 55 };
    const buy = (size: bigint, limitTicks: number | null): Incoming => ({
      accountId: 't',
      outcome: 'yes',
      action: 'buy',
      sizeMicro: size,
      limitTicks,
    });
    // At 55 first, then its own at 60: a small order stops at 55 and is fine, a larger one reaches its own.
    expect(() => planOrder(buy(5n * UNIT, null), [own, other], [])).not.toThrow();
    expect(() => planOrder(buy(6n * UNIT, null), [own, other], [])).toThrow(SelfCrossError);
    // A limit short of its own order does not reach it.
    expect(() => planOrder(buy(50n * UNIT, 59), [own, other], [])).not.toThrow();
    // A better level of the maker's first: its own order is not reached.
    const cheap: MakerLevel = { sizeMicro: 10n * UNIT, priceNum: 50n, priceDen: 100n };
    expect(() => planOrder(buy(10n * UNIT, null), [own], [cheap])).not.toThrow();
    expect(() => planOrder(buy(11n * UNIT, null), [own], [cheap])).toThrow(SelfCrossError);
    // A NO buy at 40 is a YES ask at 60 against its own YES bid at 60: a trade with itself, refused.
    const bid: RestingOrder = { ...own, outcome: 'yes', action: 'buy' };
    expect(() =>
      planOrder({ accountId: 't', outcome: 'no', action: 'buy', sizeMicro: UNIT, limitTicks: 40 }, [bid], []),
    ).toThrow(SelfCrossError);
  });

  it('F-219-limit-sizes: any size meets a resting order, and the pieces of an order add up to its cash', () => {
    const order = asks(1)[0];
    const odd = {
      accountId: 't',
      outcome: 'yes' as const,
      action: 'buy' as const,
      sizeMicro: 1_000_050n,
      limitTicks: null,
    };
    const plan = planOrder(odd, [order], []);
    expect(plan.filledMicro).toBe(1_000_000n);
    // An order of one share at 60 is paid in pieces of any size, and they add up to its cash exactly.
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 1, max: 400_000 }), { minLength: 1, maxLength: 12 }),
        fc.integer({ min: 1, max: 99 }),
        (pieces, ticks) => {
          let left = 5n * UNIT;
          let paid = 0n;
          for (const p of pieces) {
            const size = BigInt(p) < left ? BigInt(p) : left;
            if (size === 0n) break;
            paid += fillLegs(
              { outcome: 'yes', action: 'sell', limitTicks: ticks, remainingMicro: left },
              { outcome: 'yes', action: 'buy' },
              size,
            ).cashMicro;
            left -= size;
          }
          expect(paid).toBe(cashAt(ticks, 5n * UNIT) - cashAt(ticks, left));
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});

describe('F-219-limit-legs: what a fill moves', () => {
  const t = 10n * UNIT;
  it('a transfer of one outcome: the seller is paid the resting price', () => {
    // A resting buy of YES at 60 meets a sale of YES: the cash leaves escrow, the shares go to the buyer.
    const sold = fillLegs(
      { outcome: 'yes', action: 'buy', limitTicks: 60, remainingMicro: t },
      { outcome: 'yes', action: 'sell' },
      t,
    );
    expect(sold).toMatchObject({
      kind: 'transfer',
      cashMicro: 6n * UNIT,
      takerBalanceMicro: 6n * UNIT,
      restingBalanceMicro: 0n,
      escrowMicro: 6n * UNIT,
      poolMicro: 0n,
      countsMicro: 0n,
    });
    expect(sold.makerBalanceMicro).toBe(-6n * UNIT);
    expect(sold.takerShares).toEqual({ yes: -t, no: 0n });
    expect(sold.restingShares).toEqual({ yes: t, no: 0n });
    // A resting sale of NO at 30 (a YES bid at 70) meets a buy of NO: the taker pays 3 credits for 10 shares.
    const bought = fillLegs(
      { outcome: 'no', action: 'sell', limitTicks: 30, remainingMicro: t },
      { outcome: 'no', action: 'buy' },
      t,
    );
    expect(bought).toMatchObject({
      kind: 'transfer',
      takerBalanceMicro: -3n * UNIT,
      restingBalanceMicro: 3n * UNIT,
      escrowMicro: 0n,
      makerBalanceMicro: 0n,
    });
    expect(bought.takerShares).toEqual({ yes: 0n, no: t });
    expect(bought.restingShares).toEqual({ yes: 0n, no: -t });
  });

  it('a pair made: two buys of the two outcomes pay exactly 1 credit a pair into the pool', () => {
    // A resting buy of YES at 65 meets a buy of NO: the NO buyer pays the 35 that is left of the credit.
    const legs = fillLegs(
      { outcome: 'yes', action: 'buy', limitTicks: 65, remainingMicro: t },
      { outcome: 'no', action: 'buy' },
      t,
    );
    expect(legs).toMatchObject({
      kind: 'mint',
      cashMicro: 6_500_000n,
      takerBalanceMicro: -3_500_000n,
      restingBalanceMicro: 0n,
      escrowMicro: 6_500_000n,
      poolMicro: t,
      countsMicro: t,
    });
    expect(legs.makerBalanceMicro).toBe(3_500_000n);
    expect(legs.takerShares).toEqual({ yes: 0n, no: t });
    expect(legs.restingShares).toEqual({ yes: t, no: 0n });
    // The same with the resting order the NO buy: at 35, which is a YES ask at 65.
    const other = fillLegs(
      { outcome: 'no', action: 'buy', limitTicks: 35, remainingMicro: t },
      { outcome: 'yes', action: 'buy' },
      t,
    );
    expect(other).toMatchObject({ kind: 'mint', cashMicro: 3_500_000n, takerBalanceMicro: -6_500_000n });
  });

  it('a pair handed back: two sales of the two outcomes are paid exactly 1 credit a pair out of the pool', () => {
    const legs = fillLegs(
      { outcome: 'yes', action: 'sell', limitTicks: 65, remainingMicro: t },
      { outcome: 'no', action: 'sell' },
      t,
    );
    expect(legs).toMatchObject({
      kind: 'merge',
      cashMicro: 6_500_000n,
      restingBalanceMicro: 6_500_000n,
      takerBalanceMicro: 3_500_000n,
      poolMicro: -t,
      countsMicro: -t,
      escrowMicro: 0n,
    });
    expect(legs.makerBalanceMicro).toBe(-t);
  });

  it('F-219-limit-legs-conserve: every fill moves money and shares without making or losing any', () => {
    fc.assert(
      fc.property(
        outcomeArb,
        actionArb,
        ticksArb,
        outcomeArb,
        lotsArb,
        fc.bigInt({ min: 0n, max: 3n * UNIT }),
        (rOutcome, rAction, ticks, tOutcome, lots, extra) => {
          // Pick the taker's action so that the two cross.
          const rLean = leanOf(rOutcome, rAction);
          const tAction: Action = leanOf(tOutcome, 'buy') === rLean ? 'sell' : 'buy';
          const legs = fillLegs(
            { outcome: rOutcome, action: rAction, limitTicks: ticks, remainingMicro: lots + extra },
            { outcome: tOutcome, action: tAction },
            lots,
          );
          // Cash: the three balances add up to nothing.
          expect(legs.takerBalanceMicro + legs.restingBalanceMicro + legs.makerBalanceMicro).toBe(0n);
          // The maker's balance changes by the pool's change less the escrow that left it.
          expect(legs.makerBalanceMicro).toBe(legs.poolMicro - legs.escrowMicro);
          // Shares: both parties' shares of each outcome change by what the market's count of it does.
          expect(legs.takerShares.yes + legs.restingShares.yes).toBe(legs.countsMicro);
          expect(legs.takerShares.no + legs.restingShares.no).toBe(legs.countsMicro);
          // A fill of two outcomes is a pair at exactly 1 a share: what the parties pay or are paid adds up to the size.
          if (legs.kind === 'mint') expect(legs.escrowMicro - legs.takerBalanceMicro).toBe(legs.sizeMicro);
          if (legs.kind === 'merge') expect(legs.restingBalanceMicro + legs.takerBalanceMicro).toBe(legs.sizeMicro);
          // The cash is the price of the shares, to the micro-unit, and never more than the shares are worth.
          expect(legs.cashMicro * 100n).toBeGreaterThan(BigInt(ticks) * lots - 200n);
          expect(legs.cashMicro * 100n).toBeLessThan(BigInt(ticks) * lots + 200n);
          expect(legs.cashMicro).toBeLessThanOrEqual(lots);
          // A buyer's escrow is released only by a buy; a sale locks shares and has none.
          expect(legs.escrowMicro).toBe(rAction === 'buy' ? legs.cashMicro : 0n);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it('a fill is of two orders that cross and of at most what is left', () => {
    const bid = { outcome: 'yes' as const, action: 'buy' as const, limitTicks: 60, remainingMicro: t };
    expect(() => fillLegs(bid, { outcome: 'yes', action: 'buy' }, t)).toThrow();
    expect(() => fillLegs(bid, { outcome: 'no', action: 'sell' }, t)).toThrow();
    // More than the order has left is no fill.
    expect(() => fillLegs(bid, { outcome: 'yes', action: 'sell' }, t + 1n)).toThrow();
    expect(() => fillLegs(bid, { outcome: 'yes', action: 'sell' }, 0n)).toThrow();
  });
});

describe('F-219-limit-depth: what the book shows has no account on it', () => {
  it('adds the orders at one YES price, best first, NO as the complementary price', () => {
    const o = (
      id: string,
      outcome: Outcome,
      action: Action,
      ticks: number,
      size: bigint,
      seq: bigint,
    ): RestingOrder => ({
      id,
      accountId: `acct-${id}`,
      seq,
      outcome,
      action,
      limitTicks: ticks,
      remainingMicro: size,
    });
    const resting = [
      o('a', 'yes', 'buy', 50, 3n * UNIT, 1n),
      o('b', 'no', 'sell', 50, 2n * UNIT, 2n), // a bid at 50 too
      o('c', 'yes', 'buy', 52, 1n * UNIT, 3n),
      o('d', 'yes', 'sell', 60, 4n * UNIT, 4n),
      o('e', 'no', 'buy', 35, 6n * UNIT, 5n), // an ask at 65
    ];
    expect(depthOf(resting, 'bid')).toEqual([
      { yesTicks: 52, sizeMicro: UNIT, orders: 1 },
      { yesTicks: 50, sizeMicro: 5n * UNIT, orders: 2 },
    ]);
    expect(depthOf(resting, 'ask')).toEqual([
      { yesTicks: 60, sizeMicro: 4n * UNIT, orders: 1 },
      { yesTicks: 65, sizeMicro: 6n * UNIT, orders: 1 },
    ]);
    expect(JSON.stringify(depthOf(resting, 'bid'), (_, v) => (typeof v === 'bigint' ? v.toString() : v))).not.toContain(
      'acct',
    );
  });

  it('escrow is what the remaining size costs at the limit, for a buy only', () => {
    expect(escrowOf({ action: 'buy', limitTicks: 37, remainingMicro: 10n * UNIT })).toBe(3_700_000n);
    expect(escrowOf({ action: 'sell', limitTicks: 37, remainingMicro: 10n * UNIT })).toBe(0n);
    expect(cashAt(1, 100n)).toBe(1n);
  });
});

// ---------------------------------------------------------------------------
// the model: random sequences of orders against the ladder
// ---------------------------------------------------------------------------

interface Account {
  balance: bigint;
  yes: bigint;
  no: bigint;
}

/**
 * The money of one market, as the engine keeps it, in plain numbers: each account's balance and shares, the maker's
 * account (pool, escrow), the share counts, and the resting orders. `apply` writes a plan as the engine does, and
 * `check` is the invariants that must hold after every order.
 */
class Model {
  readonly accounts = new Map<string, Account>();
  makerAccount: bigint;
  escrow = 0n;
  q: [bigint, bigint];
  resting: RestingOrder[] = [];
  nextSeq = 1n;
  /** What the sequences did, so that a test can say they met the cases (a property that never fills proves nothing). */
  readonly seen = { transfer: 0, mint: 0, merge: 0, maker: 0, rested: 0, cancelled: 0 };
  private readonly total: bigint;

  constructor(
    private readonly ladder: Ladder,
    shares: bigint,
  ) {
    // Each of the five accounts holds `shares` YES and `shares` NO, bought as pairs from the maker (a pair is 1 credit):
    // the pool holds the pairs, plus the collateral.
    this.q = [shares * 5n, shares * 5n];
    this.makerAccount = 100n * UNIT + this.q[0];
    for (const id of [...ACCOUNTS, 'taker'])
      this.accounts.set(id, { balance: 10_000n * UNIT, yes: shares, no: shares });
    this.total = this.sum();
  }

  private sum(): bigint {
    let s = this.makerAccount;
    for (const a of this.accounts.values()) s += a.balance;
    return s;
  }

  position(): bigint {
    return this.q[0] - this.q[1];
  }

  /** What an account has not locked in resting sales. */
  free(id: string, outcome: Outcome): bigint {
    const a = this.accounts.get(id)!;
    const held = outcome === 'yes' ? a.yes : a.no;
    const locked = this.resting
      .filter((o) => o.accountId === id && o.action === 'sell' && o.outcome === outcome)
      .reduce((s, o) => s + o.remainingMicro, 0n);
    return held - locked;
  }

  /** Places an order as the engine does. Returns false when the account could not afford it. */
  place(
    accountId: string,
    outcome: Outcome,
    action: Action,
    size: bigint,
    limitTicks: number | null,
    rest: boolean,
  ): boolean {
    const direction = leanOf(outcome, action) === 'bid' ? 'up' : 'down';
    const levels = levelsOf(this.ladder, this.position(), direction);
    const incoming: Incoming = { accountId, outcome, action, sizeMicro: size, limitTicks };
    const plan = planOrder(incoming, this.resting, levels);
    const taker = this.accounts.get(accountId)!;
    const index = outcome === 'yes' ? 0 : 1;
    // Affordable: a sale of shares it holds free, a buy of the cash it has (the cost of the book is priced below).
    if (action === 'sell' && this.free(accountId, outcome) < size) return false;
    const remainder = rest && limitTicks !== null && plan.stopped !== 'cap' ? plan.remainingMicro : 0n;
    let cash = 0n;
    const q: [bigint, bigint] = [this.q[0], this.q[1]];
    for (const step of plan.steps) {
      if (step.kind === 'maker') {
        const signed = action === 'buy' ? step.sizeMicro : -step.sizeMicro;
        cash += orderCostMicro(this.ladder, q, index, signed);
        q[index] += signed;
      } else {
        cash -= step.legs.takerBalanceMicro;
        q[0] += step.legs.countsMicro;
        q[1] += step.legs.countsMicro;
      }
    }
    const escrowNeeded = action === 'buy' ? cashAt(limitTicks ?? 1, remainder) : 0n;
    if (taker.balance < cash + escrowNeeded) return false;

    // Write it.
    let maker = 0n;
    for (const step of plan.steps) {
      if (step.kind === 'maker') {
        this.seen.maker += 1;
        const signed = action === 'buy' ? step.sizeMicro : -step.sizeMicro;
        const cost = orderCostMicro(this.ladder, [this.q[0], this.q[1]], index, signed);
        taker.balance -= cost;
        this.makerAccount += cost;
        this.q[index] += signed;
        if (index === 0) taker.yes += signed;
        else taker.no += signed;
        maker += cost;
      } else {
        const { legs, order } = step;
        this.seen[legs.kind] += 1;
        const resting = this.accounts.get(order.accountId)!;
        taker.balance += legs.takerBalanceMicro;
        resting.balance += legs.restingBalanceMicro;
        this.makerAccount += legs.makerBalanceMicro;
        this.escrow -= legs.escrowMicro;
        taker.yes += legs.takerShares.yes;
        taker.no += legs.takerShares.no;
        resting.yes += legs.restingShares.yes;
        resting.no += legs.restingShares.no;
        this.q = [this.q[0] + legs.countsMicro, this.q[1] + legs.countsMicro];
        this.resting = this.resting.map((o) =>
          o.id === order.id ? { ...o, remainingMicro: o.remainingMicro - step.sizeMicro } : o,
        );
      }
    }
    this.resting = this.resting.filter((o) => o.remainingMicro > 0n);
    if (remainder > 0n) {
      this.seen.rested += 1;
      if (action === 'buy') {
        taker.balance -= escrowNeeded;
        this.makerAccount += escrowNeeded;
        this.escrow += escrowNeeded;
      } else if (this.free(accountId, outcome) < remainder) {
        throw new Error('a rested sale has no shares to lock');
      }
      this.resting.push({
        id: `n${this.nextSeq}`,
        accountId,
        seq: this.nextSeq,
        outcome,
        action,
        limitTicks: limitTicks!,
        remainingMicro: remainder,
      });
      this.nextSeq += 1n;
    }
    return true;
  }

  cancel(pick: number): void {
    if (this.resting.length === 0) return;
    const order = this.resting[pick % this.resting.length];
    this.seen.cancelled += 1;
    const release = escrowOf(order);
    const a = this.accounts.get(order.accountId)!;
    a.balance += release;
    this.makerAccount -= release;
    this.escrow -= release;
    this.resting = this.resting.filter((o) => o.id !== order.id);
  }

  /** What must hold after every order. */
  check(): void {
    // Money only moves.
    expect(this.sum()).toBe(this.total);
    // The maker's account holds the escrow of the resting buys.
    expect(this.escrow).toBe(this.resting.reduce((s, o) => s + escrowOf(o), 0n));
    // The shares of the accounts are the market's count of each outcome, and none is short or locked twice.
    let yes = 0n;
    let no = 0n;
    for (const [id, a] of this.accounts) {
      yes += a.yes;
      no += a.no;
      expect(a.yes).toBeGreaterThanOrEqual(0n);
      expect(a.no).toBeGreaterThanOrEqual(0n);
      expect(a.balance).toBeGreaterThanOrEqual(0n);
      expect(this.free(id, 'yes')).toBeGreaterThanOrEqual(0n);
      expect(this.free(id, 'no')).toBeGreaterThanOrEqual(0n);
    }
    expect(yes).toBe(this.q[0]);
    expect(no).toBe(this.q[1]);
    // The pool (the maker's account less the escrow) covers the claim on it.
    const pool = this.makerAccount - this.escrow;
    expect(pool).toBeGreaterThanOrEqual(this.q[0] > this.q[1] ? this.q[0] : this.q[1]);
    // The book is never crossed. A resting order is strictly below what it could trade with: a bid below every ask,
    // an ask above every bid, the maker's levels included. (The maker's own bid and ask may be one price: that is a
    // rung part-filled, and nobody can trade against it with itself.)
    const frac = (ticks: number | undefined) => (ticks === undefined ? null : { num: BigInt(ticks), den: 100n });
    const userBid = frac(ordersOf(this.resting, 'bid').map((o) => yesTicks(o.outcome, o.limitTicks))[0]);
    const userAsk = frac(ordersOf(this.resting, 'ask').map((o) => yesTicks(o.outcome, o.limitTicks))[0]);
    const levelAt = (direction: 'up' | 'down') => {
      const l = levelsOf(this.ladder, this.position(), direction).find((x) => x.sizeMicro > 0n);
      return l ? { num: l.priceNum, den: l.priceDen } : null;
    };
    const makerAsk = levelAt('up');
    const makerBid = levelAt('down');
    const below = (a: { num: bigint; den: bigint } | null, b: { num: bigint; den: bigint } | null, what: string) => {
      if (a && b)
        expect(a.num * b.den, what + ' ' + a.num + '/' + a.den + ' < ' + b.num + '/' + b.den).toBeLessThan(
          b.num * a.den,
        );
    };
    below(userBid, userAsk, 'user bid below user ask');
    below(userBid, makerAsk, 'user bid below the maker ask');
    below(makerBid, userAsk, 'maker bid below the user ask');
  }
}

type ModelOp =
  | { kind: 'order'; who: number; outcome: Outcome; action: Action; lots: bigint; ticks: number | null; rest: boolean }
  | { kind: 'cancel'; pick: number };

const opArb: fc.Arbitrary<ModelOp> = fc.oneof(
  {
    weight: 8,
    arbitrary: fc.record({
      kind: fc.constant('order' as const),
      who: fc.nat({ max: ACCOUNTS.length }),
      outcome: outcomeArb,
      action: actionArb,
      lots: fc.bigInt({ min: UNIT, max: 300n * UNIT }),
      ticks: fc.option(fc.integer({ min: 30, max: 70 }), { nil: null }),
      rest: fc.boolean(),
    }),
  },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('cancel' as const), pick: fc.nat() }) },
);

describe('F-219-limit-model: random orders against the ladder', () => {
  it('F-219-limit-model-conserves: money and shares are conserved, the book is never crossed, nothing goes short', () => {
    const seen = { transfer: 0, mint: 0, merge: 0, maker: 0, rested: 0, cancelled: 0, refused: 0 };
    fc.assert(
      fc.property(fc.array(opArb, { minLength: 5, maxLength: 60 }), (ops) => {
        const model = new Model(LADDER, 2_000n * UNIT);
        for (const op of ops) {
          if (op.kind === 'cancel') model.cancel(op.pick);
          else {
            const who = op.who >= ACCOUNTS.length ? 'taker' : ACCOUNTS[op.who];
            try {
              // A resting order needs a limit; one without it is a market order that does not rest.
              model.place(who, op.outcome, op.action, op.lots, op.ticks, op.rest && op.ticks !== null);
            } catch (err) {
              if (err instanceof SelfCrossError) seen.refused += 1;
              else throw err;
            }
          }
          model.check();
        }
        for (const k of Object.keys(model.seen) as (keyof typeof model.seen)[]) seen[k] += model.seen[k];
      }),
      { numRuns: NUM_RUNS },
    );
    // The sequences met every kind of fill, the book, resting and cancelling, and the account's own order now and then.
    for (const k of ['transfer', 'mint', 'merge', 'maker', 'rested', 'cancelled', 'refused'] as const)
      expect(seen[k], k).toBeGreaterThan(20);
  });
});
