/**
 * A typed stake kept through sign-in (issue #92): a visitor stages bets in
 * the trade box, presses "Sign in to bet" or "Sign up", and comes back to the
 * same box filled in, as Manifold does. The stages ride in the page's own
 * address, `?stake=<market slug>:<yes|no>:<amount>,…`, which is the `next`
 * that sign-in, sign-up and the mail links already carry (`lib/return-to.ts`
 * keeps it on this site). Anyone can write such an address, so what comes
 * back is checked again here and only ever fills the box: nothing is placed
 * until the person presses Bet.
 */
import type { MarketJson } from '@/components/market-types';
import { MARKET_SLUG } from './paths';
import { parseAmount, type Stage } from './staging';

/** The query parameter the stages ride in. */
export const STAKE_PARAM = 'stake';

/** At most this many stages come back: more than any problem's open markets. */
export const MAX_CARRIED = 20;

/** The largest stake that comes back: 1,000,000 in currency units, far above any balance. */
export const MAX_CARRIED_MICRO = 1_000_000 * 1_000_000;

/** A return address longer than this goes back without its stake (`safeReturnTo` refuses 2000). */
const MAX_PATH = 1500;

/** Micro-units in the address's form, in whole cents: 50000000 → "50", 12500000 → "12.5". */
function amountParam(micro: number): string {
  return String(Math.round(micro / 10_000) / 100);
}

/**
 * The address the trade box returns to after sign-in: `pathname`, the
 * picked market, and every stage that buys on an open market. Sales are left
 * out (a visitor holds nothing to sell). Stages that would make the address
 * too long are left out too, rather than losing the whole return.
 */
export function stakeReturnPath(
  pathname: string,
  markets: MarketJson[],
  pickedId: string | null,
  stages: Stage[],
): string {
  const params = new URLSearchParams();
  const picked = markets.find((m) => m.id === pickedId);
  if (picked) params.set('market', picked.slug);
  const entries: string[] = [];
  for (const s of stages) {
    const m = markets.find((x) => x.id === s.marketId && x.status === 'open');
    if (!m || s.amountMicro <= 0 || s.amountMicro > MAX_CARRIED_MICRO || entries.length >= MAX_CARRIED) continue;
    const entry = `${m.slug}:${s.side}:${amountParam(s.amountMicro)}`;
    params.set(STAKE_PARAM, [...entries, entry].join(','));
    if (`${pathname}?${params}`.length > MAX_PATH) break;
    entries.push(entry);
  }
  if (entries.length > 0) params.set(STAKE_PARAM, entries.join(','));
  else params.delete(STAKE_PARAM);
  const qs = params.toString();
  return qs ? `${pathname}?${qs}` : pathname;
}

/**
 * The stages a `?stake=` value asks for, checked: each names an open market
 * of this problem by slug, a side of yes or no, and a positive amount in
 * whole cents up to `MAX_CARRIED_MICRO`. Anything else is dropped, as is a
 * second stage for the same market, and everything past `MAX_CARRIED`.
 */
export function carriedStakes(raw: string | string[] | null | undefined, markets: MarketJson[]): Stage[] {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string' || value.length === 0 || value.length > 2000) return [];
  const out: Stage[] = [];
  for (const entry of value.split(',').slice(0, MAX_CARRIED)) {
    const parts = entry.split(':');
    if (parts.length !== 3) continue;
    const [slug, side, amount] = parts;
    if (!MARKET_SLUG.test(slug) || (side !== 'yes' && side !== 'no')) continue;
    // Digits with at most two decimals: no sign, no exponent, no "Infinity".
    if (!/^\d{1,7}(\.\d{1,2})?$/.test(amount)) continue;
    const amountMicro = parseAmount(amount);
    if (amountMicro === null || amountMicro <= 0 || amountMicro > MAX_CARRIED_MICRO) continue;
    const m = markets.find((x) => x.slug === slug && x.status === 'open');
    if (!m || out.some((s) => s.marketId === m.id)) continue;
    out.push({ marketId: m.id, side, amountMicro });
  }
  return out;
}
