/**
 * What the site-wide numbers are about (#372): the periods they are counted over, and the shape `siteStats`
 * (`server/site-stats.ts`) returns. Client-safe: no server imports. The banner's rules (`lib/stat-highlights.ts`)
 * read this shape, so a test can hand them numbers without a database.
 */

/** The periods a count is asked for: the last day, week, month, or everything. Shortest first. */
export const STATS_PERIODS = ['24h', '7d', '30d', 'all'] as const;
export type StatsPeriod = (typeof STATS_PERIODS)[number];

export function isStatsPeriod(v: unknown): v is StatsPeriod {
  return typeof v === 'string' && (STATS_PERIODS as readonly string[]).includes(v);
}

const HOUR_MS = 3_600_000;

/** How far back each period reaches, in milliseconds; `all` has no start. */
export const STATS_PERIOD_MS: Record<Exclude<StatsPeriod, 'all'>, number> = {
  '24h': 24 * HOUR_MS,
  '7d': 7 * 24 * HOUR_MS,
  '30d': 30 * 24 * HOUR_MS,
};

/** The start of a period, a rolling window ending at `now`; `null` for `all`. */
export function statsSince(period: StatsPeriod, now: Date): Date | null {
  return period === 'all' ? null : new Date(now.getTime() - STATS_PERIOD_MS[period]);
}

/**
 * The numbers for the whole site in one period, none of them about a person. Money is in micro-units (`bigint`,
 * invariant 2). An account counts when it is not the house's, the platform's own or an admin's (as the ranking
 * counts them, #335). For `all`, "in the period" and "all time" are the same number.
 */
export interface SiteStats {
  period: StatsPeriod;
  /** The start of the period; `null` for `all`. */
  since: Date | null;
  /** When these were counted: a cached answer is up to a minute older than the request. */
  generatedAt: Date;
  accounts: {
    /** Every account that is not the house's, the platform's or an admin's: people and agents. */
    total: number;
    people: number;
    agents: number;
    /** Made in the period. */
    new: number;
    newPeople: number;
    newAgents: number;
  };
  institutions: {
    /** How many institutions are shown (`rankedInstitutions`, the rule of #343 and #370). */
    shown: number;
  };
  trading: {
    /** What was traded in the period: every fill counted by its size, buys and sales alike (the markets' volume). */
    volumeMicro: bigint;
    /** Fills in the period. */
    trades: number;
    /** Accounts that made a fill in the period (not the platform's or an admin's). */
    activeTraders: number;
    /** Of those, the agents' own accounts (`is_bot`): AI agents that made a fill in the period. */
    activeAgents: number;
    allTimeVolumeMicro: bigint;
    allTimeTrades: number;
  };
  markets: {
    /** Trading now: open and before their due date. */
    open: number;
    opened: number;
    resolved: number;
    /** Problems with a market that resolved in the period because a proof was accepted. */
    problemsSolved: number;
  };
  proofs: {
    submitted: number;
    accepted: number;
    allTimeSubmitted: number;
    allTimeAccepted: number;
  };
  comments: {
    /** Written in the period, those an admin removed left out. */
    count: number;
  };
}
