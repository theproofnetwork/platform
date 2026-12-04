import { describe, expect, it } from 'vitest';
import {
  averageGainMicro,
  comparePath,
  DEFAULT_INSTITUTION_SORT,
  institutionOfSegment,
  institutionPath,
  institutionRows,
  namesToCompare,
  ranksOf,
  totalsOf,
  type AccountFigures,
  type InstitutionTotals,
} from '@/lib/institutions';

/** Issue #362: what an institution's accounts add up to, its average, and how institutions sort and rank. */

const U = 1_000_000n;

const account = (
  institution: string,
  netWorth: bigint,
  funded = 1000n * U,
  proofs = 0,
  volume = 0n,
): AccountFigures => ({
  institution,
  netWorthMicro: netWorth * U,
  fundedMicro: funded,
  proofs,
  volumeMicro: volume * U,
});

const total = (name: string, traders: number, gain: bigint, proofs = 0): InstitutionTotals => ({
  name,
  traders,
  gainMicro: gain * U,
  proofs,
  volumeMicro: 0n,
});

describe('what the accounts of an institution add up to (#362)', () => {
  it('F-362-AC1: sums each account’s gain (net worth minus what it was given), proofs and volume, per institution', () => {
    const totals = totalsOf([
      account('ETH Zurich', 1200n, 1000n * U, 2, 50n),
      account('ETH Zurich', 900n, 1000n * U, 1, 30n),
      account('EPFL', 1010n, 1000n * U, 0, 5n),
    ]);
    expect(totals).toEqual([
      { name: 'EPFL', traders: 1, gainMicro: 10n * U, proofs: 0, volumeMicro: 5n * U },
      { name: 'ETH Zurich', traders: 2, gainMicro: 100n * U, proofs: 3, volumeMicro: 80n * U },
    ]);
    // A loss is part of the sum, as for a trader.
    expect(totalsOf([account('A', 400n), account('A', 1300n)])[0].gainMicro).toBe(-300n * U);
    expect(totalsOf([])).toEqual([]);
  });

  it('F-362-AC1: the average is the total over its traders, rounded to the nearest micro-unit, halves away from zero', () => {
    expect(averageGainMicro({ gainMicro: 1000n, traders: 3 })).toBe(333n);
    expect(averageGainMicro({ gainMicro: 1001n, traders: 2 })).toBe(501n);
    expect(averageGainMicro({ gainMicro: -1001n, traders: 2 })).toBe(-501n);
    expect(averageGainMicro({ gainMicro: 0n, traders: 4 })).toBe(0n);
    expect(averageGainMicro({ gainMicro: 5n, traders: 0 })).toBe(0n);
    // One trader: the institution's average is that trader's gain.
    expect(averageGainMicro({ gainMicro: 77n * U, traders: 1 })).toBe(77n * U);
  });
});

describe('sorting and ranking institutions (#362)', () => {
  // Big has the most in total, Small the most per trader, Mid the most proofs.
  const field = [
    total('Big University', 10, 1000n, 1),
    total('Small College', 2, 600n, 0),
    total('Mid Institute', 5, 700n, 9),
  ];
  const names = (rows: { name: string }[]) => rows.map((r) => r.name);

  it('F-362-AC3: the total gain is the default order; the average gain per trader is another', () => {
    expect(DEFAULT_INSTITUTION_SORT).toBe('total');
    const rows = institutionRows(field);
    expect(names(rows)).toEqual(['Big University', 'Mid Institute', 'Small College']);
    expect(rows.map((r) => r.rank)).toEqual([1, 2, 3]);
    expect(rows[0].gainMicro).toBe(1000n * U);
    expect(rows).toEqual(institutionRows(field, 'total'));
    // By the average per trader, the small one is first.
    const byAverage = institutionRows(field, 'average');
    expect(names(byAverage)).toEqual(['Small College', 'Mid Institute', 'Big University']);
    expect(byAverage[0].averageGainMicro).toBe(300n * U);
    expect(byAverage[2].averageGainMicro).toBe(100n * U);
  });

  it('F-362-AC3: sorts by total gain and by accepted proofs, each the most first', () => {
    expect(names(institutionRows(field, 'total'))).toEqual(['Big University', 'Mid Institute', 'Small College']);
    expect(names(institutionRows(field, 'proofs'))).toEqual(['Mid Institute', 'Big University', 'Small College']);
  });

  it('F-362-AC3: the other direction lists the same ranks the least first', () => {
    const rows = institutionRows(field, 'total', 'asc');
    expect(names(rows)).toEqual(['Small College', 'Mid Institute', 'Big University']);
    expect(rows.map((r) => r.rank)).toEqual([3, 2, 1]);
  });

  it('F-362-AC3: the order is decided on exact figures, not on rounded averages', () => {
    // 1000/3 = 333.33.. and 667/2 = 333.5: equal once rounded to the unit, but the second is more.
    const close = [total('Three', 3, 1000n), total('Two', 2, 667n)];
    expect(institutionRows(close, 'average').map((r) => r.name)).toEqual(['Two', 'Three']);
    // The exact fractions, in micro-units: 1/3 against 1/3 is a tie.
    const tie = [
      { name: 'B', traders: 3, gainMicro: 1n, proofs: 0, volumeMicro: 0n },
      { name: 'A', traders: 6, gainMicro: 2n, proofs: 0, volumeMicro: 0n },
    ];
    expect(institutionRows(tie, 'average').map((r) => [r.name, r.rank])).toEqual([
      ['A', 1],
      ['B', 1],
    ]);
  });

  it('F-362-AC3: a tie shares the place and is listed by name; the next place follows the tie', () => {
    const rows = institutionRows(
      [total('C', 1, 0n, 4), total('A', 1, 0n, 4), total('B', 1, 0n, 7), total('D', 1, 0n, 0)],
      'proofs',
    );
    expect(rows.map((r) => [r.name, r.rank])).toEqual([
      ['B', 1],
      ['A', 2],
      ['C', 2],
      ['D', 4],
    ]);
  });

  it('F-362-AC3, #78: the amounts shown are rounded to two significant figures, the order is not', () => {
    const [row] = institutionRows([
      { name: 'One', traders: 1, gainMicro: 123_456_789n, proofs: 3, volumeMicro: 987_654_321n },
    ]);
    // 123.456789 → 120, volume 987.65 → 980 (down, as the traders’ volume is).
    expect(row.gainMicro).toBe(120_000_000n);
    expect(row.averageGainMicro).toBe(120_000_000n);
    expect(row.volumeMicro).toBe(980_000_000n);
    expect(row.proofs).toBe(3);
    // Nothing in a row says how many trades or markets there were.
    expect(Object.keys(row).sort()).toEqual(
      ['averageGainMicro', 'gainMicro', 'name', 'proofs', 'rank', 'traders', 'volumeMicro'].sort(),
    );
  });

  it('F-362-AC1: an institution’s place under each order, out of how many; none for one not among them', () => {
    expect(ranksOf(field, 'Mid Institute')).toEqual({ average: 2, total: 2, proofs: 1, of: 3 });
    expect(ranksOf(field, 'Big University')).toEqual({ average: 3, total: 1, proofs: 2, of: 3 });
    expect(ranksOf(field, 'Nowhere')).toBeNull();
  });
});

describe('addresses of institutions (#362)', () => {
  it('F-362-AC1: an institution’s page is its name as one path segment', () => {
    expect(institutionPath('ETH Zurich')).toBe('/institutions/ETH%20Zurich');
    expect(institutionPath('Université de Genève')).toBe('/institutions/Universit%C3%A9%20de%20Gen%C3%A8ve');
    expect(institutionPath('A/B & C')).toBe('/institutions/A%2FB%20%26%20C');
  });

  it('F-362-AC1: the segment names the institution whether it comes decoded or not; one that is none, no one', () => {
    const names = ['ETH Zurich', '100% Real', 'A/B'];
    expect(institutionOfSegment('ETH%20Zurich', names)).toBe('ETH Zurich');
    expect(institutionOfSegment('ETH Zurich', names)).toBe('ETH Zurich');
    expect(institutionOfSegment('A%2FB', names)).toBe('A/B');
    // A name with a `%` is matched as it is, before any decoding; a bad escape names nothing and breaks nothing.
    expect(institutionOfSegment('100% Real', names)).toBe('100% Real');
    expect(institutionOfSegment('%E0%A4%A', names)).toBeNull();
    expect(institutionOfSegment('Nowhere', names)).toBeNull();
  });

  it('F-362-AC2: the comparison names up to four, under a, b, c and d, without blanks or repeats', () => {
    expect(comparePath(['ETH Zurich', 'EPFL'])).toBe('/institutions/compare?a=ETH+Zurich&b=EPFL');
    expect(comparePath([])).toBe('/institutions/compare');
    expect(comparePath(['1', '2', '3', '4', '5'])).toBe('/institutions/compare?a=1&b=2&c=3&d=4');
    expect(namesToCompare({ a: ' EPFL ', b: '', c: 'EPFL', d: ['ETH Zurich', 'x'] })).toEqual(['EPFL', 'ETH Zurich']);
    expect(namesToCompare({})).toEqual([]);
    expect(namesToCompare({ a: 'x'.repeat(500) })[0]).toHaveLength(200);
  });
});
