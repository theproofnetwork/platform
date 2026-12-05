import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { bookForCollateral, reach } from '@/lib/book';
import {
  barParts,
  barScale,
  levelBar,
  cumulative,
  cumulativeBar,
  mirrorDepth,
  spreadPct,
  depthRows,
  groupRows,
  isTaken,
  levelLabel,
  levelRangeLabel,
  nearest,
  OPENING_LEVEL,
  rowTotal,
  widest,
  type DepthLevel,
  type DepthRow,
} from '@/lib/book-depth';
import { levelsOf } from '@/lib/book-levels';

/**
 * Issue #219: the rows of the book's depth view, apart from the page. The depth is what `GET /markets/{id}/book` gives:
 * asks cheapest first, bids dearest first, by whole-percent level, the maker's shares apart from other people's.
 */

const M = 1_000_000n;
/** A level with its shares in whole shares. */
const level = (n: number, maker = 0, others = 0, own = 0): DepthLevel => ({
  level: n,
  makerMicro: BigInt(maker) * M,
  othersMicro: BigInt(others) * M,
  ownMicro: BigInt(own) * M,
});

describe('F-219-depth-labels: a level is a price in percent, made in one place', () => {
  it('labels a level, and a range of levels', () => {
    expect(levelLabel(63)).toBe('63%');
    expect(levelLabel(1)).toBe('1%');
    expect(levelRangeLabel(61, 70)).toBe('61–70%');
    expect(levelRangeLabel(63, 63)).toBe('63%');
  });
});

describe('F-219-depth-rows: the API’s levels as rows', () => {
  it('keeps the order (nearest the price first), drops the levels with nothing, and marks the viewer’s own', () => {
    const rows = depthRows({
      asks: [level(51, 6, 2, 1), level(52, 0, 0, 0), level(53, 5)],
      bids: [level(50, 4), level(49, 0, 3)],
    });
    expect(rows.asks.map((r) => r.from)).toEqual([51, 53]);
    expect(rows.bids.map((r) => r.from)).toEqual([50, 49]);
    const first = rows.asks[0];
    expect(first.makerOpenMicro).toBe(6n * M);
    expect(first.othersMicro).toBe(2n * M);
    expect(first.yoursMicro).toBe(1n * M);
    expect(rowTotal(first)).toBe(9n * M);
  });

  it('F-219-depth-taken: the maker’s part is traded where the level lies between the opening price and the price', () => {
    // An ask at or below 50% is a NO level the price has passed; a bid at or above it is a YES level it has passed.
    expect(isTaken('ask', OPENING_LEVEL)).toBe(true);
    expect(isTaken('ask', 51)).toBe(false);
    expect(isTaken('bid', OPENING_LEVEL)).toBe(true);
    expect(isTaken('bid', 49)).toBe(false);
    const rows = depthRows({ asks: [level(50, 3), level(51, 4)], bids: [level(50, 2), level(49, 5)] });
    expect(rows.asks.map((r) => [r.makerTakenMicro, r.makerOpenMicro])).toEqual([
      [3n * M, 0n],
      [0n, 4n * M],
    ]);
    expect(rows.bids.map((r) => [r.makerTakenMicro, r.makerOpenMicro])).toEqual([
      [2n * M, 0n],
      [0n, 5n * M],
    ]);
  });

  it('F-219-depth-taken: against the real book, the taken shares are exactly the maker’s position', () => {
    // What the server builds from `makers/book.ts`'s `levels`: an ask at its price rounded up, a bid rounded down.
    const book = bookForCollateral(100n * M);
    const { up, down } = reach(book);
    const ceilPct = (num: bigint, den: bigint) => Number((num * 100n + den - 1n) / den);
    const floorPct = (num: bigint, den: bigint) => Number((num * 100n) / den);
    const side = (d: bigint, direction: 'up' | 'down'): DepthLevel[] => {
      const out = new Map<number, bigint>();
      for (const l of levelsOf(book, d, direction)) {
        const at = direction === 'up' ? ceilPct(l.priceNum, l.priceDen) : floorPct(l.priceNum, l.priceDen);
        out.set(at, (out.get(at) ?? 0n) + l.sizeMicro);
      }
      return [...out.entries()]
        .sort((a, b) => (direction === 'up' ? a[0] - b[0] : b[0] - a[0]))
        .map(([n, size]) => ({ level: n, makerMicro: size, othersMicro: 0n, ownMicro: 0n }));
    };
    for (const d of [0n, 12n * M, 40n * M, -25n * M, -140n * M, up - 3n * M, -down + 3n * M]) {
      const rows = depthRows({ asks: side(d, 'up'), bids: side(d, 'down') });
      const sum = (list: DepthRow[], key: 'makerTakenMicro' | 'makerOpenMicro') =>
        list.reduce((total, r) => total + r[key], 0n);
      // Past the opening price the maker has sold `d` of YES and offers it back as bids; below it, `−d` of NO.
      expect(sum(rows.bids, 'makerTakenMicro')).toBe(d > 0n ? d : 0n);
      expect(sum(rows.asks, 'makerTakenMicro')).toBe(d < 0n ? -d : 0n);
      // And nothing else is traded: what is open is what is left of the book on each side.
      expect(sum(rows.asks, 'makerOpenMicro')).toBe(up - (d > 0n ? d : 0n));
      expect(sum(rows.bids, 'makerOpenMicro')).toBe(down - (d < 0n ? -d : 0n));
    }
  });
});

describe('F-219-depth-window: the nearest levels, and the whole book in bands', () => {
  const rows = depthRows({
    asks: [51, 52, 53, 54, 55, 56, 61, 75].map((n) => level(n, 5, n === 53 ? 2 : 0)),
    bids: [50, 49, 48, 40, 31, 30, 5].map((n) => level(n, 4)),
  });

  it('keeps the n rows nearest the price on each side, and at least one', () => {
    const near = nearest(rows, 3);
    expect(near.asks.map((r) => r.from)).toEqual([51, 52, 53]);
    expect(near.bids.map((r) => r.from)).toEqual([50, 49, 48]);
    expect(nearest(rows, 0).asks).toHaveLength(1);
    expect(nearest(rows, 99).bids).toHaveLength(rows.bids.length);
  });

  it('sums the whole book in bands of ten points, nearest first, without losing a share', () => {
    const grouped = groupRows(rows, 10);
    expect(grouped.asks.map((r) => [r.from, r.to])).toEqual([
      [51, 56],
      [61, 61],
      [75, 75],
    ]);
    expect(grouped.bids.map((r) => [r.from, r.to])).toEqual([
      [48, 50],
      [31, 40],
      [30, 30],
      [5, 5],
    ]);
    const all = (r: { asks: DepthRow[]; bids: DepthRow[] }) =>
      [...r.asks, ...r.bids].reduce((t, x) => t + rowTotal(x), 0n);
    expect(all(grouped)).toBe(all(rows));
    // Other people's shares add too, in their own part.
    expect(grouped.asks[0].othersMicro).toBe(2n * M);
    expect(levelRangeLabel(grouped.asks[0].from, grouped.asks[0].to)).toBe('51–56%');
  });

  it('F-219-depth-groups: grouping any rows keeps every part’s total', () => {
    const arbLevels = fc.array(
      fc.record({
        level: fc.integer({ min: 1, max: 99 }),
        makerMicro: fc.bigInt({ min: 0n, max: 10n ** 9n }),
        othersMicro: fc.bigInt({ min: 0n, max: 10n ** 9n }),
        ownMicro: fc.bigInt({ min: 0n, max: 10n ** 9n }),
      }),
      { maxLength: 30 },
    );
    fc.assert(
      fc.property(arbLevels, arbLevels, fc.integer({ min: 1, max: 25 }), (asks, bids, width) => {
        // The API lists each level once.
        const once = (list: DepthLevel[]) => [...new Map(list.map((l) => [l.level, l])).values()];
        const plain = depthRows({ asks: once(asks), bids: once(bids) });
        const grouped = groupRows(plain, width);
        const sum = (
          list: DepthRow[],
          key: keyof Pick<DepthRow, 'makerTakenMicro' | 'makerOpenMicro' | 'othersMicro' | 'yoursMicro'>,
        ) => list.reduce((t, r) => t + r[key], 0n);
        for (const key of ['makerTakenMicro', 'makerOpenMicro', 'othersMicro', 'yoursMicro'] as const) {
          expect(sum(grouped.asks, key)).toBe(sum(plain.asks, key));
          expect(sum(grouped.bids, key)).toBe(sum(plain.bids, key));
        }
        expect(grouped.asks.length).toBeLessThanOrEqual(plain.asks.length);
      }),
    );
  });
});

describe('F-219-depth-bars: widths against the widest row', () => {
  const row = (maker: bigint, others = 0n, yours = 0n, taken = 0n): DepthRow => ({
    key: 'k',
    side: 'ask',
    from: 51,
    to: 51,
    makerTakenMicro: taken * M,
    makerOpenMicro: maker * M,
    othersMicro: others * M,
    yoursMicro: yours * M,
  });

  it('draws shares in proportion, so the widest row fills the track', () => {
    const a = row(10n, 10n);
    const b = row(5n);
    const max = widest({ asks: [a, b], bids: [] });
    expect(max).toBe(20n * M);
    expect(barParts(a, max)).toEqual({ makerTaken: 0, makerOpen: 50, others: 50, yours: 0 });
    expect(barParts(b, max)).toEqual({ makerTaken: 0, makerOpen: 25, others: 0, yours: 0 });
  });

  it('draws a part that is there as at least a sliver, and never more than the track', () => {
    const parts = barParts(row(1000n, 0n, 1n), 1000n * M + M);
    expect(parts.yours).toBeGreaterThanOrEqual(1.5);
    expect(parts.makerOpen + parts.yours).toBeLessThanOrEqual(100);
    expect(barParts(row(0n), 0n)).toEqual({ makerTaken: 0, makerOpen: 0, others: 0, yours: 0 });
  });

  it('F-219-depth-bars: a bar never passes 100%, whatever the parts', () => {
    fc.assert(
      fc.property(
        fc.tuple(...Array.from({ length: 4 }, () => fc.bigInt({ min: 0n, max: 10n ** 12n }))),
        fc.bigInt({ min: 1n, max: 10n ** 13n }),
        ([taken, open, others, yours], max) => {
          const parts = barParts(
            {
              key: 'k',
              side: 'bid',
              from: 1,
              to: 1,
              makerTakenMicro: taken,
              makerOpenMicro: open,
              othersMicro: others,
              yoursMicro: yours,
            },
            max,
          );
          const total = parts.makerTaken + parts.makerOpen + parts.others + parts.yours;
          // Rounded to a tenth of a percent a part, so a hair over is the rounding.
          expect(total).toBeLessThanOrEqual(100.4);
          for (const w of Object.values(parts)) expect(w).toBeGreaterThanOrEqual(0);
        },
      ),
    );
  });
});

describe('the order book view', () => {
  const lvl = (level: number, makerMicro: bigint, othersMicro = 0n, ownMicro = 0n) => ({
    level,
    makerMicro,
    othersMicro,
    ownMicro,
  });

  it('mirrors the book for NO: price 100 - p, asks and bids swapped', () => {
    const input = { asks: [lvl(60, 5n), lvl(61, 3n)], bids: [lvl(58, 2n, 1n), lvl(57, 4n)] };
    const m = mirrorDepth(input);
    expect(m.asks.map((l) => l.level)).toEqual([42, 43]);
    expect(m.bids.map((l) => l.level)).toEqual([40, 39]);
    expect(m.asks[0].makerMicro).toBe(2n);
    expect(m.bids[0].makerMicro).toBe(5n);
    // Mirroring twice gives the book back.
    expect(mirrorDepth(m)).toEqual(input);
  });

  it('sums a side from the price outward and sizes the bars against the largest', () => {
    const rows = depthRows({ asks: [lvl(60, 4n, 2n), lvl(61, 0n, 4n)], bids: [] }).asks;
    const [a, b] = cumulative(rows);
    expect([a.totalMicro, b.totalMicro]).toEqual([6n, 10n]);
    expect([a.makerMicro, b.makerMicro]).toEqual([4n, 4n]);
    expect(cumulativeBar(b, 10n)).toEqual({ width: 100, maker: 40, yours: 0 });
    expect(cumulativeBar(a, 0n)).toEqual({ width: 0, maker: 0, yours: 0 });
  });

  it('gives the spread, or nothing when a side is empty', () => {
    expect(spreadPct(depthRows({ asks: [lvl(60, 1n)], bids: [lvl(59, 1n)] }))).toBe(1);
    expect(spreadPct(depthRows({ asks: [lvl(60, 1n)], bids: [] }))).toBeNull();
  });
});

describe('F-219-depth-own-bar: an own order colours only the level it rests at', () => {
  it('the own part is drawn at that level alone, from the level size, not the running total', () => {
    const rows = depthRows({
      asks: [],
      bids: [level(26, 7, 0, 100), level(25, 7), level(24, 7), level(23, 7)],
    }).bids;
    const scale = barScale(rows);
    const bars = rows.map((r) => levelBar(r, scale));
    expect(bars[0].yours).toBeGreaterThan(90);
    expect(bars.slice(1).map((b) => b.yours)).toEqual([0, 0, 0]);
    expect(bars[0].width).toBe(100);
  });

  it('one giant order does not flatten the others: the scale is capped at the 90th percentile level', () => {
    const rows = depthRows({
      asks: [],
      bids: Array.from({ length: 10 }, (_, i) => level(40 - i, i === 0 ? 1000 : 10)),
    }).bids;
    const scale = barScale(rows);
    expect(levelBar(rows[0], scale).width).toBe(100);
    expect(levelBar(rows[5], scale).width).toBe(100);
  });
});
