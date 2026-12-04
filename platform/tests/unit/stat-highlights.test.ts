import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  highlightPages,
  HIGHLIGHTS_AT_ONCE,
  PERIOD_PHRASE,
  STAT_FLOORS,
  STAT_KEYS,
  statHighlights,
  type HighlightPeriod,
  type StatKey,
} from '@/lib/stat-highlights';
import { STATS_PERIODS, type SiteStats, type StatsPeriod } from '@/lib/site-stats';

/** #372: the banner's rules are a pure function of the site's numbers. */

const MICRO = 1_000_000n;

/** The numbers the rules read, for one period; the rest of `SiteStats` is zeros. */
interface Figures {
  total: number;
  fresh: number;
  institutions: number;
  volume: bigint;
  active: number;
  agents: number;
  accepted: number;
  solved: number;
}

const ZERO: Figures = { total: 0, fresh: 0, institutions: 0, volume: 0n, active: 0, agents: 0, accepted: 0, solved: 0 };

function stats(period: StatsPeriod, f: Figures): SiteStats {
  return {
    period,
    since: null,
    generatedAt: new Date(0),
    accounts: { total: f.total, people: f.total, agents: 0, new: f.fresh, newPeople: f.fresh, newAgents: 0 },
    institutions: { shown: f.institutions },
    trading: {
      volumeMicro: f.volume,
      trades: 0,
      activeTraders: f.active,
      activeAgents: f.agents,
      allTimeVolumeMicro: 0n,
      allTimeTrades: 0,
    },
    markets: { open: 0, opened: 0, resolved: 0, problemsSolved: f.solved },
    proofs: { submitted: 0, accepted: f.accepted, allTimeSubmitted: 0, allTimeAccepted: 0 },
    comments: { count: 0 },
  };
}

type Site = Record<StatsPeriod, Figures>;

/** What the banner reads: a `SiteStats` for each period. */
function site(figures: Site): Record<StatsPeriod, SiteStats> {
  return Object.fromEntries(STATS_PERIODS.map((p) => [p, stats(p, figures[p])])) as Record<StatsPeriod, SiteStats>;
}

const empty = (): Site => ({ '24h': ZERO, '7d': ZERO, '30d': ZERO, all: ZERO });

/**
 * Any numbers the site could have, each period's a window inside the next (a longer period never counts less), as
 * real counts are. Counts run past the floors and well under them.
 */
const sites: fc.Arbitrary<Site> = fc
  .tuple(
    fc.record({
      total: fc.nat(2_000),
      institutions: fc.nat(40),
    }),
    fc.array(
      fc.record({
        fresh: fc.nat(40),
        volume: fc.bigInt({ min: 0n, max: 200_000n }),
        active: fc.nat(60),
        agents: fc.nat(4),
        accepted: fc.nat(20),
        solved: fc.nat(10),
      }),
      { minLength: 4, maxLength: 4 },
    ),
  )
  .map(([stock, steps]) => {
    // Cumulative: 24h <= 7d <= 30d <= all, the way a longer window counts more.
    const sum = (n: number, pick: (s: (typeof steps)[number]) => number) =>
      steps.slice(0, n).reduce((a, s) => a + pick(s), 0);
    const make = (n: number): Figures => ({
      ...stock,
      fresh: sum(n, (s) => s.fresh),
      active: sum(n, (s) => s.active),
      agents: sum(n, (s) => s.agents),
      accepted: sum(n, (s) => s.accepted),
      solved: sum(n, (s) => s.solved),
      volume: steps.slice(0, n).reduce((a, s) => a + s.volume * MICRO, 0n),
    });
    return { '24h': make(1), '7d': make(2), '30d': make(3), all: make(4) };
  });

describe('#372: which numbers the banner shows', () => {
  it('I372-AC1: shows nothing at all when nothing reaches a floor', () => {
    expect(statHighlights(site(empty()))).toEqual([]);
    expect(statHighlights({})).toEqual([]);
    // Just under every floor: one short of each.
    const under: Site = {
      '24h': { ...ZERO, volume: 999n * MICRO },
      '7d': { ...ZERO, volume: 4_999n * MICRO, fresh: 4, active: 4, accepted: 2, solved: 0 },
      '30d': { ...ZERO, volume: 19_999n * MICRO, fresh: 14, active: 14, accepted: 2 },
      all: { ...ZERO, total: 24, institutions: 2, volume: 49_999n * MICRO, accepted: 2 },
    };
    expect(statHighlights(site(under))).toEqual([]);
  });

  it('I372-AC2: a number at its floor is shown, one under it is not', () => {
    const at = statHighlights(site({ ...empty(), all: { ...ZERO, total: 25 } }));
    expect(at.map((h) => h.text)).toEqual(['25 accounts in total']);
    const under = statHighlights(site({ ...empty(), all: { ...ZERO, total: 24 } }));
    expect(under).toEqual([]);
  });

  it('I372-AC3: three new accounts this week are dropped, a busy week is kept', () => {
    const quiet = statHighlights(site({ ...empty(), '7d': { ...ZERO, fresh: 3 }, '30d': { ...ZERO, fresh: 3 } }));
    expect(quiet).toEqual([]);
    const busy = statHighlights(site({ ...empty(), '7d': { ...ZERO, fresh: 12 }, '30d': { ...ZERO, fresh: 12 } }));
    expect(busy.map((h) => h.text)).toEqual(['12 new accounts in the last 7 days']);
  });

  it('I372-AC4: shows the shortest period that reaches the floor, with the period written out', () => {
    const volume = (p: StatsPeriod, units: bigint): Site => {
      const s = empty();
      // The same traded amount counted by every period from `p` up, as real windows do.
      for (const q of STATS_PERIODS.slice(STATS_PERIODS.indexOf(p))) s[q] = { ...ZERO, volume: units * MICRO };
      return s;
    };
    expect(statHighlights(site(volume('24h', 1_000n))).map((h) => h.text)).toEqual([
      `1,000 $\u{1D55A} traded in the last 24 hours`,
    ]);
    expect(statHighlights(site(volume('7d', 5_000n))).map((h) => h.text)).toEqual([
      `5,000 $\u{1D55A} traded in the last 7 days`,
    ]);
    expect(statHighlights(site(volume('30d', 20_000n))).map((h) => h.text)).toEqual([
      `20,000 $\u{1D55A} traded in the last 30 days`,
    ]);
    expect(statHighlights(site(volume('all', 50_000n))).map((h) => h.text)).toEqual([
      `50,000 $\u{1D55A} traded in total`,
    ]);
  });

  it('I372-AC5: the most times over its floor comes first', () => {
    const s = empty();
    // Accounts: 500 over a floor of 25 is 20 times; institutions 6 over 3 is 2 times; 1 solved over 1 is once.
    s.all = { ...ZERO, total: 500, institutions: 6, solved: 1, accepted: 0 };
    const shown = statHighlights(site(s));
    expect(shown.map((h) => h.key)).toEqual(['accounts', 'institutions', 'problemsSolved']);
    expect(shown.map((h) => h.times)).toEqual([20, 2, 1]);
  });

  it('I372-AC6: money is cut to whole credits, never rounded up, and every figure is exact', () => {
    const s = empty();
    s['7d'] = { ...ZERO, volume: 5_000_999_999n };
    s['30d'] = s['7d'];
    s.all = s['7d'];
    const [only] = statHighlights(site(s));
    expect(only.text).toBe(`5,000 $\u{1D55A} traded in the last 7 days`);
    expect(only.value).toBe(5_000_999_999n);
    const one = statHighlights(site({ ...empty(), all: { ...ZERO, solved: 1 } }));
    expect(one.map((h) => h.text)).toEqual(['1 problem solved in total']);
  });

  it('I372-AC7: the institutions are said as they are now, with no period of their own', () => {
    const shown = statHighlights(site({ ...empty(), all: { ...ZERO, institutions: 18 } }));
    expect(shown.map((h) => h.text)).toEqual(['18 institutions on the ranking now']);
    expect(shown[0].period).toBe('now');
  });

  it('I372-AC15: AI agents that traded are said when a few did, with the period, and not before', () => {
    const week = (agents: number) => site({ ...empty(), '7d': { ...ZERO, agents }, '30d': { ...ZERO, agents } });
    expect(statHighlights(week(1))).toEqual([]);
    expect(statHighlights(week(2)).map((h) => h.text)).toEqual(['2 AI agents active in the last 7 days']);
    // A month with three, but no week with two: the month is what is said.
    const month = site({ ...empty(), '30d': { ...ZERO, agents: 3 }, all: { ...ZERO, agents: 3 } });
    expect(statHighlights(month).map((h) => h.text)).toEqual(['3 AI agents active in the last 30 days']);
  });

  it('I372-AC16: people on the site now are said only when there is a number and it is a few', () => {
    // The counts are zero here: the live number stands on its own, and is not one of the counted figures.
    const none = site(empty());
    // Nothing from analytics, or too few to be worth saying: no line, and no "0 people".
    expect(statHighlights(none, STAT_FLOORS, null)).toEqual([]);
    expect(statHighlights(none, STAT_FLOORS, 0)).toEqual([]);
    expect(statHighlights(none, STAT_FLOORS, 2)).toEqual([]);
    const [three] = statHighlights(none, STAT_FLOORS, 3);
    expect(three).toMatchObject({ key: 'liveVisitors', period: 'now', value: 3n, text: '3 people on the site now' });
    expect(statHighlights(none, STAT_FLOORS, 1_204)[0].text).toBe('1,204 people on the site now');
    // One person is said in the singular, when a floor lets it be said.
    const low = { ...STAT_FLOORS, liveVisitors: { now: 1 } };
    expect(statHighlights(none, low, 1)[0].text).toBe('1 person on the site now');
  });

  it('I372-AC8: at most three at a time, in turns, in the order they were found', () => {
    const items = [1, 2, 3, 4, 5, 6, 7];
    expect(highlightPages(items)).toEqual([[1, 2, 3], [4, 5, 6], [7]]);
    expect(highlightPages(items, 1)).toHaveLength(7);
    expect(highlightPages([])).toEqual([]);
    expect(HIGHLIGHTS_AT_ONCE).toBe(3);
  });

  describe('for any numbers', () => {
    it('I372-AC9: the same numbers give the same banner, and nothing is shown twice', () => {
      fc.assert(
        fc.property(sites, (s) => {
          const a = statHighlights(site(s));
          const b = statHighlights(site(structuredClone(s)));
          expect(b).toEqual(a);
          const keys = a.map((h) => h.key);
          expect(new Set(keys).size).toBe(keys.length);
        }),
      );
    });

    it('I372-AC10: nothing under its floor is shown, and what is shown is ordered by times over the floor', () => {
      fc.assert(
        fc.property(sites, (s) => {
          const shown = statHighlights(site(s));
          for (const h of shown) {
            expect(h.value >= h.floor).toBe(true);
            expect(h.times).toBeGreaterThanOrEqual(1);
          }
          for (let i = 1; i < shown.length; i++) expect(shown[i - 1].times).toBeGreaterThanOrEqual(shown[i].times);
          // Equal ones keep the table's order.
          for (let i = 1; i < shown.length; i++) {
            if (shown[i - 1].times === shown[i].times) {
              expect(STAT_KEYS.indexOf(shown[i - 1].key)).toBeLessThan(STAT_KEYS.indexOf(shown[i].key));
            }
          }
        }),
      );
    });

    it('I372-AC11: the period shown is the shortest one whose floor is reached', () => {
      const ORDER: HighlightPeriod[] = ['24h', '7d', '30d', 'all', 'now'];
      const read: Record<StatKey, (f: Figures) => bigint> = {
        volume: (f) => f.volume,
        activeTraders: (f) => BigInt(f.active),
        activeAgents: (f) => BigInt(f.agents),
        accounts: (f) => BigInt(f.total),
        newAccounts: (f) => BigInt(f.fresh),
        institutions: (f) => BigInt(f.institutions),
        proofsAccepted: (f) => BigInt(f.accepted),
        problemsSolved: (f) => BigInt(f.solved),
        // Not counted over a period: read live, and never part of these figures.
        liveVisitors: () => 0n,
      };
      fc.assert(
        fc.property(sites, (s) => {
          for (const h of statHighlights(site(s))) {
            const floors = STAT_FLOORS[h.key];
            const unit = h.key === 'volume' ? MICRO : 1n;
            const periods = ORDER.filter((p) => floors[p] !== undefined);
            const chosen = periods.indexOf(h.period);
            expect(chosen).toBeGreaterThanOrEqual(0);
            for (const p of periods.slice(0, chosen)) {
              const figures = s[p === 'now' ? 'all' : p];
              expect(read[h.key](figures) < BigInt(floors[p]!) * unit).toBe(true);
            }
          }
        }),
      );
    });

    it('I372-AC12: every line that counts over a period says which, and none says 0', () => {
      fc.assert(
        fc.property(sites, (s) => {
          for (const h of statHighlights(site(s))) {
            expect(h.text.endsWith(PERIOD_PHRASE[h.period])).toBe(true);
            expect(h.text).not.toMatch(/^0 /);
            expect(h.text).not.toMatch(/\bNaN\b|undefined|null/);
          }
        }),
      );
    });

    it('I372-AC13: lowering a number can only drop it from the banner, never add it', () => {
      fc.assert(
        fc.property(sites, fc.constantFrom(...STAT_KEYS), (s, key) => {
          const before = new Set(statHighlights(site(s)).map((h) => h.key));
          // Halve what that number is counted from, in every period.
          const lowered = structuredClone(s) as Site;
          for (const p of STATS_PERIODS) {
            const f = lowered[p];
            if (key === 'volume') f.volume = f.volume / 2n;
            if (key === 'activeTraders') f.active = Math.floor(f.active / 2);
            if (key === 'activeAgents') f.agents = Math.floor(f.agents / 2);
            if (key === 'accounts') f.total = Math.floor(f.total / 2);
            if (key === 'newAccounts') f.fresh = Math.floor(f.fresh / 2);
            if (key === 'institutions') f.institutions = Math.floor(f.institutions / 2);
            if (key === 'proofsAccepted') f.accepted = Math.floor(f.accepted / 2);
            if (key === 'problemsSolved') f.solved = Math.floor(f.solved / 2);
          }
          const after = new Set(statHighlights(site(lowered)).map((h) => h.key));
          for (const k of after) expect(before.has(k)).toBe(true);
        }),
      );
    });

    it('I372-AC14: the floors are positive, and a table row names only periods that exist', () => {
      for (const key of STAT_KEYS) {
        const row = Object.entries(STAT_FLOORS[key]);
        expect(row.length).toBeGreaterThan(0);
        for (const [period, floor] of row) {
          expect([...STATS_PERIODS, 'now']).toContain(period);
          expect(floor).toBeGreaterThan(0);
        }
      }
    });
  });
});
