import { sql } from 'drizzle-orm';
import { getDb } from '@/db';
import { withinBudget } from '@/lib/book-fade';
import { decodeFade, isFadeForm } from '@/lib/book-fade-params';
import { formatMicro } from '@/lib/money';
import { TREASURY_HANDLE } from './engine';
import { reconcileBalances, type Db, type Executor, type LedgerReason } from './ledger';
import { getMaker, isMakerType } from './makers';

/**
 * The check behind `npm run money:check` (issue #363, `MONEY.md`): sum the ledger, compare it with what the accounts
 * hold, and say what differs. Read-only, in one repeatable-read snapshot, so a trade that commits while it runs
 * can't make the two sums disagree.
 *
 * The rule it checks: the sum of every store (every account's balance, market makers and the treasury included) is
 * the sum of the sources minus the sum of the sinks, to the micro-unit. Everything else it checks is a way that rule
 * could break without the totals showing it at once: a balance that is not its ledger rows, a ledger row without
 * its other half, a market maker that cannot cover what its holders can claim.
 */

/** The ledger reasons that bring money in: a row with no other half. */
export const SOURCE_REASONS = ['grant'] as const satisfies readonly LedgerReason[];
/** The ledger reasons that take money out. Nothing does, today. */
export const SINK_REASONS: readonly LedgerReason[] = [];

/**
 * Float slack when a market maker's pool is set against its value for the state (`C(q)` for the LMSR), which is
 * computed in `number`: the pool must be at least the value and at most the value plus one micro-unit of rounding per
 * order (and one for the collateral). That is the maker's contract, the same for every type (`server/makers/types.ts`,
 * kept by `tests/helpers/maker-conformance.ts`). A thousandth of a micro-unit is far above the float's error (about
 * 1e-7 at 1e9) and far below a rounding step.
 */
const FLOAT_SLACK_MICRO = 0.001;

/** At most this many examples of one kind of problem are listed. */
const EXAMPLES = 5;

export type StoreName = 'traders' | 'makers_open' | 'makers_closed' | 'treasury' | 'other_house';

export interface Store {
  name: StoreName;
  accounts: number;
  balanceMicro: bigint;
}

export interface MoneyReport {
  /** Sources: everything that entered, the sum of the `grant` rows. */
  sourcesMicro: bigint;
  /** Of the sources, the daily trading bonuses (#223): the grants paid for a fill. */
  bonusesMicro: bigint;
  /** Sinks: everything that left. No ledger row takes money out today, so 0. */
  sinksMicro: bigint;
  ledgerRows: number;
  /** The sum of every ledger row. */
  ledgerMicro: bigint;
  /** What the accounts hold, by kind. */
  stores: Store[];
  /** The sum of the stores: every account's balance. */
  storesMicro: bigint;
  /** `storesMicro − (sourcesMicro − sinksMicro)`. 0 when the books agree. */
  differenceMicro: bigint;
  /** Empty when everything holds; otherwise one line for each thing that does not. */
  problems: string[];
}

interface Row {
  [column: string]: unknown;
}

const asText = (v: unknown): string => String(v);

/** A list as a Postgres `text[]`; `any(${...})` would read a JS array as a row of parameters. */
const textArray = (values: readonly string[]) =>
  sql`array[${sql.join(
    values.map((v) => sql`${v}`),
    sql`, `,
  )}]::text[]`;
const asBig = (v: unknown): bigint => BigInt(asText(v));

/** `m` more than shown, as a suffix. */
function more(total: number): string {
  return total > EXAMPLES ? ` (and ${total - EXAMPLES} more)` : '';
}

async function rows(ex: Executor, query: ReturnType<typeof sql>): Promise<Row[]> {
  return (await ex.execute<Row>(query)).rows;
}

/** The stores: which kind of account holds what. A market's maker is told apart by its market's status. */
async function readStores(ex: Executor): Promise<Store[]> {
  const found = await rows(
    ex,
    sql`
      select
        case
          when m.id is not null and m.status = 'open' then 'makers_open'
          when m.id is not null then 'makers_closed'
          when a.handle = ${TREASURY_HANDLE} then 'treasury'
          when a.is_house then 'other_house'
          else 'traders'
        end as store,
        count(*)::int as accounts,
        coalesce(sum(a.balance_micro), 0) as balance
      from accounts a left join markets m on m.maker_account_id = a.id
      group by 1`,
  );
  const byName = new Map(found.map((r) => [asText(r.store), r]));
  const names: StoreName[] = ['traders', 'makers_open', 'makers_closed', 'treasury', 'other_house'];
  return names.map((name) => {
    const r = byName.get(name);
    return { name, accounts: r ? Number(r.accounts) : 0, balanceMicro: r ? asBig(r.balance) : 0n };
  });
}

/**
 * What a market's maker holds against what its holders may claim; see `MONEY.md`. Its account holds the pool for its
 * state, which its maker type says (`makers/`), and the market's fee pot (issue #408), counted apart.
 */
async function checkMarkets(ex: Executor, problems: string[]): Promise<void> {
  const markets = await rows(
    ex,
    sql`
      select m.id, m.slug, m.status, m.b, m.maker as maker_type, m.maker_params, m.fee_pot_micro as pot, k.balance_micro as maker,
        (select count(*) from orders o where o.market_id = m.id and o.resting_order_id is null)::int as orders,
        (select coalesce(sum(r.escrow_micro), 0) from resting_orders r where r.market_id = m.id and r.status = 'open') as escrow,
        (select count(*) from resting_orders r where r.market_id = m.id and r.status = 'open')::int as open_orders,
        (select coalesce(sum(o.fee_micro), 0) from orders o where o.market_id = m.id) as fees
      from markets m join accounts k on k.id = m.maker_account_id`,
  );
  const outcomes = await rows(
    ex,
    sql`
      select o.market_id, o.ordinal, o.shares_micro as shares,
        coalesce((select sum(p.shares_micro) from positions p where p.outcome_id = o.id), 0) as held,
        coalesce((select min(p.shares_micro) from positions p where p.outcome_id = o.id), 0) as least,
        (select count(*) from positions p where p.outcome_id = o.id and p.shares_micro <> 0)::int as open_positions
      from outcomes o order by o.market_id, o.ordinal`,
  );
  const byMarket = new Map<string, Row[]>();
  for (const o of outcomes) {
    const id = asText(o.market_id);
    byMarket.set(id, [...(byMarket.get(id) ?? []), o]);
  }

  const bad: string[] = [];
  for (const m of markets) {
    const slug = asText(m.slug);
    const maker = asBig(m.maker);
    const board = byMarket.get(asText(m.id)) ?? [];
    if (board.length !== 2 || board.some((o, i) => Number(o.ordinal) !== i)) {
      bad.push(`${slug}: has ${board.length} outcomes, not two in order`);
      continue;
    }
    if (m.status !== 'open') {
      // Resolved or voided: the pool paid everything out and the holders' claims were cleared.
      if (maker !== 0n) bad.push(`${slug}: is ${asText(m.status)} but its maker still holds ${maker} micro-units`);
      if (asBig(m.pot) !== 0n) bad.push(`${slug}: is ${asText(m.status)} but its fee pot still holds ${asBig(m.pot)}`);
      if (board.some((o) => Number(o.open_positions) !== 0))
        bad.push(`${slug}: is ${asText(m.status)} but a position is open`);
      if (Number(m.open_orders) !== 0)
        bad.push(`${slug}: is ${asText(m.status)} but ${asText(m.open_orders)} limit orders are open`);
      continue;
    }
    const makerType = asText(m.maker_type);
    if (!isMakerType(makerType)) {
      bad.push(`${slug}: its market maker "${makerType}" is not one this server has`);
      continue;
    }
    // The fee pot is every fee its orders paid, and is in the maker's account on top of the pool.
    const pot = asBig(m.pot);
    if (pot !== asBig(m.fees)) bad.push(`${slug}: its fee pot is ${pot}, its orders paid ${asBig(m.fees)} in fees`);
    // The cash held for open limit orders is in the maker's account too, counted apart from the pool (issue #219).
    const escrow = asBig(m.escrow);
    const pool = maker - pot - escrow;
    const shares = board.map((o) => asBig(o.shares));
    // The claims on the pool are the holders' shares: they must add up to the market's share vector, and none is short.
    board.forEach((o, i) => {
      if (asBig(o.held) !== shares[i]) {
        bad.push(`${slug}: positions on outcome ${i} hold ${asBig(o.held)} shares, the market says ${shares[i]}`);
      }
      if (asBig(o.least) < 0n) bad.push(`${slug}: a position on outcome ${i} is negative`);
    });
    // The pool covers the best case for a holder: every share of the winning outcome pays 1.
    const claim = shares[0] > shares[1] ? shares[0] : shares[1];
    if (pool < claim) {
      bad.push(`${slug}: its maker holds ${pool} for its pool, less than the ${claim} a resolution could pay`);
    }
    // The pool is the maker's value for the state (C(q) for the LMSR), plus the rounding of each order (always in its
    // favour) and of the collateral. A limit order's fills are rows of `orders` too: only the incoming order's round.
    const impl = getMaker(makerType);
    let value: number;
    try {
      value = impl.valueMicro(
        impl.stateOf(Number(m.b), shares, m.maker_params === null ? null : asText(m.maker_params)),
      );
    } catch (err) {
      // What the maker froze when the market opened (the book's levels) can no longer be read: its value is unknown.
      bad.push(`${slug}: its market maker cannot value it: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    // A faded or re-anchored book (issue #219): what its levels can lose, posted and held, stays within the maker's
    // collateral. A fade moves no money, so this is the whole of its money invariant.
    if (makerType === 'book' && m.maker_params !== null && isFadeForm(asText(m.maker_params))) {
      try {
        if (!withinBudget(Number(m.b), decodeFade(asText(m.maker_params), Number(m.b)).layers)) {
          bad.push(`${slug}: its faded book can lose more than its collateral`);
        }
      } catch (err) {
        bad.push(`${slug}: its faded book cannot be read: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
    }
    const slack = Number(pool) - value;
    const orders = Number(m.orders);
    if (slack < -FLOAT_SLACK_MICRO || slack > orders + 1 + FLOAT_SLACK_MICRO) {
      bad.push(
        `${slug}: its maker holds ${pool} for its pool, ${slack.toFixed(3)} from its value after ${orders} orders`,
      );
    }
  }
  if (bad.length > 0)
    problems.push(
      ...bad.slice(0, EXAMPLES).map((b) => `market ${b}`),
      ...(bad.length > EXAMPLES ? [`${bad.length - EXAMPLES} more market problems`] : []),
    );
}

/**
 * Each order's `redeemed_micro` is what its `redeem` ledger rows paid the account (#218): the order says how many pairs
 * it closed, the ledger says what the pool paid for them, and the two are written together or not at all. Without
 * this, a market's shares and its pool could fall by different amounts and the other checks, which compare each with
 * its own side only, would see nothing wrong until a market ended.
 */
async function checkRedeems(ex: Executor, problems: string[]): Promise<void> {
  const wrong = await rows(
    ex,
    sql`
      select o.id, o.redeemed_micro as redeemed,
        coalesce(sum(l.delta_micro) filter (where l.delta_micro > 0), 0) as paid
      from orders o left join ledger_entries l on l.order_id = o.id and l.reason = 'redeem'
      group by o.id, o.redeemed_micro
      having o.redeemed_micro <> coalesce(sum(l.delta_micro) filter (where l.delta_micro > 0), 0)
      order by o.id`,
  );
  if (wrong.length > 0) {
    problems.push(
      `${wrong.length} orders closed a number of pairs that is not what their redeem ledger rows paid, for example ${wrong
        .slice(0, EXAMPLES)
        .map((r) => `${asText(r.id)}: closed ${asBig(r.redeemed)}, paid ${asBig(r.paid)}`)
        .join('; ')}${more(wrong.length)}`,
    );
  }
}

/**
 * Each order's `fee_micro` is what its `fee` ledger rows took from the account (#408), and the maker received: written
 * together with the order or not at all, so a pot that grew without a fee paid, or a fee without its pot, shows.
 */
async function checkFees(ex: Executor, problems: string[]): Promise<void> {
  const wrong = await rows(
    ex,
    sql`
      select o.id, o.fee_micro as fee,
        coalesce(-sum(l.delta_micro) filter (where l.account_id = o.account_id), 0) as paid
      from orders o left join ledger_entries l on l.order_id = o.id and l.reason = 'fee'
      group by o.id, o.fee_micro, o.account_id
      having o.fee_micro <> coalesce(-sum(l.delta_micro) filter (where l.account_id = o.account_id), 0)
      order by o.id`,
  );
  if (wrong.length > 0) {
    problems.push(
      `${wrong.length} orders with a fee that is not what their fee ledger rows took, for example ${wrong
        .slice(0, EXAMPLES)
        .map((r) => `${asText(r.id)}: fee ${asBig(r.fee)}, paid ${asBig(r.paid)}`)
        .join('; ')}${more(wrong.length)}`,
    );
  }
}

/**
 * The daily trading bonus (#223) is one `grant` row for each trading day that paid one, naming the fill that earned it,
 * for the day's `bonus_micro`, to the same account: a day that paid without its row, or a grant for a fill with no day
 * (a second bonus), shows here. A bonus is a source, so the totals above count it either way.
 */
async function checkTradingBonuses(ex: Executor, problems: string[]): Promise<void> {
  const wrong = await rows(
    ex,
    sql`
      select coalesce(d.account_id, g.account_id) as account_id, coalesce(d.order_id, g.order_id) as order_id,
        coalesce(d.bonus, 0) as bonus, coalesce(g.paid, 0) as paid
      from (
        select account_id, order_id, sum(bonus_micro) as bonus from trading_days where bonus_micro > 0 group by 1, 2
      ) d
      full join (
        select account_id, order_id, sum(delta_micro) as paid
        from ledger_entries where reason = 'grant' and order_id is not null group by 1, 2
      ) g on g.account_id = d.account_id and g.order_id = d.order_id
      where coalesce(d.bonus, 0) <> coalesce(g.paid, 0)
      order by 1, 2`,
  );
  if (wrong.length > 0) {
    problems.push(
      `${wrong.length} daily trading bonuses are not what their grant rows paid, for example ${wrong
        .slice(0, EXAMPLES)
        .map((r) => `${asText(r.account_id)} for ${asText(r.order_id)}: bonus ${asBig(r.bonus)}, paid ${asBig(r.paid)}`)
        .join('; ')}${more(wrong.length)}`,
    );
  }
}

/**
 * The shares an account's open sales hold are in its position (issue #219): they are never more than it holds, or an
 * order would sell what is not there. Escrow is checked with the pool above.
 */
async function checkLockedShares(ex: Executor, problems: string[]): Promise<void> {
  const wrong = await rows(
    ex,
    sql`
      select r.account_id, r.market_id, r.outcome, sum(r.remaining_micro) as locked, coalesce(max(p.shares_micro), 0) as held
      from resting_orders r
        join outcomes o on o.market_id = r.market_id and o.label = r.outcome
        left join positions p on p.account_id = r.account_id and p.outcome_id = o.id
      where r.status = 'open' and r.side = 'sell'
      group by r.account_id, r.market_id, r.outcome
      having sum(r.remaining_micro) > coalesce(max(p.shares_micro), 0)
      order by r.market_id, r.account_id`,
  );
  if (wrong.length > 0) {
    problems.push(
      `${wrong.length} accounts have open sales for more shares than they hold, for example ${wrong
        .slice(0, EXAMPLES)
        .map(
          (r) =>
            `${asText(r.account_id)} in ${asText(r.market_id)}: ${asBig(r.locked)} for sale, ${asBig(r.held)} held`,
        )
        .join('; ')}${more(wrong.length)}`,
    );
  }
}

async function readReport(ex: Executor): Promise<MoneyReport> {
  const sources = SOURCE_REASONS as readonly string[];
  const sinks = SINK_REASONS as readonly string[];
  const [totals] = await rows(
    ex,
    sql`
      select
        count(*)::int as ledger_rows,
        coalesce(sum(delta_micro), 0) as ledger,
        coalesce(sum(delta_micro) filter (where reason::text = any(${textArray(sources)})), 0) as sources,
        coalesce(-sum(delta_micro) filter (where reason::text = any(${textArray(sinks)})), 0) as sinks,
        coalesce(sum(delta_micro) filter (where reason = 'grant' and order_id is not null), 0) as bonuses
      from ledger_entries`,
  );
  const stores = await readStores(ex);
  const storesMicro = stores.reduce((sum, s) => sum + s.balanceMicro, 0n);
  const sourcesMicro = asBig(totals.sources);
  const sinksMicro = asBig(totals.sinks);
  const ledgerMicro = asBig(totals.ledger);
  const differenceMicro = storesMicro - (sourcesMicro - sinksMicro);

  const problems: string[] = [];
  if (differenceMicro !== 0n) {
    problems.push(
      `the stores hold ${storesMicro}, sources minus sinks is ${sourcesMicro - sinksMicro}: a difference of ${differenceMicro} micro-units`,
    );
  }

  // Where the difference comes from: a balance that is not its ledger rows, or a ledger row without its other half.
  const cached = await reconcileBalances(ex);
  if (cached.length > 0) {
    const cachedDifference = cached.reduce((sum, r) => sum + (r.cached - r.ledger), 0n);
    problems.push(
      `${cached.length} account balances are not the sum of their ledger rows (${cachedDifference} micro-units in all), for example ${cached
        .slice(0, EXAMPLES)
        .map((r) => `${r.accountId} holds ${r.cached}, ledger ${r.ledger}`)
        .join('; ')}${more(cached.length)}`,
    );
  }
  const unpaired = await rows(
    ex,
    sql`
      select coalesce(transfer_id::text, market_id::text, '(none)') as ref, sum(delta_micro) as total, count(*)::int as n
      from ledger_entries
      where reason::text <> all(${textArray([...sources, ...sinks])})
      group by 1 having sum(delta_micro) <> 0
      order by abs(sum(delta_micro)) desc`,
  );
  if (unpaired.length > 0) {
    problems.push(
      `${unpaired.length} groups of ledger rows (by market or transfer) do not add up to zero, for example ${unpaired
        .slice(0, EXAMPLES)
        .map((r) => `${asText(r.ref)}: ${asBig(r.total)} in ${asText(r.n)} rows`)
        .join('; ')}${more(unpaired.length)}`,
    );
  }

  // Only the treasury may be below zero: it pays what a void cannot take back.
  const negative = await rows(
    ex,
    sql`select handle, balance_micro from accounts where balance_micro < 0 and handle <> ${TREASURY_HANDLE} order by balance_micro limit ${EXAMPLES + 1}`,
  );
  if (negative.length > 0) {
    problems.push(
      `accounts below zero: ${negative
        .slice(0, EXAMPLES)
        .map((r) => `${asText(r.handle)} ${asBig(r.balance_micro)}`)
        .join('; ')}${more(negative.length)}`,
    );
  }

  await checkMarkets(ex, problems);
  await checkRedeems(ex, problems);
  await checkFees(ex, problems);
  await checkLockedShares(ex, problems);
  await checkTradingBonuses(ex, problems);
  return {
    sourcesMicro,
    bonusesMicro: asBig(totals.bonuses),
    sinksMicro,
    ledgerRows: Number(totals.ledger_rows),
    ledgerMicro,
    stores,
    storesMicro,
    differenceMicro,
    problems,
  };
}

/**
 * Read the books and report. Opens one read-only, repeatable-read transaction, so every number is from the same
 * moment, and gives it room for a ledger of a few million rows (the pool's own limit is for web requests).
 */
export async function checkMoney(database: Db = getDb()): Promise<MoneyReport> {
  return database.transaction(
    async (tx) => {
      await tx.execute(sql`set local statement_timeout = '300s'`);
      return readReport(tx);
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
}

const STORE_LABELS: Record<StoreName, string> = {
  traders: 'traders and agents',
  makers_open: 'market makers, open markets',
  makers_closed: 'market makers, closed markets',
  treasury: 'treasury',
  other_house: 'other house accounts',
};

/** The report as text, for a person or a log. Amounts in micro-units, with the whole units beside them. */
export function formatMoneyReport(report: MoneyReport): string {
  const line = (label: string, micro: bigint, note = '') =>
    `${label.padEnd(34)}${micro.toString().padStart(18)}  ${`(${formatMicro(micro, 6)})`.padEnd(20)}${note}`.trimEnd();
  const lines = [
    line('sources (grants)', report.sourcesMicro),
    line('  of which daily trading bonuses', report.bonusesMicro),
    line('sinks', report.sinksMicro),
    line(`ledger (${report.ledgerRows} rows)`, report.ledgerMicro),
    'stores:',
    ...report.stores.map((s) => line(`  ${STORE_LABELS[s.name]}`, s.balanceMicro, `${s.accounts} accounts`)),
    line('stores in all', report.storesMicro),
    line('difference (stores - sources + sinks)', report.differenceMicro),
  ];
  if (report.problems.length === 0) lines.push('', 'money check: ok');
  else lines.push('', `money check: ${report.problems.length} problem(s)`, ...report.problems.map((p) => `  - ${p}`));
  return lines.join('\n');
}
