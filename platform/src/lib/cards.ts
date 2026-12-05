/**
 * The market and challenge cards' data (issue #77), as the browser gets it:
 * dates as ISO strings, money as micro-unit strings. Client-safe; the server
 * assembles it in `server/cards.ts`.
 */
import { forecast, type Forecast } from './forecast';
import { weightOf } from './maker-ui';
import type { ReferenceJson } from './reference-price';
import { cleanVersions } from './verifier-versions';

export interface CardMarket {
  id: string;
  slug: string;
  /** "by 31 Jan 2027". */
  label: string;
  dueAt: string;
  status: 'open' | 'closed' | 'resolved' | 'voided';
  resolvedOutcome: 'yes' | 'no' | null;
  /** YES now: the market's reference price when it has one (issue #219), else its market maker's price. */
  yes: number;
  /** The market maker's type and size `b` (issue #386, #408): what its maker makes of them is the weight of its price in the forecast. */
  maker: string;
  b: number;
  /** The depth behind `yes`, which weighs it in the forecast (issue #219); `null`/absent: by its maker's size alone. */
  depth?: Pick<ReferenceJson, 'makerDepth' | 'realDepth'> | null;
  /** YES a day ago (`CHANGE_WINDOW_MS`), `null` if it has never traded. */
  yesDayAgo: number | null;
  volumeMicro: string;
  /** YES over time, oldest first, at most a few dozen points (`priceHistories`). */
  history: { at: string; yes: number }[];
}

export interface CardVerifier {
  slug: string;
  name: string;
  repoUrl: string;
  commit: string;
  folder: string;
  official: boolean;
  /** What it checks with at its commit, by tool, e.g. `{ lean: "v4.34.0-rc2" }` (issue #79); `{}` unless official. */
  versions: Record<string, string>;
}

export type VerifierSource = Pick<CardVerifier, 'repoUrl' | 'folder'>;

/** Releases from the same verifier repository and folder belong to one verifier. */
export function hasMultipleVerifiers(verifiers: VerifierSource[]): boolean {
  const first = verifiers[0];
  return verifiers.some((v) => v.repoUrl !== first.repoUrl || v.folder !== first.folder);
}

export interface CardJson {
  problem: { id: string; number: number; slug: string; title: string };
  verifier: CardVerifier;
  /** Every market on the problem, the soonest due first. */
  markets: CardMarket[];
  /** The market the card stands for when it shows one (the list row's). */
  focus: string;
  /** When the server read it: the "now" of the forecast. */
  now: string;
}

/** How far back a card's recent change looks. */
export const CHANGE_WINDOW_MS = 86_400_000;

/** The four sizes in the mockups. */
export type CardSize = 'thin' | 'narrow' | 'wide' | 'large';

/** "Lean 4 + Mathlib (leanvfy)" → "Lean 4": the name up to its first qualifier. */
export function verifierShortName(name: string): string {
  return name.split(/\s+[+(]/)[0].trim() || name;
}

/** The open markets, which the forecast reads. */
export function openMarkets(card: CardJson): CardMarket[] {
  return card.markets.filter((m) => m.status === 'open');
}

/**
 * A challenge card when two or more markets are open; else a market card for
 * the row's market ("a challenge with a single market uses the market card").
 */
export function cardKind(card: CardJson): 'challenge' | 'market' {
  return openMarkets(card).length >= 2 ? 'challenge' : 'market';
}

/** The forecast now and a day ago, from the open markets' prices then. */
export function challengeForecasts(card: CardJson): { now: Forecast | null; dayAgo: Forecast | null } {
  const now = Date.parse(card.now);
  const open = openMarkets(card);
  const at = (m: CardMarket) => Date.parse(m.dueAt);
  return {
    now: forecast(
      open.map((m) => ({ at: at(m), price: m.yes, weight: weightOf(m, m.depth) })),
      now,
    ),
    dayAgo: forecast(
      open.map((m) => ({ at: at(m), price: m.yesDayAgo ?? m.yes, weight: weightOf(m, m.depth) })),
      now - CHANGE_WINDOW_MS,
    ),
  };
}

/** A price change worth showing: at least half a percentage point. */
export function priceChange(m: CardMarket): number | null {
  if (m.yesDayAgo === null) return null;
  const d = m.yes - m.yesDayAgo;
  return Math.abs(d) >= 0.005 ? d : null;
}

/** A YES price move in percentage points, unsigned, one decimal at most: `3`, `1.5`. */
export function pointsAbs(d: number): string {
  const pts = Math.round(Math.abs(d) * 1000) / 10;
  return Number.isInteger(pts) ? String(pts) : pts.toFixed(1);
}

/** The same, signed as on a ticker: `+3`, `−1.5`. */
export function pointsLabel(d: number): string {
  return `${d > 0 ? '+' : '−'}${pointsAbs(d)}`;
}

/** The sum of the markets' volumes. */
export function totalVolumeMicro(card: CardJson): bigint {
  return card.markets.reduce((s, m) => s + BigInt(m.volumeMicro), 0n);
}

/** A verifier as the API sends it, as a card shows it. */
export function cardVerifier(v: {
  slug: string;
  name: string;
  official: boolean;
  versions: Record<string, string>;
  locator: { git: { repoUrl: string; commit: string }; folder: string };
}): CardVerifier {
  return {
    slug: v.slug,
    name: v.name,
    repoUrl: v.locator.git.repoUrl,
    commit: v.locator.git.commit,
    folder: v.locator.folder,
    official: v.official,
    // What it declared at registration, plain version strings only. Only the official one's are on its
    // card, as in #78: a third party can't wear "Lean v4.34.0-rc2" beside it (#95's review); its page has them.
    versions: v.official ? cleanVersions(v.versions) : {},
  };
}

/**
 * How a challenge card shows 𝔼's move (`shift` days, later positive): signed
 * days, `+3d`, `−3d` or `±0d`, with no arrow (a red ▼ on every card read as
 * all markets falling). Its colour is `shiftTone`: later red, earlier green,
 * none grey (the user, on #382).
 */
export function shiftLabel(shift: number): string {
  return shift > 0 ? `+${shift}d` : shift < 0 ? `−${-shift}d` : '±0d';
}

export function shiftTone(shift: number): 'later' | 'earlier' | 'same' {
  return shift > 0 ? 'later' : shift < 0 ? 'earlier' : 'same';
}
