/**
 * The monthly budget (F-003, "Queue and budget"). A run reserves the most it
 * could cost before it starts and settles at its real cost afterwards, so the
 * month's total can never pass the limit. Amounts are integer cents.
 */
export interface Reservation {
  readonly month: string;
  readonly cents: number;
}

/**
 * What the service needs from a budget. In memory (MonthlyBudget) or in
 * Postgres (budget-postgres.ts), so a restart doesn't reset the month.
 */
export interface Budget {
  /** Reserves `cents` in the current month, or returns null when that would pass the limit. */
  tryReserve(cents: number): Reservation | null | Promise<Reservation | null>;
  /** Replaces a reservation by what the run actually cost (never more than reserved). */
  settle(reservation: Reservation, actualCents: number): void | Promise<void>;
}

export class MonthlyBudget implements Budget {
  private readonly committed = new Map<string, number>();
  private readonly limitCents: number;
  private readonly now: () => number;

  constructor(limitCents: number, now: () => number = Date.now) {
    if (!Number.isInteger(limitCents) || limitCents < 0) throw new Error('the budget limit must be a non-negative integer number of cents');
    this.limitCents = limitCents;
    this.now = now;
  }

  /** Reserves `cents` in the current month, or returns null when that would pass the limit. */
  tryReserve(cents: number): Reservation | null {
    assertCents(cents);
    const month = monthOf(this.now());
    const used = this.committed.get(month) ?? 0;
    if (used + cents > this.limitCents) return null;
    this.committed.set(month, used + cents);
    return { month, cents };
  }

  /** Replaces a reservation by what the run actually cost (never more than reserved). */
  settle(reservation: Reservation, actualCents: number): void {
    assertCents(actualCents);
    const charged = Math.min(actualCents, reservation.cents);
    const used = this.committed.get(reservation.month) ?? 0;
    this.committed.set(reservation.month, used - reservation.cents + charged);
  }

  /** Reserved plus spent in the current month. */
  usedThisMonth(): number {
    return this.committed.get(monthOf(this.now())) ?? 0;
  }

  get limit(): number {
    return this.limitCents;
  }
}

/** The budget month of a moment, in UTC: `YYYY-MM`. */
export function monthOf(ms: number): string {
  return new Date(ms).toISOString().slice(0, 7);
}

export function assertCents(cents: number): void {
  if (!Number.isInteger(cents) || cents < 0) throw new Error(`invalid amount: ${cents}`);
}
