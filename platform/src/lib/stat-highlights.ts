import { withCurrency } from './format';
import type { SiteStats, StatsPeriod } from './site-stats';

/**
 * What the banner at the top of the page says (#372): simple, hand-written rules that pick which of the site's
 * numbers are worth showing. A pure function, so the same numbers always give the same banner, and the rules are
 * tested without a database.
 *
 * - Every number has a **floor**, below which it is not worth showing ("3 new accounts this week" is dropped,
 *   "412 accounts" is kept). The floors are one table, {@link STAT_FLOORS}, so they are easy to change.
 * - What reaches its floor is ordered by **how many times over the floor** it is, the most impressive first.
 *   Ties keep the table's order, so the order never depends on anything but the numbers.
 * - A number counted over a period shows the **shortest period** whose floor it reaches (24 hours, else 7 days,
 *   else 30 days, else all time), and the period is always written out. Never a number without its period, never
 *   rounded up (money is cut to whole credits, not rounded), never a number that was not counted.
 * - When a number falls under its floor it drops out by itself, and when nothing reaches a floor there is **no
 *   banner at all**: an empty list, never "0 traders".
 * - At most {@link HIGHLIGHTS_AT_ONCE} show at a time; the rest take turns ({@link highlightPages}).
 */

/** The numbers the banner may show, in the order that breaks a tie between two equally impressive ones. */
export const STAT_KEYS = [
  'volume',
  'activeTraders',
  'activeAgents',
  'accounts',
  'newAccounts',
  'institutions',
  'proofsAccepted',
  'problemsSolved',
  'liveVisitors',
] as const;
export type StatKey = (typeof STAT_KEYS)[number];

/** `now` is for a number that has no period of its own: the institutions shown at this moment. */
export type HighlightPeriod = StatsPeriod | 'now';

/**
 * The floors, in one place. A count is a count; volume is in whole credits (`$𝕚`). A number is shown for the
 * shortest period listed whose floor it reaches, so a floor that grows with the period means "a day this good is
 * worth showing before a week this good". Starting values, to be tuned as the site grows.
 */
export const STAT_FLOORS: Record<StatKey, Partial<Record<HighlightPeriod, number>>> = {
  // What was traded: the most telling number of how alive the markets are.
  volume: { '24h': 1_000, '7d': 5_000, '30d': 20_000, all: 50_000 },
  // Accounts that made a trade, in the period.
  activeTraders: { '7d': 5, '30d': 15 },
  // AI agents that made a trade in the period: a few are worth a line.
  activeAgents: { '7d': 2, '30d': 3 },
  // Every account, people and agents: all that has been made.
  accounts: { all: 25 },
  // Accounts made in the period; three in a week is not news.
  newAccounts: { '7d': 5, '30d': 15 },
  // The institutions shown (#343, #370), as the ranking has boards for them.
  institutions: { now: 3 },
  // Proofs the verifiers accepted.
  proofsAccepted: { '7d': 3, '30d': 3, all: 3 },
  // Problems with a market that a proof resolved: one is worth saying.
  problemsSolved: { '7d': 1, '30d': 1, all: 1 },
  // People on the site this moment (Umami, `server/live-visitors.ts`): shown only from a few, so a lone visitor is not
  // announced to themselves. It has no period of its own, and it is a live number: `statHighlights` takes it apart from
  // the counts, which are a minute old.
  liveVisitors: { now: 3 },
};

/** How many show side by side in the bar at one time. */
export const HIGHLIGHTS_AT_ONCE = 3;

/** One number that is worth showing. */
export interface StatHighlight {
  key: StatKey;
  period: HighlightPeriod;
  /** The figure as counted: a count, or micro-units for `volume`. */
  value: bigint;
  /** The floor it reached, in the same unit. */
  floor: bigint;
  /** `value` over `floor`: how many times over its floor it is, at least 1. */
  times: number;
  /** One short line, the period written out: "12,400 $𝕚 traded in the last 7 days". */
  text: string;
}

const MICRO = 1_000_000n;

/** The period, as it ends a sentence. */
export const PERIOD_PHRASE: Record<HighlightPeriod, string> = {
  '24h': 'in the last 24 hours',
  '7d': 'in the last 7 days',
  '30d': 'in the last 30 days',
  all: 'in total',
  now: 'now',
};

export const grouped = (n: bigint) => n.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
const plural = (n: bigint, one: string, many = `${one}s`) => (n === 1n ? one : many);

interface Rule {
  /** The number in `stats`, counted for the period `stats` is about, or `live` for the one that is not counted; `null` for none. */
  value: (stats: SiteStats, live: number | null) => bigint | null;
  /** The floors are counts, or whole credits when this is set. */
  unit?: bigint;
  /** The line for a value and the period it was counted over. */
  say: (value: bigint, when: string) => string;
}

const RULES: Record<StatKey, Rule> = {
  volume: {
    value: (s) => s.trading.volumeMicro,
    unit: MICRO,
    // Whole credits, cut not rounded: the line never says more was traded than was.
    say: (v, when) => `${withCurrency(grouped(v / MICRO))} traded ${when}`,
  },
  activeTraders: {
    value: (s) => BigInt(s.trading.activeTraders),
    say: (v, when) => `${grouped(v)} ${plural(v, 'trader')} active ${when}`,
  },
  activeAgents: {
    value: (s) => BigInt(s.trading.activeAgents),
    say: (v, when) => `${grouped(v)} AI ${plural(v, 'agent')} active ${when}`,
  },
  accounts: {
    value: (s) => BigInt(s.accounts.total),
    say: (v, when) => `${grouped(v)} ${plural(v, 'account')} ${when}`,
  },
  newAccounts: {
    value: (s) => BigInt(s.accounts.new),
    say: (v, when) => `${grouped(v)} new ${plural(v, 'account')} ${when}`,
  },
  institutions: {
    value: (s) => BigInt(s.institutions.shown),
    say: (v, when) => `${grouped(v)} ${plural(v, 'institution')} on the ranking ${when}`,
  },
  proofsAccepted: {
    value: (s) => BigInt(s.proofs.accepted),
    say: (v, when) => `${grouped(v)} ${plural(v, 'proof')} accepted ${when}`,
  },
  problemsSolved: {
    value: (s) => BigInt(s.markets.problemsSolved),
    say: (v, when) => `${grouped(v)} ${plural(v, 'problem')} solved ${when}`,
  },
  liveVisitors: {
    value: (_s, live) => (live === null ? null : BigInt(live)),
    say: (v, when) => `${grouped(v)} ${plural(v, 'person', 'people')} on the site ${when}`,
  },
};

/** The periods of a floor table row, shortest first. */
const ORDER: readonly HighlightPeriod[] = ['24h', '7d', '30d', 'all', 'now'];

/** How many times over `floor` `value` is, to a millionth: what the order is made of. */
function timesOver(value: bigint, floor: bigint): number {
  return Number((value * 1_000_000n) / floor) / 1_000_000;
}

/**
 * The numbers worth showing, most impressive first: each number's shortest period that reaches its floor, ordered
 * by how many times over the floor it is. `stats` holds the site's numbers per period; a period that is missing
 * is skipped, as if its number were under its floor. Empty when nothing reaches a floor.
 *
 * `live` is the number of people on the site now, which is not part of `stats` (it is read live, `stats` are a minute
 * old); `null` when there is none. `floors` is a parameter only so that a test can change the table; the site
 * passes none.
 */
export function statHighlights(
  stats: Partial<Record<StatsPeriod, SiteStats>>,
  floors: Record<StatKey, Partial<Record<HighlightPeriod, number>>> = STAT_FLOORS,
  live: number | null = null,
): StatHighlight[] {
  const found: StatHighlight[] = [];
  for (const key of STAT_KEYS) {
    const rule = RULES[key];
    for (const period of ORDER) {
      const floorOf = floors[key][period];
      // `now` has no period of its own: the figure that is the same whichever period it is counted over.
      const source = period === 'now' ? (stats.all ?? firstOf(stats)) : stats[period];
      if (floorOf === undefined || !source) continue;
      const floor = BigInt(floorOf) * (rule.unit ?? 1n);
      const value = rule.value(source, live);
      if (value === null || floor <= 0n || value < floor) continue;
      found.push({
        key,
        period,
        value,
        floor,
        times: timesOver(value, floor),
        text: rule.say(value, PERIOD_PHRASE[period]),
      });
      // The shortest period that reaches its floor is the one shown.
      break;
    }
  }
  // Array.prototype.sort is stable: equal ones stay in the order of STAT_KEYS.
  return found.sort((a, b) => b.times - a.times);
}

function firstOf(stats: Partial<Record<StatsPeriod, SiteStats>>): SiteStats | undefined {
  return Object.values(stats)[0];
}

/** The highlights in groups of `size`, the groups the bar takes turns to show. No groups for no highlights. */
export function highlightPages<T>(highlights: readonly T[], size = HIGHLIGHTS_AT_ONCE): T[][] {
  const pages: T[][] = [];
  for (let i = 0; i < highlights.length; i += size) pages.push(highlights.slice(i, i + size));
  return pages;
}
