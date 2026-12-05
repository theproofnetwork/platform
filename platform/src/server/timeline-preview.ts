import { and, eq, inArray } from 'drizzle-orm';
import { getDb } from '@/db';
import { accounts, markets, positions } from '@/db/schema';
import { tradeFeeMicro } from '@/lib/fee';
import { sharesBetween } from '@/lib/lmsr-curve';
import { cashAt, TICKS_PER_CREDIT } from '@/lib/matching';
import { heldAfter, otherSide, redeemedBy, type Held, type Side } from '@/lib/redeem';
import { fitTicket, type TimelinePreview } from '@/lib/timeline-ticket';
import { heldOf, readBoard, requireTradable, requireUndecided } from './engine-core';
import { EngineError } from './errors';
import type { Executor } from './ledger';
import { bookDepth, requireWhole, restZeroCostCross, walkBook, MIN_REST_MICRO, type BookOrder } from './limit-orders';
import { lockedSharesOf, openOrdersOf } from './resting-orders';
import { getTradeFeeBps } from './settings';

export type PreviewRequest =
  | { kind: 'belief'; belief: number; capMicro?: bigint }
  | { kind: 'market'; outcome: Side; sharesMicro: bigint }
  | { kind: 'limit'; outcome: Side; side: 'buy' | 'sell'; sharesMicro: bigint; limitLevel: number };

const MAX_SHARES = BigInt(Number.MAX_SAFE_INTEGER);
const NOBODY = '00000000-0000-0000-0000-000000000000';
const empty: Held = { yes: 0n, no: 0n };

async function readTimelineMarket(tx: Executor, marketId: string, accountId: string | null) {
  const [market] = await tx.select().from(markets).where(eq(markets.id, marketId));
  if (!market) throw new EngineError('not_found', `no market ${marketId}`);
  requireTradable(market, new Date());
  await requireUndecided(tx, market);
  const board = await readBoard(tx, market);
  const feeBps = await getTradeFeeBps(tx);
  const book = !!board.maker.levels;
  const open = book ? await openOrdersOf(tx, marketId) : [];
  const [account] = accountId ? await tx.select().from(accounts).where(eq(accounts.id, accountId)) : [];
  const held = accountId
    ? heldOf(
        board,
        await tx
          .select({ outcomeId: positions.outcomeId, sharesMicro: positions.sharesMicro })
          .from(positions)
          .where(
            and(
              eq(positions.accountId, accountId),
              inArray(
                positions.outcomeId,
                board.rows.map((row) => row.id),
              ),
            ),
          ),
      )
    : empty;
  const locked = accountId ? lockedSharesOf(open, accountId) : empty;
  const free = { yes: held.yes - locked.yes, no: held.no - locked.no };
  return { market, board, feeBps, book, open, account, held, free };
}

const readOnly = { isolationLevel: 'repeatable read', accessMode: 'read only' } as const;

export function timelineSnapshot(marketId: string, accountId: string | null) {
  return getDb().transaction(async (tx) => {
    const { market, board, feeBps, book, open, account, held, free } = await readTimelineMarket(
      tx,
      marketId,
      accountId,
    );
    return {
      marketPrice: board.maker.yesPrice(board.state),
      b: market.b,
      outstanding: heldOf(
        board,
        board.rows.map((row) => ({ outcomeId: row.id, sharesMicro: row.sharesMicro })),
      ),
      feeBps,
      balanceMicro: account?.balanceMicro ?? null,
      held: account ? held : null,
      free: account ? free : null,
      book: book ? bookDepth(board, open, market.id, accountId) : null,
    };
  }, readOnly);
}

/** A read-only, consistent snapshot. The books and balances can then change before an independently confirmed order. */
export function previewTimelineOrder(marketId: string, accountId: string | null, request: PreviewRequest) {
  return getDb().transaction(async (tx): Promise<TimelinePreview> => {
    const { market, board, feeBps, book, open, account, held, free } = await readTimelineMarket(
      tx,
      marketId,
      accountId,
    );
    if (!book && request.kind === 'limit') {
      throw new EngineError('limit_orders_unsupported', 'This market has no order book.');
    }
    const balance = account?.balanceMicro;
    const marketPrice = board.maker.yesPrice(board.state);
    let outcome = request.kind === 'belief' ? (request.belief >= marketPrice ? 'yes' : 'no') : request.outcome;
    const side: 'buy' | 'sell' =
      request.kind === 'limit' ? request.side : request.kind === 'market' && request.sharesMicro < 0n ? 'sell' : 'buy';
    let wanted = request.kind === 'belief' ? 0n : request.sharesMicro < 0n ? -request.sharesMicro : request.sharesMicro;
    let limitTicks = request.kind === 'limit' ? request.limitLevel : null;
    const limitedBy: TimelinePreview['limitedBy'] = [];
    const walk = (order: BookOrder) => walkBook(board, open, accountId ?? NOBODY, order);
    const orderFor = (sizeMicro: bigint): BookOrder => ({ outcome, action: side, sizeMicro, limitTicks });
    const opposite = (belief: number) => (outcome === 'yes' ? belief : 1 - belief);
    const targetTicks = (belief: number) => Math.floor(opposite(belief) * TICKS_PER_CREDIT + 1e-10);

    if (request.kind === 'belief') {
      if (book) {
        // The reference can move independently of the touch. Plan against actual prices on both sides.
        for (const candidate of [outcome, otherSide(outcome)]) {
          outcome = candidate;
          limitTicks = targetTicks(request.belief);
          if (limitTicks < 1) continue;
          const plan = walk(orderFor(MAX_SHARES)).plan;
          if (plan.filledMicro === 0n) continue;
          wanted = plan.filledMicro;
          if (plan.stopped !== 'limit' && plan.remainingMicro > 0n) limitedBy.push('depth');
          break;
        }
      } else {
        const estimate = sharesBetween(marketPrice, request.belief, outcome, market.b);
        wanted = BigInt(Math.floor(Math.max(0, Math.min(Number(MAX_SHARES), estimate))));
      }
    }
    const sign = side === 'buy' ? 1n : -1n;
    function price(size: bigint) {
      let filled = size;
      let cost = 0n;
      if (size > 0n) {
        if (book) {
          const order = orderFor(size);
          let matched = walk(order);
          if (request.kind === 'limit') matched = restZeroCostCross(matched, size);
          if (request.kind === 'market') requireWhole(board, matched, order);
          if (matched.plan.stopped === 'cap')
            throw new EngineError('too_many_fills', 'Choose fewer shares for this order.');
          filled = matched.plan.filledMicro;
          cost = matched.costMicro;
        } else {
          cost = board.maker.quote(board.state, outcome === 'yes' ? 0 : 1, sign * size).costMicro;
        }
      }
      const resting = request.kind === 'limit' ? size - filled : 0n;
      const fee = tradeFeeMicro(sign * filled, cost, feeBps);
      const escrow = side === 'buy' && resting > 0n ? cashAt(limitTicks!, resting) : 0n;
      const unlocked = side === 'sell' ? { ...free, [outcome]: free[outcome] - resting } : free;
      const pairs = filled > 0n && account ? redeemedBy(unlocked, outcome, sign * filled) : 0n;
      return { filled, resting, cost, fee, escrow, pairs, total: cost + fee };
    }
    let priced = price(wanted);
    if (request.kind === 'belief' && wanted > 0n) {
      const cap = request.capMicro;
      const bindsCap = cap !== undefined && priced.total > cap;
      const bindsBalance = balance !== undefined && priced.total - priced.pairs > balance;
      if (bindsCap || bindsBalance) {
        if (bindsCap) limitedBy.push('cap');
        if (bindsBalance) limitedBy.push('balance');
        wanted = fitTicket(wanted, (size) => {
          const q = price(size);
          return (cap === undefined || q.total <= cap) && (balance === undefined || q.total - q.pairs <= balance);
        });
        priced = price(wanted);
      }
    }
    let blocked: TimelinePreview['blocked'] = null;
    if (side === 'sell' && wanted > free[outcome] && account) blocked = 'shares';
    else if (balance !== undefined && priced.total + priced.escrow - priced.pairs > balance) blocked = 'balance';
    else if ((priced.filled > 0n && priced.cost === 0n) || (priced.resting > 0n && priced.resting < MIN_REST_MICRO))
      blocked = 'minimum';
    const after = heldAfter(held, outcome, sign * priced.filled);
    return {
      outcome,
      side,
      sharesMicro: wanted.toString(),
      filledMicro: priced.filled.toString(),
      restingMicro: priced.resting.toString(),
      costMicro: priced.cost.toString(),
      feeMicro: priced.fee.toString(),
      escrowMicro: priced.escrow.toString(),
      redeemedPairsMicro: priced.pairs.toString(),
      positionAfter: account
        ? { yes: (after.yes - priced.pairs).toString(), no: (after.no - priced.pairs).toString() }
        : null,
      limitedBy,
      blocked,
    };
  }, readOnly);
}
