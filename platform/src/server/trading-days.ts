import { and, asc, eq, gte, ne, sql } from 'drizzle-orm';
import { getDb } from '@/db';
import { orders, tradingDays, type Account } from '@/db/schema';
import {
  ACTIVITY_DAYS,
  addDays,
  qualifies,
  tradingStreak,
  utcDay,
  type ActivityDay,
  type TradingStreak,
} from '@/lib/trading-days';
import { credit, type Executor } from './ledger';
import { getDailyTradingBonus, type DailyTradingBonus } from './settings';

/**
 * The daily trading bonus and the trading days behind the streak (#223, `MONEY.md`).
 *
 * An account's first qualifying fill of a UTC day makes the day one of its trading days (a row of `trading_days`), and
 * pays it the bonus (`daily_trading_bonus_micro`, `settings.ts`) as a `grant`: a source of money, which the ranking and
 * the transfers already count apart from what was earned by trading. A fill qualifies when its cash is at least
 * `daily_trading_bonus_min_fill_bps` of the bonus. Both sides of a fill count: a market order, the crossing part of a
 * limit order, and a resting order that someone else's order fills. Never a house account (a market's maker, the
 * treasury), the platform's account or an admin's.
 *
 * It runs in the fill's transaction, after the account's row is locked (every fill locks the accounts it touches), and
 * the key of `trading_days` (account, day) is what makes it once a day: a second fill that day, or a fill racing it on
 * another market, finds the row and pays nothing. The row and its ledger row are written together or not at all.
 */

/** Accounts that never get the bonus or a trading day. */
export function earnsTradingDays(account: Pick<Account, 'isHouse' | 'isPlatform' | 'isAdmin' | 'deletedAt'>): boolean {
  return !account.isHouse && !account.isPlatform && !account.isAdmin && account.deletedAt === null;
}

/** One fill to look at: the account (locked by the caller), its row of `orders`, its cash and the order's time. */
export interface DayFill {
  account: Pick<Account, 'id' | 'isHouse' | 'isPlatform' | 'isAdmin' | 'deletedAt'>;
  orderId: string;
  cashMicro: bigint;
  at: Date;
}

/**
 * Records the fills' trading days and pays the bonus for each new one, in the caller's transaction. The fills of one
 * order, in any order: an account with several qualifying fills in it gets its day once. Returns the bonus paid to
 * each account, by id, for those it paid; reads the setting once.
 */
export async function recordTradingDays(
  tx: Executor,
  fills: DayFill[],
  bonus?: DailyTradingBonus,
): Promise<Map<string, bigint>> {
  const paid = new Map<string, bigint>();
  const eligible = fills.filter((f) => earnsTradingDays(f.account));
  if (eligible.length === 0) return paid;
  const { bonusMicro, minFillBps } = bonus ?? (await getDailyTradingBonus(tx));
  const seen = new Set<string>();
  // In account order, as the accounts were locked.
  const inOrder = [...eligible].sort((a, b) =>
    a.account.id < b.account.id ? -1 : a.account.id > b.account.id ? 1 : 0,
  );
  for (const fill of inOrder) {
    if (seen.has(fill.account.id) || !qualifies(fill.cashMicro, bonusMicro, minFillBps)) continue;
    const [row] = await tx
      .insert(tradingDays)
      .values({ accountId: fill.account.id, day: utcDay(fill.at), orderId: fill.orderId, bonusMicro })
      .onConflictDoNothing({ target: [tradingDays.accountId, tradingDays.day] })
      .returning({ accountId: tradingDays.accountId });
    seen.add(fill.account.id);
    if (!row) continue;
    if (bonusMicro > 0n) {
      // A source: no other half. It names the fill that earned it, and no market, so a market's rows still add up to 0.
      await credit(tx, fill.account.id, bonusMicro, 'grant', { orderId: fill.orderId });
      paid.set(fill.account.id, bonusMicro);
    }
  }
  return paid;
}

/** An account's trading streak, as of `now`. */
export async function streakOf(
  accountId: string,
  database: Executor = getDb(),
  now: Date = new Date(),
): Promise<TradingStreak> {
  const rows = await database
    .select({ day: tradingDays.day })
    .from(tradingDays)
    .where(eq(tradingDays.accountId, accountId))
    .orderBy(asc(tradingDays.day));
  return tradingStreak(
    rows.map((r) => r.day),
    utcDay(now),
  );
}

export interface Activity {
  /** The first and the last day counted: a year up to today, UTC. */
  from: string;
  to: string;
  /** The days with at least one fill, oldest first. */
  days: ActivityDay[];
}

/**
 * How many fills an account had on each UTC day of the last year: its rows of `orders` with shares, so a market order,
 * the crossing part of a limit order and each resting order of its that was filled count one each. A redeem of a
 * cancelled sale's freed pairs has no shares and is no fill.
 */
export async function activityOf(
  accountId: string,
  database: Executor = getDb(),
  now: Date = new Date(),
): Promise<Activity> {
  const to = utcDay(now);
  const from = addDays(to, -(ACTIVITY_DAYS - 1));
  const day = sql<string>`to_char(${orders.createdAt} at time zone 'UTC', 'YYYY-MM-DD')`;
  const rows = await database
    .select({ date: day, fills: sql<number>`count(*)::int` })
    .from(orders)
    .where(
      and(
        eq(orders.accountId, accountId),
        ne(orders.sharesMicro, 0n),
        gte(orders.createdAt, new Date(`${from}T00:00:00.000Z`)),
      ),
    )
    .groupBy(day)
    .orderBy(day);
  return { from, to, days: rows.filter((r) => r.date <= to) };
}
