/**
 * A typed stake kept through sign-in (issue #92): a visitor stages trades in
 * the trade box, presses "Sign in to bet" or "Sign up", and comes back to the
 * same box filled in, as Manifold does. The stages ride in the page's own
 * address, `?stake=<market slug>:<yes|no>:<amount>,…` (an amount below zero
 * sells), which is the `next` that sign-in, sign-up and the mail links
 * already carry (`lib/return-to.ts` keeps it on this site). Anyone can write
 * such an address, so what comes back is checked again here and only ever
 * fills the box: nothing is placed until the person presses Bet.
 */
import type { MarketJson, PositionJson } from '@/components/market-types';
import { curveOf } from './maker-ui';
import { MARKET_SLUG } from './paths';
import { parseAmount, stagedShares, type Stage } from './staging';

/** The query parameter the stages ride in. */
export const STAKE_PARAM = 'stake';

/** At most this many stages come back: more than any problem's open markets. */
export const MAX_CARRIED = 20;

/** The largest stake (bought or sold) that comes back: 1,000,000 in currency units, far above any balance. */
export const MAX_CARRIED_MICRO = 1_000_000 * 1_000_000;

/** The longest `?stake=` written, so the whole return address stays under `safeReturnTo`'s 2000. */
const MAX_VALUE = 1200;

/** Micro-units in the address's form, in whole cents: 50000000 → "50", −12500000 → "-12.5". */
function amountParam(micro: number): string {
  return String(Math.round(micro / 10_000) / 100);
}

/**
 * The query the trade box returns to after sign-in: the picked market, and
 * each stage on an open market as one leg (a sale `before` it is left out:
 * signed out, nobody holds anything to sell first). Stages that would make
 * the address too long are left out, rather than losing the whole return.
 */
export function stakeParams(
  markets: MarketJson[],
  pickedId: string | null,
  stages: Stage[],
): { market: string | null; stake: string | null } {
  const entries: string[] = [];
  for (const s of stages) {
    const m = markets.find((x) => x.id === s.marketId && x.status === 'open');
    const size = Math.abs(s.amountMicro);
    if (!m || size === 0 || size > MAX_CARRIED_MICRO || entries.length >= MAX_CARRIED) continue;
    const entry = `${m.slug}:${s.side}:${amountParam(s.amountMicro)}`;
    if ([...entries, entry].join(',').length > MAX_VALUE) break;
    entries.push(entry);
  }
  return {
    market: markets.find((m) => m.id === pickedId)?.slug ?? null,
    stake: entries.length > 0 ? entries.join(',') : null,
  };
}

/**
 * The stages a `?stake=` value asks for, checked: each names an open market
 * of this problem by slug, a side of yes or no, and an amount in whole cents
 * other than zero, at most `MAX_CARRIED_MICRO` either way. A sale (below
 * zero) comes back only if `positions` hold the shares it sells; signed out,
 * nobody holds any. Anything else is dropped, as is a second stage for the
 * same market, and everything past `MAX_CARRIED`.
 */
export function carriedStakes(
  raw: string | string[] | null | undefined,
  markets: MarketJson[],
  positions: Pick<PositionJson, 'marketId' | 'outcome' | 'sharesMicro'>[] = [],
): Stage[] {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string' || value.length === 0 || value.length > 2000) return [];
  const out: Stage[] = [];
  for (const entry of value.split(',').slice(0, MAX_CARRIED)) {
    const parts = entry.split(':');
    if (parts.length !== 3) continue;
    const [slug, side, amount] = parts;
    if (!MARKET_SLUG.test(slug) || (side !== 'yes' && side !== 'no')) continue;
    // Digits with at most two decimals, a minus for a sale: no plus, no exponent, no "Infinity".
    if (!/^-?\d{1,7}(\.\d{1,2})?$/.test(amount)) continue;
    const amountMicro = parseAmount(amount);
    if (amountMicro === null || Math.abs(amountMicro) > MAX_CARRIED_MICRO) continue;
    const m = markets.find((x) => x.slug === slug && x.status === 'open');
    if (!m || out.some((s) => s.marketId === m.id)) continue;
    if (amountMicro < 0 && !holdsFor(m, side, amountMicro, positions)) continue;
    out.push({ marketId: m.id, side, amountMicro });
  }
  return out;
}

/** Whether `positions` hold the `side` shares that selling `amountMicro` of them on `m` takes. */
function holdsFor(
  m: MarketJson,
  side: 'yes' | 'no',
  amountMicro: number,
  positions: Pick<PositionJson, 'marketId' | 'outcome' | 'sharesMicro'>[],
): boolean {
  const p = m.outcomes.find((o) => o.label === 'yes')?.price ?? 0.5;
  const shares = stagedShares(p, curveOf(m), { side, amountMicro });
  if (shares === null) return false;
  const held = BigInt(positions.find((x) => x.marketId === m.id && x.outcome === side)?.sharesMicro ?? '0');
  return BigInt(Math.ceil(-shares)) <= held;
}
