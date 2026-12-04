import { sql } from 'drizzle-orm';
import { getDb } from '@/db';
import { accounts, ledgerEntries, orders, submissions } from '@/db/schema';
import {
  DEFAULT_INSTITUTION_SORT,
  institutionRows,
  ranksOf,
  totalsOf,
  type AccountFigures,
  type InstitutionRow,
  type InstitutionSort,
  type InstitutionTotals,
} from '@/lib/institutions';
import type { Db } from './ledger';
import { openPositionValues, ranking, rankedInstitutions } from './views';

/**
 * What an institution's accounts add up to (#362): the pages of institutions, their comparison and their ranking, and
 * `GET /institutions`.
 *
 * - **Which institutions.** Those the ranking shows, `rankedInstitutions()`: whatever rule decides that (#370)
 *   decides it here, and an institution it leaves out is answered as one that doesn't exist, never as one that is
 *   hidden.
 * - **Which accounts.** The ones the ranking counts: not the house's, the platform's or an admin's. An agent trades on
 *   a person's account, so it is counted as that account is. People who hide their institution (#370) are counted in
 *   these totals; only the lists of traders leave them out (`ranking({ institution })`).
 * - **What is summed.** The gain of an account is its net worth minus what it was given, as the traders' ranking
 *   has it (`profitMicro`); its volume and accepted proofs likewise. The exact sums stay in the server: what is
 *   published is coarsened as the traders' ranking does (`institutionRows`), and no count of an account's trades or
 *   markets is read at all (#78).
 */

/** The totals of every shown institution, by name. Exact: see `institutionRows` for what a page shows. */
export async function institutionTotals(database: Db = getDb()): Promise<InstitutionTotals[]> {
  const shown = await rankedInstitutions(database);
  if (shown.length === 0) return [];
  const names = sql.join(
    shown.map((i) => sql`${i.name}`),
    sql`, `,
  );
  const result = await database.execute<{
    id: string;
    institution: string;
    balance: string;
    funded: string;
    volume: string;
    proofs: number;
  }>(sql`
    with members as (
      select a.id, a.institution, a.balance_micro as balance from ${accounts} a
      where not a.is_house and not a.is_platform and not a.is_admin and a.deleted_at is null
        and a.institution in (${names})
    ),
    funded as (
      select account_id, sum(delta_micro) as funded from ${ledgerEntries}
      where reason in ('grant', 'transfer', 'adjustment') and account_id in (select id from members)
      group by account_id
    ),
    activity as (
      select account_id, sum(abs(cost_micro)) as volume from ${orders}
      where account_id in (select id from members) group by account_id
    ),
    proofs as (
      select account_id, count(*)::int as proofs from ${submissions}
      where status = 'passed' and account_id in (select id from members) group by account_id
    )
    select m.id, m.institution, m.balance, coalesce(f.funded, 0) as funded,
      coalesce(act.volume, 0) as volume, coalesce(pr.proofs, 0) as proofs
    from members m
    left join funded f on f.account_id = m.id
    left join activity act on act.account_id = m.id
    left join proofs pr on pr.account_id = m.id`);
  const held = await openPositionValues(
    result.rows.map((r) => r.id),
    database,
  );
  const figures: AccountFigures[] = result.rows.map((r) => ({
    institution: r.institution,
    netWorthMicro: BigInt(r.balance) + (held.get(r.id) ?? 0n),
    fundedMicro: BigInt(r.funded),
    proofs: Number(r.proofs),
    volumeMicro: BigInt(r.volume),
  }));
  return totalsOf(figures);
}

/** The ranking of institutions (#362), as `institutionRows` lists it. */
export async function institutionRanking(
  sort: InstitutionSort = DEFAULT_INSTITUTION_SORT,
  order: 'asc' | 'desc' = 'desc',
  database: Db = getDb(),
): Promise<InstitutionRow[]> {
  return institutionRows(await institutionTotals(database), sort, order);
}

/** The best trader of an institution: the one with the most gain among those it lists (`ranking`'s board). */
export interface BestTrader {
  handle: string;
  displayName: string;
  /** To two significant figures. */
  gainMicro: bigint;
}

/** One institution as its page and `GET /institutions/{name}` show it. */
export interface InstitutionView extends InstitutionRow {
  /** Its place under each sort, out of `of` institutions. `rank` is the one under the sort asked for. */
  ranks: { total: number; average: number; proofs: number; of: number };
  /** `null` when no one from it is listed (everyone hides, #370). */
  best: BestTrader | null;
}

/** The best trader on an institution's board; never one who is not listed on it. */
export async function bestTrader(name: string, database: Db = getDb()): Promise<BestTrader | null> {
  const board = await ranking({ limit: 500, agents: true, institution: name }, database);
  let best: (typeof board)[number] | null = null;
  // The most gain, which `sort=netWorth` only restates when everyone was given the same.
  for (const r of board) if (best === null || r.profitMicro > best.profitMicro) best = r;
  return best && { handle: best.handle, displayName: best.displayName, gainMicro: best.profitMicro };
}

/**
 * One institution's numbers and its place among the others, or `null` when the ranking doesn't show it: an
 * institution that is unknown and one that isn't shown are told apart by nothing (#370).
 */
export async function findInstitution(name: string, database: Db = getDb()): Promise<InstitutionView | null> {
  const totals = await institutionTotals(database);
  const ranks = ranksOf(totals, name);
  const row = institutionRows(totals).find((r) => r.name === name);
  if (!ranks || !row) return null;
  return { ...row, ranks, best: await bestTrader(name, database) };
}
