import { qed, withCurrency } from './format';

/**
 * What the trade box says of the daily trading bonus (#223): one quiet line before trading, from `GET /me`'s
 * `dailyBonus`, and one line in the confirmation of an order that earned it, from the order's `dailyBonus`. Pure and
 * client-safe; the amounts are the settings' as the API sends them, never written here.
 */

/** `GET /me`'s `dailyBonus`, as JSON. */
export interface DailyBonusStatusJson {
  amountMicro: string;
  minFillMicro: string;
  earnedToday: boolean;
  streak: { current: number; longest: number };
}

/** An order's `dailyBonus`, as JSON. */
export interface DailyBonusPaidJson {
  paidMicro: string;
  streak: number;
}

/** An amount as short as it is exact to the cent: "50 $𝕚", "12.5 $𝕚", "0.01 $𝕚". */
export function bonusAmount(micro: string | bigint): string {
  return withCurrency(
    qed(micro, 2)
      .replace(/\.00$/, '')
      .replace(/(\.\d)0$/, '$1'),
  );
}

/** "4-day streak". */
export function streakText(days: number): string {
  return `${days.toLocaleString('en')}-day streak`;
}

/**
 * The line before trading: what fill earns today's bonus, or that it is earned, with the streak. `null` (no line)
 * while the bonus is off or the account can't get it: the API sends no status then.
 */
export function bonusStatusLine(status: DailyBonusStatusJson | null | undefined): string | null {
  if (!status) return null;
  if (status.earnedToday) {
    return `Today’s bonus earned ✓ · ${streakText(Math.max(1, status.streak.current))}`;
  }
  return `Trade ${bonusAmount(status.minFillMicro)} or more today for your ${bonusAmount(status.amountMicro)} daily bonus`;
}

/** The confirmation's line for an order that earned the bonus: "+50 $𝕚 daily trading bonus · 4-day streak". */
export function bonusPaidLine(paid: DailyBonusPaidJson | null | undefined): string | null {
  if (!paid) return null;
  return `+${bonusAmount(paid.paidMicro)} daily trading bonus · ${streakText(paid.streak)}`;
}
