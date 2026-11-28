import { asc, eq, inArray, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as schema from '@/db/schema';
import { accounts, ledgerEntries, type Account } from '@/db/schema';

export type Db = NodePgDatabase<typeof schema>;
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
export type Executor = Db | Tx;

export type LedgerReason = (typeof schema.ledgerReason.enumValues)[number];

/**
 * Move `deltaMicro` into (or, negative, out of) an account: one ledger row and
 * the balance cache, in the caller's transaction, always together. Returns the
 * balance after.
 *
 * Every call but a grant or a deposit is one half of a balanced pair: the
 * other half is the same amount, negated, on the counterparty. That is what
 * keeps the ledger's total equal to what was minted.
 */
export async function credit(
  tx: Executor,
  accountId: string,
  deltaMicro: bigint,
  reason: LedgerReason,
  refs: { orderId?: string | null; marketId?: string | null; transferId?: string | null } = {},
): Promise<bigint> {
  const [row] = await tx
    .update(accounts)
    .set({ balanceMicro: sql`${accounts.balanceMicro} + ${deltaMicro}` })
    .where(eq(accounts.id, accountId))
    .returning({ balanceMicro: accounts.balanceMicro });
  if (!row) throw new Error(`ledger: no account ${accountId}`);
  if (deltaMicro !== 0n) {
    await tx.insert(ledgerEntries).values({
      accountId,
      deltaMicro,
      reason,
      orderId: refs.orderId ?? null,
      marketId: refs.marketId ?? null,
      transferId: refs.transferId ?? null,
    });
  }
  return row.balanceMicro;
}

/**
 * Lock several accounts' rows, **always in id order**, and return them in that
 * order. Anything that moves money between more than two accounts in one
 * transaction, or between two that another such transaction may also lock,
 * takes its account locks through here first: two transactions that lock the
 * same accounts in the same order can't deadlock (a transfer against a
 * settlement did, review of #97). Postgres locks the rows as the sorted scan
 * returns them, so one statement keeps the order.
 */
export async function lockAccounts(tx: Executor, accountIds: Iterable<string>): Promise<Account[]> {
  const ids = [...new Set(accountIds)];
  if (ids.length === 0) return [];
  return tx.select().from(accounts).where(inArray(accounts.id, ids)).orderBy(asc(accounts.id)).for('update');
}

/**
 * Accounts whose cached balance disagrees with their ledger rows. Empty, always;
 * a test and the `ops` reconciliation job check it.
 */
export async function reconcileBalances(
  ex: Executor,
): Promise<{ accountId: string; cached: bigint; ledger: bigint }[]> {
  const rows = await ex.execute<{ account_id: string; cached: string; ledger: string }>(sql`
    select a.id as account_id, a.balance_micro as cached, coalesce(sum(l.delta_micro), 0) as ledger
    from accounts a left join ledger_entries l on l.account_id = a.id
    group by a.id
    having a.balance_micro <> coalesce(sum(l.delta_micro), 0)
  `);
  return rows.rows.map((r) => ({ accountId: r.account_id, cached: BigInt(r.cached), ledger: BigInt(r.ledger) }));
}
