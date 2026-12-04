/**
 * Display formatting for the UI, ported from acceptodds. Client-safe: no server imports.
 *
 * Amounts arrive from the API as micro-unit decimal strings (AGENTS.md invariant 2). They are
 * formatted from `bigint`, never parsed into a float, so the number a person
 * sees is the number the ledger holds.
 */

const MICRO = 1_000_000n;

/**
 * The play currency, the imaginary dollar, `$𝕚`: a dollar sign and 𝕚, a double-struck i (U+1D55A, LaTeX's
 * `\mathbb{i}`), after the amount, as in "12.50 $𝕚" (#171): the dollar sign says at a glance that the
 * number is money, the imaginary unit that it's play money with no cash value.
 */
export const CURRENCY = '$\u{1D55A}';
/** Between the amount and `$𝕚`: a no-break space, so the two never part over a line. */
export const CURRENCY_SPACE = '\u00a0';

/**
 * Kept for callers that set an amount apart from a unit: a narrow no-break space (U+202F). On the site a
 * face of its own draws it with no width (`Currency gap`, app/globals.css).
 */
export const CURRENCY_GAP = '\u202f';

/** A number in the currency: "12.50" -> "12.50 $𝕚", "−3.00" -> "−3.00 $𝕚", "+1" -> "+1 $𝕚". */
export function withCurrency(amount: string): string {
  return `${amount}${CURRENCY_SPACE}${CURRENCY}`;
}

function group(digits: string): string {
  return digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** The smallest step shown at `decimals` places, in micro-units: 10,000 for cents, 1,000,000 for whole units. */
const step = (decimals: number) => 10n ** BigInt(Math.max(0, 6 - Math.min(decimals, 6)));

/** `abs` rounded to the nearest shown step, half away from zero (#349). */
const toShown = (abs: bigint, decimals: number) => {
  const s = step(decimals);
  return ((abs + s / 2n) / s) * s;
};

/**
 * Whether an amount shows as all zeros at `decimals` places, rounded to the nearest (#349). Such an amount has no
 * sign or colour: a trade's cost is rounded up and a sale's proceeds down to the micro-unit, in the market maker's
 * favour, which leaves a micro-unit or two below zero that must not read "−0".
 */
export function showsAsZero(micro: string | bigint, decimals = 2): boolean {
  const v = typeof micro === 'bigint' ? micro : BigInt(micro);
  return toShown(v < 0n ? -v : v, decimals) === 0n;
}

/**
 * "1184200000" -> "1,184.20", the bare number, rounded to the nearest at the last shown place (#349): 9,999.999998
 * reads 10,000.00, not 9,999.99. Cut off rather than rounded, every trade's micro-unit of rounding looked like a loss.
 */
export function qed(micro: string | bigint, decimals = 2): string {
  const v = typeof micro === 'bigint' ? micro : BigInt(micro);
  const neg = v < 0n && !showsAsZero(v, decimals);
  const abs = toShown(v < 0n ? -v : v, decimals);
  const whole = group((abs / MICRO).toString());
  const frac = (abs % MICRO).toString().padStart(6, '0').slice(0, decimals);
  return `${neg ? '−' : ''}${whole}${decimals > 0 ? '.' + frac : ''}`;
}

/**
 * A balance as the navbar and `/account` show it: to the cent, "797.54 $𝕚".
 * The navbar once floored it to "797", which next to the account page looked like a loss (issue #48).
 */
export function balance(micro: string | bigint): string {
  return money(micro);
}

/** An amount in the currency, the symbol after it: "1,184.20 $𝕚", "−3.00 $𝕚" (issue #55). */
export function money(micro: string | bigint, decimals = 2): string {
  const v = typeof micro === 'bigint' ? micro : BigInt(micro);
  return withCurrency(qed(v, decimals));
}

/** A P&L in the currency: "+12.30 $𝕚", "−3.00 $𝕚", "0.00 $𝕚". */
export function signedMoney(micro: string | bigint, decimals = 2): string {
  const v = typeof micro === 'bigint' ? micro : BigInt(micro);
  return `${v > 0n && !showsAsZero(v, decimals) ? '+' : ''}${money(v, decimals)}`;
}

/** A P&L: "+12.30", "−3.00", "0.00". */
export function signedQed(micro: string | bigint, decimals = 2): string {
  const v = typeof micro === 'bigint' ? micro : BigInt(micro);
  return `${v > 0n && !showsAsZero(v, decimals) ? '+' : ''}${qed(v, decimals)}`;
}

/**
 * An amount already rounded to two significant figures (the ranking's, `coarseNearestMicro`), written as short as
 * that: "10k", "9.9k", "990", "51", "1.2M", "0.43" (#355). "10,000" would claim a precision the number doesn't have.
 */
export function compactQed(micro: string | bigint): string {
  const v = typeof micro === 'bigint' ? micro : BigInt(micro);
  if (showsAsZero(v, 2)) return '0';
  const units = Number(v < 0n ? -v : v) / 1e6;
  const sign = v < 0n ? '−' : '';
  const scaled: [number, string] =
    units >= 1e9
      ? [units / 1e9, 'B']
      : units >= 1e6
        ? [units / 1e6, 'M']
        : units >= 1e3
          ? [units / 1e3, 'k']
          : [units, ''];
  const [n, suffix] = scaled;
  const digits = n >= 100 ? 0 : n >= 10 ? 0 : n >= 1 ? 1 : 2;
  const text = Number(n.toFixed(digits)).toString();
  return `${sign}${text}${suffix}`;
}

/** `compactQed` in the currency: "10k $𝕚" (#355). */
export function compactMoney(micro: string | bigint): string {
  return withCurrency(compactQed(micro));
}

/** `compactMoney` with a sign for a gain: "+51 $𝕚", "−1.2k $𝕚", "0 $𝕚" (#355). */
export function signedCompactMoney(micro: string | bigint): string {
  const v = typeof micro === 'bigint' ? micro : BigInt(micro);
  return `${v > 0n && !showsAsZero(v, 2) ? '+' : ''}${compactMoney(v)}`;
}

/**
 * Share counts: "40000000" -> "40", "12500000" -> "12.5". With `maxDecimals`,
 * truncated, never rounded up: a holding is never shown as more than it is.
 */
export function shares(micro: string | bigint, maxDecimals = 6): string {
  const v = typeof micro === 'bigint' ? micro : BigInt(micro);
  const neg = v < 0n;
  const abs = neg ? -v : v;
  const frac = (abs % MICRO).toString().padStart(6, '0').slice(0, maxDecimals).replace(/0+$/, '');
  return `${neg ? '−' : ''}${group((abs / MICRO).toString())}${frac ? '.' + frac : ''}`;
}

/**
 * A number of closed pairs (#218), written next to the money they pay, one micro-unit each: rounded to the nearest
 * cent like the money, not cut off like a holding, so that "closes 4.19 of your YES and returns 4.19 $𝕚" cannot read
 * 4.18 and 4.19 for the same 4.1853 pairs.
 */
export function pairs(micro: string | bigint, decimals = 2): string {
  const v = typeof micro === 'bigint' ? micro : BigInt(micro);
  return shares(toShown(v < 0n ? -v : v, decimals), decimals);
}

/**
 * A change as a share of its base: "+5.0%", "−5.0%", "+0.0%". A float, for
 * display only; "—" when the base is zero or less, as nothing is at stake.
 */
export function signedPctOf(changeMicro: bigint, baseMicro: bigint): string {
  if (baseMicro <= 0n) return '—';
  const size = changeMicro < 0n ? -changeMicro : changeMicro;
  const shown = ((Number(size) / Number(baseMicro)) * 100).toFixed(1);
  // What shows as 0.0% has no sign (#349).
  if (Number(shown) === 0) return '0.0%';
  return `${changeMicro < 0n ? '−' : '+'}${shown}%`;
}

/**
 * A change as a share of its base, to at most two significant figures:
 * "+2.3%", "−45%", "+0.012%", "+120%", "0%". `null` when the base is zero or
 * less. A float, for display only.
 */
export function signedPctShort(changeMicro: bigint, baseMicro: bigint): string | null {
  if (baseMicro <= 0n) return null;
  // A change that shows as 0.00 in the currency is no change (#349): a trade's micro-units of rounding read
  // "−0.00000079%" in the navbar.
  if (showsAsZero(changeMicro)) return '0%';
  const v = Number((Number(changeMicro) / Number(baseMicro)) * 100);
  // Two significant figures, and at most three decimals: below 0.0005% it is 0%.
  const rounded = Number(Number(Math.abs(v).toPrecision(2)).toFixed(3));
  if (rounded === 0) return '0%';
  return `${v < 0 ? '−' : '+'}${rounded.toLocaleString('en-US', { maximumFractionDigits: 20 })}%`;
}

/**
 * A ratio already rounded to two significant figures (the ranking's return), as a percentage of exactly those
 * figures (#355): -0.12 -> "−12%", 0.052 -> "+5.2%", -0.0022 -> "−0.22%", 0 -> "0%". One decimal for all would read
 * "−12.0%", a precision it doesn't have, and lose a figure of small ones.
 */
export function signedPctTwoFigures(ratio: number): string {
  const v = Number((ratio * 100).toPrecision(2));
  if (v === 0) return '0%';
  return `${v < 0 ? '−' : '+'}${Math.abs(v).toLocaleString('en-US', { maximumFractionDigits: 20 })}%`;
}

/** 0.6213 -> "62%"; `precise` -> "62.1%". */
export function pct(p: number, precise = false): string {
  // Below what one decimal shows, 0.0%: never "-0.0%".
  if (precise) return `${(Math.abs(p * 100) < 0.05 ? 0 : p * 100).toFixed(1)}%`;
  const v = Math.round(p * 100);
  if (v === 0 && p > 0) return '<1%';
  if (v === 100 && p < 1) return '>99%';
  return `${v}%`;
}

/**
 * What a payout returns on its cost, for display, always as a multiple
 * ("×3.20", "×1.81"), so the trade box never mixes a multiple and a percentage
 * (issue #48). A float, for display only; `null` for a zero cost.
 */
export function payoutReturn(payoutMicro: bigint, costMicro: bigint): string | null {
  if (costMicro <= 0n) return null;
  return `×${(Number(payoutMicro) / Number(costMicro)).toFixed(2)}`;
}

/** What a sale returns on what the shares cost, as a multiple: "×1.24", "×0.87". Display only; `null` for a zero cost. */
export function multiple(proceedsMicro: bigint, costMicro: bigint): string | null {
  if (costMicro <= 0n) return null;
  return `×${(Number(proceedsMicro) / Number(costMicro)).toFixed(2)}`;
}

// Dates are spelled out by hand, in UTC, never through `toLocaleString`: the
// server's ICU and the browser's disagree ("13 Sept" vs "13 Sep" in en-GB),
// and a client component rendered on both then fails to hydrate.
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "13 Sep", UTC. */
export function dayMonth(at: string | Date | number): string {
  const d = new Date(at);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
}

/** "09:05", UTC, 24-hour. */
export function clock(at: string | Date | number): string {
  const d = new Date(at);
  return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
}

/** "13 Sep 2026", UTC. */
export function day(iso: string | Date): string {
  return `${dayMonth(iso)} ${new Date(iso).getUTCFullYear()}`;
}

export function ago(iso: string | Date, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** How far out a due date is shown as a countdown; past this, the date itself. */
export const COUNTDOWN_DAYS = 30;

/**
 * When something is due, relative to `now`: a ticking clock in the last hour
 * ("in 12:05"), hours and minutes within a day ("in 5h 12m"), whole days
 * within a month ("in 3 days"), and the date further out ("13 Sep 2026").
 * "now" once it has passed.
 */
export function dueIn(at: string | Date | number, now = Date.now()): string {
  const ms = new Date(at).getTime() - now;
  if (ms <= 0) return 'now';
  if (ms < HOUR) {
    const s = Math.ceil(ms / 1000);
    return `in ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  }
  if (ms < DAY) {
    const m = Math.ceil(ms / MINUTE);
    const h = Math.floor(m / 60);
    return m % 60 === 0 ? `in ${h}h` : `in ${h}h ${m % 60}m`;
  }
  if (ms < COUNTDOWN_DAYS * DAY) {
    const d = Math.round(ms / DAY);
    return `in ${d} ${d === 1 ? 'day' : 'days'}`;
  }
  return day(new Date(at));
}

/** How often `dueIn` changes at this distance: every second in the last hour, else every minute. */
export function dueInRefreshMs(at: string | Date | number, now = Date.now()): number | null {
  const ms = new Date(at).getTime() - now;
  if (ms <= 0 || ms >= COUNTDOWN_DAYS * DAY) return null;
  return ms <= HOUR ? 1000 : MINUTE;
}
