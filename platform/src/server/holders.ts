import { and, asc, eq, gt, inArray, sql } from 'drizzle-orm';
import { getDb } from '@/db';
import { accounts, markets, orders, outcomes, positions } from '@/db/schema';
import { userPath } from '@/lib/paths';
import { coarseNearestMicro } from '@/lib/stake';
import { officialAccount } from './admins';
import type { Db } from './ledger';
import { pageUrl } from './site';
import { marketPhase } from './views';

/**
 * Who holds a market, and after it resolves what each account made in it (issue #217). It only reads: no balance,
 * ledger row or position is written here.
 *
 * ## What is public, and why this adds nothing
 *
 * Every account has a public profile, and `GET /accounts/{handle}/positions` already gives anyone each trader's exact
 * shares in every market, resolved ones included (#47, #262). A holders list is those positions seen from the market
 * instead of from the trader, so it shows exact shares too (the owner's comment on #217), and nobody can opt out of
 * it any more than out of the ranking. The tape stays anonymous: this lists accounts, never fills or their times.
 *
 * ## What it shows
 *
 * - While the market trades or waits for a verdict, each account that holds shares, and on which side: the engine's
 *   `positions`.
 * - Once it is resolved, the engine has zeroed `positions`, so what each account held when it resolved is summed from
 *   its orders less the pairs they closed (#218), as a profile does (`views.profilePositions`). Every account that traded in it is listed, also one
 *   that sold out before: its profit is part of what the market maker lost.
 * - A voided market lists nobody: every order was reversed (`engine.voidMarket`).
 *
 * ## Profit
 *
 * `profit = what its winning shares paid - what its orders cost` (sales count as negative cost), the same figure the
 * ranking's `realised` adds up over markets (`views.ranking`, #356). No new maths: for an LMSR it is the account's
 * contribution to the winning outcome's price, `b * (ln p' - ln p)` summed over its orders (#217), so summed over
 * every account it is what the market maker lost,
 *
 *     sum(profit) = q_win - (C(q) - C(0)) = b * ln(2 * p_final)
 *
 * where `p_final` is the winning outcome's last price, up to the sub-micro-unit rounding of each order's cost
 * (`costToMicro` rounds every order up, in the market maker's favour, so the sum is at most `b * ln(2 * p_final)` and
 * less by under one micro-unit per order). In integers it is exact: `sum(profit) = collateral - what the creator
 * got back`, because the maker's balance is the collateral plus what every order cost minus what the winning shares
 * were paid (`engine.resolve`). `tests/integration/holders.test.ts` checks both.
 *
 * `marketHolders` returns the profit exact. The API shows it to two significant figures ({@link presentHolders}), as
 * the ranking shows `realised`: the profile never gives a trader's cost basis, and an exact profit next to exact
 * shares would give it for this market.
 */

export interface Holder {
  accountId: string;
  handle: string;
  displayName: string;
  isBot: boolean;
  /** The platform's own account or an admin's: the official tick. */
  official: boolean;
  /**
   * What it holds on each side, in the market's order (yes, no). While the market trades, only sides with shares;
   * once it is resolved, what it held when it resolved. Empty for an account that had sold out.
   */
  positions: { outcome: 'yes' | 'no'; sharesMicro: bigint }[];
  /** Exact, once the market is resolved: what its winning shares paid minus what its orders cost. `null` before. */
  profitMicro: bigint | null;
}

export interface MarketHolders {
  status: ReturnType<typeof marketPhase>;
  resolvedOutcome: 'yes' | 'no' | null;
  /** Resolved: the most profit first, then by handle. Otherwise the most shares first (both sides added), then by handle. */
  holders: Holder[];
}

const byHandle = (a: Holder, b: Holder) => (a.handle < b.handle ? -1 : a.handle > b.handle ? 1 : 0);

/** A market's holders, all of them, profit exact; `null` when there is no such market. */
export async function marketHolders(marketId: string, database: Db = getDb()): Promise<MarketHolders | null> {
  const [market] = await database.select().from(markets).where(eq(markets.id, marketId));
  if (!market) return null;
  const status = marketPhase(market);
  const board = await database
    .select()
    .from(outcomes)
    .where(eq(outcomes.marketId, marketId))
    .orderBy(asc(outcomes.ordinal));
  const label = new Map(board.map((o) => [o.id, o.label as 'yes' | 'no']));
  const resolvedOutcome = market.resolvedOutcomeId ? (label.get(market.resolvedOutcomeId) ?? null) : null;
  // Nobody holds a voided market: its orders were reversed.
  if (status === 'voided') return { status, resolvedOutcome, holders: [] };

  const who = {
    accountId: accounts.id,
    handle: accounts.handle,
    displayName: accounts.displayName,
    isBot: accounts.isBot,
    official: officialAccount,
  };
  const holders = new Map<string, Holder>();
  const holderOf = (r: {
    accountId: string;
    handle: string;
    displayName: string;
    isBot: boolean;
    official: boolean;
  }) => {
    let holder = holders.get(r.accountId);
    if (!holder) {
      holder = {
        accountId: r.accountId,
        handle: r.handle,
        displayName: r.displayName,
        isBot: r.isBot,
        official: r.official,
        positions: [],
        profitMicro: null,
      };
      holders.set(r.accountId, holder);
    }
    return holder;
  };

  if (status !== 'resolved') {
    const held = await database
      .select({ ...who, outcomeId: positions.outcomeId, sharesMicro: positions.sharesMicro })
      .from(positions)
      .innerJoin(accounts, eq(accounts.id, positions.accountId))
      .where(
        and(
          inArray(
            positions.outcomeId,
            board.map((o) => o.id),
          ),
          gt(positions.sharesMicro, 0n),
        ),
      );
    for (const r of held) holderOf(r).positions.push({ outcome: label.get(r.outcomeId)!, sharesMicro: r.sharesMicro });
  } else {
    const shares = sql<string>`sum(${orders.sharesMicro})`;
    const cost = sql<string>`sum(${orders.costMicro})`;
    const redeemed = sql<string>`sum(${orders.redeemedMicro})`;
    const traded = await database
      .select({ ...who, outcomeId: orders.outcomeId, shares, cost, redeemed })
      .from(orders)
      .innerJoin(accounts, eq(accounts.id, orders.accountId))
      .where(eq(orders.marketId, marketId))
      .groupBy(accounts.id, orders.outcomeId);
    // A pair the account closed (#218) took one share off each side, whichever side the order that closed it bought.
    const closed = new Map<string, bigint>();
    for (const r of traded) closed.set(r.accountId, (closed.get(r.accountId) ?? 0n) + BigInt(r.redeemed));
    for (const r of traded) {
      const holder = holderOf(r);
      const boughtMicro = BigInt(r.shares);
      const sharesMicro = boughtMicro - (closed.get(r.accountId) ?? 0n);
      if (sharesMicro > 0n) holder.positions.push({ outcome: label.get(r.outcomeId)!, sharesMicro });
      // A winning share paid one unit, as `engine.resolve` credits it, and a closed pair paid one when it was closed,
      // so the winning side's shares bought, closed ones included, are what was paid; the same as the ranking's `realised`.
      const paid = r.outcomeId === market.resolvedOutcomeId ? boughtMicro : 0n;
      holder.profitMicro = (holder.profitMicro ?? 0n) + paid - BigInt(r.cost);
    }
  }

  const list = [...holders.values()];
  for (const h of list) h.positions.sort((a, b) => (a.outcome === b.outcome ? 0 : a.outcome === 'yes' ? -1 : 1));
  if (status === 'resolved') {
    list.sort((a, b) => {
      const x = a.profitMicro ?? 0n;
      const y = b.profitMicro ?? 0n;
      return x === y ? byHandle(a, b) : x > y ? -1 : 1;
    });
  } else {
    const total = (h: Holder) => h.positions.reduce((s, p) => s + p.sharesMicro, 0n);
    list.sort((a, b) => {
      const x = total(a);
      const y = total(b);
      return x === y ? byHandle(a, b) : x > y ? -1 : 1;
    });
  }
  return { status, resolvedOutcome, holders: list };
}

/**
 * What `GET /markets/{id}/holders` returns: the first `limit` holders, with `total` how many there are, and the profit to two
 * significant figures (`coarseNearestMicro`, as the ranking's `realised`).
 */
export function presentHolders(h: MarketHolders, limit: number) {
  return {
    status: h.status,
    resolvedOutcome: h.resolvedOutcome,
    total: h.holders.length,
    items: h.holders.slice(0, limit).map((holder) => ({
      handle: holder.handle,
      displayName: holder.displayName,
      isBot: holder.isBot,
      official: holder.official,
      url: pageUrl(userPath(holder.handle)),
      positions: holder.positions,
      profitMicro: holder.profitMicro === null ? null : coarseNearestMicro(holder.profitMicro),
    })),
  };
}
