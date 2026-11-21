import { and, eq, sql } from 'drizzle-orm';
import { verificationBudget } from '@/db/schema';
import type { Reservation } from '@/lib/runner';
import type { Db } from '../ledger';

/**
 * The monthly budget for runs (F-005, "Budget"), in Postgres so a restart
 * doesn't reset the month. A run reserves the most it could cost before it
 * starts and is settled at its real cost afterwards, so the month's total
 * never passes the limit (F-005-AC3). Reserving is one conditional UPDATE, so
 * concurrent workers can't overshoot together.
 */
export class Budget {
  constructor(
    private readonly db: Db,
    readonly limitCents: number,
    private readonly now: () => Date = () => new Date(),
  ) {
    assertCents(limitCents);
  }

  /** Reserves `cents` in the current month, or null when that would pass the limit. */
  async tryReserve(cents: number): Promise<Reservation | null> {
    assertCents(cents);
    const month = monthOf(this.now());
    await this.db.insert(verificationBudget).values({ month, usedCents: 0 }).onConflictDoNothing();
    const reserved = await this.db
      .update(verificationBudget)
      .set({ usedCents: sql`${verificationBudget.usedCents} + ${cents}` })
      .where(
        and(eq(verificationBudget.month, month), sql`${verificationBudget.usedCents} + ${cents} <= ${this.limitCents}`),
      )
      .returning({ month: verificationBudget.month });
    return reserved.length === 1 ? { month, cents } : null;
  }

  /** Replaces a reservation by what the run actually cost, never more than reserved. */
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
    const [row] = await this.db
      .select()
      .from(verificationBudget)
      .where(eq(verificationBudget.month, monthOf(this.now())));
    return row?.usedCents ?? 0;
  }
}

/** The budget month of a moment, in UTC: `YYYY-MM`. */
export function monthOf(at: Date): string {
  return at.toISOString().slice(0, 7);
}

function assertCents(cents: number): void {
  if (!Number.isSafeInteger(cents) || cents < 0) throw new Error(`invalid amount of cents: ${cents}`);
}
