/**
 * The monthly budget in Postgres, so a restart doesn't reset the month's
 * spending (F-003-AC10). Reserving is a single conditional UPDATE, so
 * several workers can never reserve past the limit together.
 */
import { and, eq, sql } from 'drizzle-orm';
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import { assertCents, monthOf, type Budget, type Reservation } from './budget.ts';
import { verificationBudget } from './db/schema.ts';

export class PostgresBudget<
  THKT extends PgQueryResultHKT = PgQueryResultHKT,
  TSchema extends Record<string, unknown> = Record<string, never>,
> implements Budget {
  private readonly db: PgDatabase<THKT, TSchema>;
  private readonly limitCents: number;
  private readonly now: () => number;

  constructor(db: PgDatabase<THKT, TSchema>, limitCents: number, now: () => number = Date.now) {
    if (!Number.isInteger(limitCents) || limitCents < 0) throw new Error('the budget limit must be a non-negative integer number of cents');
    this.db = db;
    this.limitCents = limitCents;
    this.now = now;
  }

  async tryReserve(cents: number): Promise<Reservation | null> {
    assertCents(cents);
    const month = monthOf(this.now());
    await this.db.insert(verificationBudget).values({ month, usedCents: 0 }).onConflictDoNothing();
    const reserved = await this.db
      .update(verificationBudget)
      .set({ usedCents: sql`${verificationBudget.usedCents} + ${cents}` })
      .where(and(eq(verificationBudget.month, month), sql`${verificationBudget.usedCents} + ${cents} <= ${this.limitCents}`))
      .returning({ month: verificationBudget.month });
    return reserved.length === 1 ? { month, cents } : null;
  }

  async settle(reservation: Reservation, actualCents: number): Promise<void> {
    assertCents(actualCents);
    const charged = Math.min(actualCents, reservation.cents);
    await this.db
      .update(verificationBudget)
      .set({ usedCents: sql`${verificationBudget.usedCents} - ${reservation.cents} + ${charged}` })
      .where(eq(verificationBudget.month, reservation.month));
  }

  /** Reserved plus spent in the current month. */
  async usedThisMonth(): Promise<number> {
    const [row] = await this.db.select().from(verificationBudget).where(eq(verificationBudget.month, monthOf(this.now()))).limit(1);
    return row?.usedCents ?? 0;
  }
}
