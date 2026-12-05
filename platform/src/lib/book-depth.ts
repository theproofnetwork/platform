/**
 * The book's depth as rows for a page (issue #219, `specs/market-maker.md` sections 3 and 7): pure functions that turn
 * the depth the API gives (`GET /markets/{id}/book`: shares by level, the maker's apart from other people's and the
 * viewer's own) into the rows the depth view draws. Display only: shares are `bigint` micro-shares and are never
 * turned into money here; the only floats are the share of a bar's width.
 *
 * ## The picture
 *
 * The API lists **asks** (shares a buyer of YES can take, the cheapest level first) and **bids** (shares a seller of
 * YES can sell into, the dearest first). A level is a YES price in whole percent: where a limit order starts to meet
 * the shares there. The price sits between the two lists, so a list that starts at the price and goes away from it
 * is the natural way to read each. The maker's levels between the opening price (50%) and the price are **taken**:
 * the maker sold there and now offers to buy back at the same price. Levels beyond the price are open. A level the
 * maker has nothing at (it stepped back, #219 step 10) simply has no maker part.
 *
 * Nobody's identity is here: other people's orders arrive summed, and the viewer's own are a second number.
 *
 * ## One place for the level's unit
 *
 * A level is 1% today and may become 0.1% (a limit order's tick). Every label and every threshold that depends on it
 * is made from {@link LEVEL_PER_PCT}, {@link levelPct} and {@link levelLabel}; nothing else in the pages turns a level
 * into a percent.
 */

/** How many levels there are in one percentage point of YES price. */
export const LEVEL_PER_PCT = 1;

/** A level as a YES price in percent. */
export const levelPct = (level: number): number => level / LEVEL_PER_PCT;

/** A level as a label: `63%`; with finer levels, `62.5%`. */
export function levelLabel(level: number): string {
  return `${Number(levelPct(level).toFixed(1))}%`;
}

/** The levels from `from` to `to` as a label: `61–70%`; one level alone is `63%`. */
export function levelRangeLabel(from: number, to: number): string {
  return from === to ? levelLabel(from) : `${Number(levelPct(from).toFixed(1))}–${levelLabel(to)}`;
}

/** The opening price, 50%: levels between it and the price are the ones the maker has traded. */
export const OPENING_LEVEL = 50 * LEVEL_PER_PCT;

export type Side = 'ask' | 'bid';

/** One level of a side, as the API gives it, with the shares as `bigint`. */
export interface DepthLevel {
  readonly level: number;
  readonly makerMicro: bigint;
  readonly othersMicro: bigint;
  readonly ownMicro: bigint;
}

/** The API's depth: asks cheapest first, bids dearest first. */
export interface DepthInput {
  readonly asks: readonly DepthLevel[];
  readonly bids: readonly DepthLevel[];
}

/** One row of the view: a level, or (grouped) a band of levels, on one side. */
export interface DepthRow {
  readonly key: string;
  readonly side: Side;
  /** The levels it spans, `from <= to`; equal for a single level. */
  readonly from: number;
  readonly to: number;
  /** Shares the maker offers here that it has traded: it sold there and offers to buy back. */
  readonly makerTakenMicro: bigint;
  /** Shares the maker offers here that nobody has taken yet. */
  readonly makerOpenMicro: bigint;
  /** Shares other people offer here (the viewer's own not included). */
  readonly othersMicro: bigint;
  /** Shares the viewer offers here. */
  readonly yoursMicro: bigint;
}

/** Nearest the price first, as the API lists them. */
export interface DepthRows {
  readonly asks: DepthRow[];
  readonly bids: DepthRow[];
}

/** Whether the maker's part of a level on this side was traded: it lies between the opening price and the price. */
export function isTaken(side: Side, level: number): boolean {
  return side === 'ask' ? level <= OPENING_LEVEL : level >= OPENING_LEVEL;
}

function rowOf(side: Side, row: DepthLevel): DepthRow {
  const taken = isTaken(side, row.level);
  return {
    key: `${side}-${row.level}`,
    side,
    from: row.level,
    to: row.level,
    makerTakenMicro: taken ? row.makerMicro : 0n,
    makerOpenMicro: taken ? 0n : row.makerMicro,
    othersMicro: row.othersMicro,
    yoursMicro: row.ownMicro,
  };
}

/** The rows of the depth, one per level, nearest the price first on each side. Levels with nothing are dropped. */
export function depthRows(input: DepthInput): DepthRows {
  const has = (row: DepthLevel) => row.makerMicro > 0n || row.othersMicro > 0n || row.ownMicro > 0n;
  return {
    asks: input.asks.filter(has).map((row) => rowOf('ask', row)),
    bids: input.bids.filter(has).map((row) => rowOf('bid', row)),
  };
}

/** The `n` rows of each side nearest the price. `n` below 1 keeps one. */
export function nearest(rows: DepthRows, n: number): DepthRows {
  const keep = Math.max(1, Math.floor(n));
  return { asks: rows.asks.slice(0, keep), bids: rows.bids.slice(0, keep) };
}

/**
 * The rows summed in bands of `widthPct` percentage points: levels 1–10, 11–20 and so on, per side, so the whole book
 * is about ten rows a side. Shares add, the taken and open parts of the maker's each on their own, so a band across
 * the opening price shows what part of the maker's offer was traded. The order stays nearest the price first.
 */
export function groupRows(rows: DepthRows, widthPct: number): DepthRows {
  const width = Math.max(1, Math.floor(widthPct)) * LEVEL_PER_PCT;
  const bandOf = (row: DepthRow) => Math.floor((row.from - 1) / width);
  const group = (list: DepthRow[]): DepthRow[] => {
    const bands = new Map<number, DepthRow[]>();
    for (const row of list) bands.set(bandOf(row), [...(bands.get(bandOf(row)) ?? []), row]);
    return [...bands.entries()].map(([band, members]) => ({
      key: `${members[0].side}-band-${band}`,
      side: members[0].side,
      from: Math.min(...members.map((r) => r.from)),
      to: Math.max(...members.map((r) => r.to)),
      makerTakenMicro: members.reduce((sum, r) => sum + r.makerTakenMicro, 0n),
      makerOpenMicro: members.reduce((sum, r) => sum + r.makerOpenMicro, 0n),
      othersMicro: members.reduce((sum, r) => sum + r.othersMicro, 0n),
      yoursMicro: members.reduce((sum, r) => sum + r.yoursMicro, 0n),
    }));
  };
  return { asks: group(rows.asks), bids: group(rows.bids) };
}

/** Everything offered on a row, in micro-shares. */
export const rowTotal = (row: DepthRow): bigint =>
  row.makerTakenMicro + row.makerOpenMicro + row.othersMicro + row.yoursMicro;

/** The widest row of what is drawn: the bars' common scale. */
export function widest(rows: DepthRows): bigint {
  return [...rows.asks, ...rows.bids].reduce((max, row) => (rowTotal(row) > max ? rowTotal(row) : max), 0n);
}

/** A bar as parts of the track's width, in percent. They add to at most 100. */
export interface BarParts {
  readonly makerTaken: number;
  readonly makerOpen: number;
  readonly others: number;
  readonly yours: number;
}

/** Narrowest a part that is there is drawn, in percent of the track: a sliver is still seen. */
const SLIVER = 1.5;

/**
 * A row's bar against the widest row (`max`), in percent of the track. Linear, so a bar says how much there is; a part
 * that is there but would be thinner than a sliver is drawn as one, and the parts shrink together if that makes the
 * bar wider than the track.
 */
export function barParts(row: DepthRow, max: bigint): BarParts {
  if (max <= 0n) return { makerTaken: 0, makerOpen: 0, others: 0, yours: 0 };
  const share = (micro: bigint) => (micro > 0n ? (Number(micro) / Number(max)) * 100 : 0);
  const drawn = [row.makerTakenMicro, row.makerOpenMicro, row.othersMicro, row.yoursMicro]
    .map(share)
    .map((w) => (w > 0 ? Math.max(w, SLIVER) : 0));
  const sum = drawn.reduce((a, b) => a + b, 0);
  const fit = sum > 100 ? 100 / sum : 1;
  const [makerTaken, makerOpen, others, yours] = drawn.map((w) => Math.round(w * fit * 10) / 10);
  return { makerTaken, makerOpen, others, yours };
}

/**
 * The same book seen from the NO side: a NO order at n meets what a YES order at 100 - n meets, so every level is
 * 100 - level, the YES bids become the NO asks and the YES asks the NO bids. Nothing is added or lost, and the order
 * stays nearest the price first.
 */
export function mirrorDepth(input: DepthInput): DepthInput {
  const flip = (l: DepthLevel): DepthLevel => ({ ...l, level: 100 * LEVEL_PER_PCT - l.level });
  return { asks: input.bids.map(flip), bids: input.asks.map(flip) };
}

/** A row with the shares offered from the price out to it, itself included. */
export interface CumulativeRow {
  readonly row: DepthRow;
  /** The maker’s part of that sum. */
  readonly makerMicro: bigint;
  /** The viewer’s own part of that sum. */
  readonly yoursMicro: bigint;
  readonly totalMicro: bigint;
}

/** The running sums of a side listed nearest the price first. */
export function cumulative(rows: readonly DepthRow[]): CumulativeRow[] {
  let maker = 0n;
  let yours = 0n;
  let total = 0n;
  return rows.map((row) => {
    maker += row.makerTakenMicro + row.makerOpenMicro;
    yours += row.yoursMicro;
    total += rowTotal(row);
    return { row, makerMicro: maker, yoursMicro: yours, totalMicro: total };
  });
}

/** The bar of a cumulative row against the largest total drawn: its whole width and the maker’s and the viewer’s parts of it, in percent. */
export function cumulativeBar(row: CumulativeRow, max: bigint): { width: number; maker: number; yours: number } {
  if (max <= 0n || row.totalMicro <= 0n) return { width: 0, maker: 0, yours: 0 };
  const w = (micro: bigint) => Math.round((Number(micro) / Number(max)) * 1000) / 10;
  return { width: w(row.totalMicro), maker: w(row.makerMicro), yours: w(row.yoursMicro) };
}

/** The gap between the best ask and the best bid in percentage points; null when a side is empty. */
export function spreadPct(rows: DepthRows): number | null {
  if (rows.asks.length === 0 || rows.bids.length === 0) return null;
  return Math.round((levelPct(rows.asks[0].from) - levelPct(rows.bids[0].to)) * 10) / 10;
}

/**
 * What the bars of one book view are drawn against: the largest single level, but not above the level at the 90th
 * percentile when one giant order would flatten the rest (that bar then runs the full width).
 */
export function barScale(rows: readonly DepthRow[]): bigint {
  const sizes = rows.map(rowTotal).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (sizes.length === 0) return 0n;
  return sizes[Math.floor((sizes.length - 1) * 0.9)];
}

/** The bar of one level, from that level's own size (not the running total): its width and the viewer's part of it, in percent, the viewer's part as a share of the bar. */
export function levelBar(row: DepthRow, scale: bigint): { width: number; yours: number } {
  const total = rowTotal(row);
  if (scale <= 0n || total <= 0n) return { width: 0, yours: 0 };
  const width = Math.min(100, Math.round((Number(total) / Number(scale)) * 1000) / 10);
  return { width, yours: Math.round((Number(row.yoursMicro) / Number(total)) * 1000) / 10 };
}
