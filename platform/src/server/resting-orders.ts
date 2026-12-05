import { and, asc, eq, getTableColumns, sql } from 'drizzle-orm';
import { accounts, restingOrders, type Market, type RestingOrder as RestingRow } from '@/db/schema';
import type { RestingOrder } from '@/lib/matching';
import { credit, type Db, type Executor } from './ledger';

/**
 * The resting orders of a market, read and closed (issue #219, `lib/matching.ts`, `MONEY.md`). The rules of matching
 * are in `lib/matching.ts` and the writes of a fill and a placement in `limit-orders.ts`; this is the part that
 * both of them and the end of a market need, without the engine: what rests, what an account has locked, and how
 * every order that is left is closed when its market resolves or is voided.
 *
 * Money held for an order is the market maker's: a buy's escrow sits in the maker's account, counted apart
 * (`openEscrowMicro`), and a sell locks shares in its own account's position (`lockedSharesOf`). Neither is a store
 * of its own: the escrow is part of the maker's balance, the locked shares part of the position.
 */

export type { RestingRow };

/**
 * Cancels every open limit order of an account that may no longer trade (banned, asked to be deleted, made an admin),
 * in every market, each buy's funds on hold given back (#219 review). Loaded when called: `limit-orders.ts` imports
 * much of the engine, and the account modules that call this are imported by it.
 */
export async function cancelOrdersOfBarred(accountId: string, database: Db): Promise<string[]> {
  const { cancelAllLimitOrders } = await import('./limit-orders');
  return cancelAllLimitOrders(accountId, null, database);
}

/** A resting row as `lib/matching.ts` reads it. */
export function matchView(row: RestingRow): RestingOrder {
  return {
    id: row.id,
    accountId: row.accountId,
    seq: row.seq,
    outcome: row.outcome,
    action: row.side,
    limitTicks: row.limitTicks,
    remainingMicro: row.remainingMicro,
  };
}

/**
 * A market's open orders that can trade, oldest first. Read under the market's lock: nothing else writes them. An
 * order whose owner may not trade (banned, deleted or asked to be, or official) is left out (#219 review): its orders
 * are cancelled when that happens (`cancelOrdersOfBarred`), and this is the second guard, so no order meets one.
 */
export async function openOrdersOf(ex: Executor, marketId: string): Promise<RestingRow[]> {
  return ex
    .select(getTableColumns(restingOrders))
    .from(restingOrders)
    .innerJoin(accounts, eq(accounts.id, restingOrders.accountId))
    .where(
      and(
        eq(restingOrders.marketId, marketId),
        eq(restingOrders.status, 'open'),
        sql`${accounts.bannedAt} is null and ${accounts.deletedAt} is null and ${accounts.deletionRequestedAt} is null
          and not ${accounts.isAdmin} and not ${accounts.isPlatform}`,
      ),
    )
    .orderBy(asc(restingOrders.seq));
}

/** The accounts with an order open in a market, in id order: to lock before the orders are closed. */
export async function ownersOfOpen(ex: Executor, marketId: string): Promise<string[]> {
  const rows = await ex
    .selectDistinct({ accountId: restingOrders.accountId })
    .from(restingOrders)
    .where(and(eq(restingOrders.marketId, marketId), eq(restingOrders.status, 'open')))
    .orderBy(asc(restingOrders.accountId));
  return rows.map((r) => r.accountId);
}

/** The cash held for a market's open buys: in its maker's account, on top of the pool and the fee pot. */
export async function openEscrowMicro(ex: Executor, marketId: string): Promise<bigint> {
  const [row] = await ex
    .select({ total: sql<string>`coalesce(sum(${restingOrders.escrowMicro}), 0)` })
    .from(restingOrders)
    .where(and(eq(restingOrders.marketId, marketId), eq(restingOrders.status, 'open')));
  return BigInt(row?.total ?? '0');
}

/**
 * The shares an account has locked in the open sales of a market, by outcome. They stay in its position and count
 * in the market's share vector; they are not for sale, for a redeem, or for another order until the order closes.
 */
export function lockedSharesOf(open: readonly RestingRow[], accountId: string): { yes: bigint; no: bigint } {
  let yes = 0n;
  let no = 0n;
  for (const row of open) {
    if (row.accountId !== accountId || row.side !== 'sell') continue;
    if (row.outcome === 'yes') yes += row.remainingMicro;
    else no += row.remainingMicro;
  }
  return { yes, no };
}

/**
 * Closes every open order of a market because it has ended (issue #219): a resolution or a void gives the money back
 * before it pays anything, so that what the maker holds is the pool and the fee pot, and nothing of anyone else's.
 * The accounts (the owners, the maker) are locked by the caller, in id order with every other account the
 * transaction locks. Each owner is paid back its escrow, one pair of `escrow` ledger rows an account. A sale's locked
 * shares need no write: they were never taken out of the position. Returns how many it closed.
 */
export async function cancelAllOpen(
  tx: Executor,
  market: Pick<Market, 'id' | 'makerAccountId'>,
  reason: 'resolved' | 'voided',
): Promise<number> {
  const open = await tx
    .select()
    .from(restingOrders)
    .where(and(eq(restingOrders.marketId, market.id), eq(restingOrders.status, 'open')));
  if (open.length === 0) return 0;
  const owed = new Map<string, bigint>();
  for (const row of open) owed.set(row.accountId, (owed.get(row.accountId) ?? 0n) + row.escrowMicro);
  for (const [accountId, micro] of [...owed].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (micro === 0n) continue;
    await credit(tx, market.makerAccountId, -micro, 'escrow', { marketId: market.id });
    await credit(tx, accountId, micro, 'escrow', { marketId: market.id });
  }
  await tx
    .update(restingOrders)
    .set({ status: 'cancelled', closedFor: reason, closedAt: sql`clock_timestamp()`, escrowMicro: 0n })
    .where(and(eq(restingOrders.marketId, market.id), eq(restingOrders.status, 'open')));
  return open.length;
}

/** The cash an account has held for its open buys, over every market. */
export async function heldEscrowMicro(ex: Executor, accountId: string): Promise<bigint> {
  const [row] = await ex
    .select({ total: sql<string>`coalesce(sum(${restingOrders.escrowMicro}), 0)` })
    .from(restingOrders)
    .where(and(eq(restingOrders.accountId, accountId), eq(restingOrders.status, 'open')));
  return BigInt(row?.total ?? '0');
}

/** The cash each account has held for its open buys in a market, by account: to count with its balance when a void takes back gains. */
export async function escrowByAccount(ex: Executor, marketId: string): Promise<Map<string, bigint>> {
  const rows = await ex
    .select({ accountId: restingOrders.accountId, total: sql<string>`sum(${restingOrders.escrowMicro})` })
    .from(restingOrders)
    .where(and(eq(restingOrders.marketId, marketId), eq(restingOrders.status, 'open')))
    .groupBy(restingOrders.accountId);
  return new Map(rows.map((r) => [r.accountId, BigInt(r.total)]));
}
