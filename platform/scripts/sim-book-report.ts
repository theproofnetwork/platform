import { bForCollateral, boundaryPositions } from '@/lib/book';
import {
  COLLATERAL_MICRO,
  PRESETS,
  TOP,
  bookMarkets,
  boundaryBook,
  neededCell,
  orderLevels,
  repaymentCell,
  replay,
  roundTripBp,
  shadowMarkets,
  shareOver,
  standardSpacings,
  summarize,
  sweepFromPrice,
  uniformPrices,
  washCell,
  washCycleBp,
  worstChordGapMicro,
  KINDS,
  type MarketRun,
  type Replay,
} from './sim-book-lib';

/**
 * The four scenarios of the book simulation (issue #219) as tables, from a seed. `scripts/sim-book.ts` prints them;
 * `tests/unit/sim-book.test.ts` runs them small. Every number is a function of `seed` and `markets` (and `scale`, which
 * only the test changes), so a claim in a pull request is checked by running the same seed again.
 */

export interface SimOptions {
  seed: number;
  /** Markets per population: the shadow scenarios run this many, scenario 3 this many short ones (and fewer long ones). */
  markets: number;
  markdown: boolean;
  /** Scales every market's turnover; 1 for a real run, small for a test. */
  scale?: number;
}

export interface Table {
  title: string;
  head: string[];
  rows: string[][];
}

export type Block = { kind: 'h1' | 'h2' | 'p'; text: string } | { kind: 'table'; table: Table };

/** What a test can check without parsing the text. */
export interface Facts {
  fills: number;
  /** Failed checks of the spec's invariants over every spacing and every market (should be 0), and how many were made. */
  violations: number;
  checks: number;
  /** The coarsest uniform-price spacing that meets the targets, and the one recommended with a margin. */
  meetsTargets: string;
  recommended: string;
  /** The cap on levels per order picked by the rule, and the share of orders over it. */
  capLevels: number;
  capShare: number;
  /** Largest |book's own loss - the accounts' P&L + fees| over the book markets (0 when the money adds up). */
  moneyMiss: bigint;
}

export interface Sim {
  blocks: Block[];
  facts: Facts;
}

// ---------------------------------------------------------------------------
// formatting
// ---------------------------------------------------------------------------

const group = (digits: string): string => digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
const fix = (x: number, d: number): string => {
  if (!Number.isFinite(x)) return x > 0 ? 'inf' : '-';
  const s = x.toFixed(d);
  const [whole, frac] = s.split('.');
  const sign = whole.startsWith('-') ? '-' : '';
  const body = group(whole.replace('-', ''));
  return `${sign}${body}${frac === undefined ? '' : `.${frac}`}`;
};
const int = (x: number): string => fix(Math.round(x), 0);
const pct = (share: number, d = 1): string => `${fix(share * 100, d)}%`;
const cr = (micro: number, d = 2): string => fix(micro / 1e6, d);
const yesNo = (ok: boolean): string => (ok ? 'yes' : 'no');

export function renderTable(t: Table, markdown: boolean): string {
  if (markdown) {
    const line = (cells: string[]): string => `| ${cells.join(' | ')} |`;
    const rule = t.head.map((_, i) => (i === 0 ? '---' : '---:'));
    return [`**${t.title}**`, '', line(t.head), line(rule), ...t.rows.map(line)].join('\n');
  }
  const widths = t.head.map((h, i) => Math.max(h.length, ...t.rows.map((r) => r[i].length)));
  const line = (cells: string[]): string =>
    cells.map((c, i) => (i === 0 ? c.padEnd(widths[i]) : c.padStart(widths[i]))).join('  ');
  return [t.title, line(t.head), widths.map((w) => '-'.repeat(w)).join('  '), ...t.rows.map(line)].join('\n');
}

export function renderSim(sim: Sim, markdown: boolean): string {
  const out: string[] = [];
  for (const block of sim.blocks) {
    if (block.kind === 'table') out.push(renderTable(block.table, markdown));
    else if (block.kind === 'p') out.push(block.text);
    else if (markdown) out.push(`${block.kind === 'h1' ? '#' : '##'} ${block.text}`);
    else out.push(block.kind === 'h1' ? `=== ${block.text} ===` : `--- ${block.text} ---`);
  }
  return `${out.join('\n\n')}\n`;
}

// ---------------------------------------------------------------------------
// the run
// ---------------------------------------------------------------------------

/** The targets of scenario 2, in basis points of a fill's value, and the margin asked of the recommendation. */
const TARGET_MEAN_BP = 1;
const TARGET_P99_BP = 10;
const MARGIN = 2.5;
/** The share of orders a cap may cut, and the caps tried (levels per order). */
const CAP_SHARE = 0.01;
const CAPS = [25, 50, 100, 250, 490];
const FEES = [0, 25, 50, 100];
/** Honest round trip allowed at 50%, in bp of the trade, and the least a wash cycle must cost at 50% in bp of its volume (20 bp: a 1,000-credit grant pays for at most 500,000 credits of washing). */
const ROUND_TRIP_MAX_BP = 100;
const WASH_MIN_BP = 20;

const worstRatio = (r: { mean: number; p99: number }): number =>
  Math.max(r.mean / TARGET_MEAN_BP, r.p99 / TARGET_P99_BP);

export function runSim(options: SimOptions): Sim {
  const { seed, markets } = options;
  const scale = options.scale ?? 1;
  const blocks: Block[] = [];
  const b = bForCollateral(COLLATERAL_MICRO);
  const reference = boundaryBook(b, uniformPrices(0.01));

  blocks.push({
    kind: 'h1',
    text: `Book against the LMSR: seed ${seed}, ${markets} markets, K = 100, b = ${fix(b / 1e6, 2)}`,
  });
  blocks.push({
    kind: 'p',
    text:
      `Reproduce: npm run sim:book -- --seed ${seed} --markets ${markets}. Levels are cut at ${TOP * 100}% and mirrored. ` +
      'Gap = what the book charges for a fill minus what the LMSR charges for the same fill from the same position; bp = basis points ' +
      `of the fill's value (fills under 0.01 credit left out of the bp figures). Credits are the play money; mu = micro-units.`,
  });

  // ---- the shadow markets -------------------------------------------------
  const shadow = shadowMarkets(seed, markets, scale);
  const fills = shadow.reduce((s, r) => s + r.fills.length, 0);
  const volume = shadow.reduce((s, r) => s + Number(r.volume), 0);
  const spacings = standardSpacings();
  const replays: Replay[] = spacings.map((sp) => replay(sp, shadow, true));
  const main = replays.find((r) => r.spacing.id === 'price 1%') as Replay;

  // ---- scenario 1 ---------------------------------------------------------
  blocks.push({ kind: 'h2', text: '1. The book against the LMSR, fill by fill (shadow)' });
  blocks.push({
    kind: 'p',
    text:
      `${markets} markets with noise traders (log-normal sizes), informed traders (a private probability), momentum chasers and a wash pair, ` +
      `traded against the LMSR with no fee, ${int(fills)} fills, ${fix(volume / Number(COLLATERAL_MICRO) / markets, 1)} times K of volume per market ` +
      `on average. Each fill is priced again by the spec's book (1% levels, ${main.levelsPerSide} per side) from the same position.`,
  });
  const classes: [string, (f: Replay['counted'][number]) => boolean][] = [
    ['all fills', () => true],
    ['inside one level', (f) => f.levels === 1],
    ['across level boundaries', (f) => f.levels > 1],
  ];
  const gapRows = classes.map(([label, keep]) => {
    const part = main.counted.filter(keep);
    const bp = summarize(part.map((f) => f.absBp));
    const signed = summarize(part.map((f) => f.gap));
    const absMu = summarize(part.map((f) => Math.abs(f.gap)));
    const weighted =
      part.reduce((s, f) => s + Math.abs(f.gap), 0) /
      Math.max(
        1,
        part.reduce((s, f) => s + f.value, 0),
      );
    return [
      label,
      int(part.length),
      pct(part.length / Math.max(1, main.counted.length)),
      fix(signed.mean, 0),
      fix(absMu.p99, 0),
      fix(absMu.max, 0),
      fix(bp.mean, 2),
      fix(bp.p99, 1),
      fix(bp.max, 0),
      fix(weighted * 1e4, 2),
    ];
  });
  blocks.push({
    kind: 'table',
    table: {
      title: 'Gap per fill, 1% levels',
      head: [
        'fills',
        'count',
        'share',
        'mean gap (mu)',
        'p99 |gap| (mu)',
        'max |gap| (mu)',
        'mean |gap| (bp)',
        'p99 (bp)',
        'max (bp)',
        'of volume (bp)',
      ],
      rows: gapRows,
    },
  });
  const end = summarize(main.endGap.map((e) => e.gap));
  const endBp =
    (main.endGap.reduce((s, e) => s + e.gap, 0) /
      Math.max(
        1,
        main.endGap.reduce((s, e) => s + e.volume, 0),
      )) *
    1e4;
  blocks.push({
    kind: 'p',
    text:
      `A fill inside a level pays the level's average price, so the gap is signed (the first buyer of a level pays more than the curve, the last pays less) ` +
      `and the book never holds less than the LMSR: at the end of a market it holds ${fix(end.mean, 0)} mu more on average (${fix(endBp, 2)} bp of the volume), ` +
      `at most ${fix(end.max, 0)} mu; the spec's chord gap for 1% levels is at most ${fix(worstChordGapMicro(reference), 0)} mu.`,
  });

  // the invariants, over every spacing
  const sum = (pick: (r: Replay) => number): number => replays.reduce((s, r) => s + pick(r), 0);
  const washGains = shadow.filter((r) => r.byKind.wash.pnl > 0n).length;
  const invariantRows: string[][] = [
    [
      'book cash >= LMSR cash at the position, after every fill',
      int(sum((r) => r.inv.fills)),
      int(sum((r) => r.inv.cashBelowLmsr)),
      `least margin ${fix(Math.min(...replays.map((r) => r.inv.minAbove)), 2)} mu`,
    ],
    [
      'cash at each level boundary = the LMSR integer cost',
      int(sum((r) => r.inv.boundaryChecks)),
      int(sum((r) => r.inv.boundaryMisses)),
      `all within [0, 1) mu of the exact cost, worst ${fix(Math.max(...replays.map((r) => r.inv.maxBoundaryMiss)), 4)}`,
    ],
    [
      'loss <= b ln 2',
      int(sum((r) => r.inv.fills)),
      int(sum((r) => r.inv.lossAboveBound)),
      `largest ${pct(Math.max(...replays.map((r) => r.inv.maxLossShare)), 2)} of the bound (cut at 99%: ${pct(Math.log(2 * TOP) / Math.log(2), 2)})`,
    ],
    [
      'a round trip never profits',
      int(sum((r) => r.inv.roundTrips)),
      int(sum((r) => r.inv.roundTripProfits)),
      `costliest ${Math.max(...replays.map((r) => Number(r.inv.maxRoundTripMicro)))} mu`,
    ],
    [
      'reserve = brute-force worst case',
      int(sum((r) => r.inv.reserveChecks)),
      int(sum((r) => r.inv.reserveMismatches)),
      'every level boundary and three points inside levels',
    ],
    ['a wash pair at no fee never gains', int(shadow.length), int(washGains), 'only rounding, against it'],
  ];

  // ---- scenario 2 ---------------------------------------------------------
  blocks.push({ kind: 'h2', text: '2. Granularity: how fine the levels must be' });
  blocks.push({
    kind: 'p',
    text:
      `The same ${int(fills)} fills priced by ${spacings.length} books. "price s%" has a level boundary every s points of price; the others have the same ` +
      `number of levels per side as 1%, 0.5% and 0.25% steps but spread in the log-odds (equal shares), in asin(sqrt p) (equal chord gap) or in the log of the ` +
      `cheaper price (equal relative step). A fill pays a level's average price, so its gap is up to half a level: a fraction of the cheaper outcome's price.`,
  });
  const rows2 = replays.map((r) => {
    const bp = summarize(r.counted.map((f) => f.absBp));
    const weighted =
      r.counted.reduce((s, f) => s + Math.abs(f.gap), 0) /
      Math.max(
        1,
        r.counted.reduce((s, f) => s + f.value, 0),
      );
    return { r, bp, weighted, ratio: worstRatio({ mean: bp.mean, p99: bp.p99 }) };
  });
  blocks.push({
    kind: 'table',
    table: {
      title: `Gap per fill by spacing (targets: mean |gap| <= ${TARGET_MEAN_BP} bp, p99 <= ${TARGET_P99_BP} bp)`,
      head: [
        'spacing',
        'levels/side',
        'mean |gap| (bp)',
        'p99 (bp)',
        'max (bp)',
        'of volume (bp)',
        'chord gap (cr)',
        'meets both',
        'worst / target',
      ],
      rows: rows2.map(({ r, bp, weighted, ratio }) => [
        r.spacing.id,
        int(r.levelsPerSide),
        fix(bp.mean, 2),
        fix(bp.p99, 1),
        fix(bp.max, 0),
        fix(weighted * 1e4, 2),
        fix(worstChordGapMicro(r.book) / 1e6, 4),
        yesNo(ratio <= 1),
        fix(ratio, 2),
      ]),
    },
  });
  const work = replays.map((r) => ({ r, s: summarize(r.levelsTouched) }));
  blocks.push({
    kind: 'table',
    table: {
      title:
        'What the levels cost: rows stored and rows read per order (an order reads the levels it takes a piece of, in one range read)',
      head: ['spacing', 'rows (both sides)', 'levels per order, mean', 'median', 'p99', 'max', 'orders over >1 level'],
      rows: work.map(({ r, s }) => [
        r.spacing.id,
        int(2 * r.levelsPerSide),
        fix(s.mean, 1),
        int(s.p50),
        int(s.p99),
        int(s.max),
        pct(shareOver(r.levelsTouched, 1)),
      ]),
    },
  });
  const uniform = rows2.filter(({ r }) => r.spacing.id.startsWith('price '));
  const byCoarse = [...uniform].sort((x, y) => x.r.levelsPerSide - y.r.levelsPerSide);
  const meets = byCoarse.find((x) => x.ratio <= 1);
  const recommended = byCoarse.find((x) => x.ratio <= 1 / MARGIN);
  blocks.push({
    kind: 'p',
    text:
      `Rule: the coarsest uniform-price spacing that meets both targets is ${meets ? meets.r.spacing.id : 'none of them'}; recommended, with a factor of ${MARGIN} ` +
      `to spare for other populations (worst / target <= ${fix(1 / MARGIN, 2)}): ${recommended ? recommended.r.spacing.id : 'none of them'}` +
      `${recommended ? ` (${int(recommended.r.levelsPerSide)} levels per side, ${int(2 * recommended.r.levelsPerSide)} rows)` : ''}. ` +
      "A level boundary is stored as an integer position and cash; a fill is integer arithmetic on the rows it crosses and writes only the market's position and cash.",
  });
  const chosen = recommended ?? byCoarse[byCoarse.length - 1];

  // ---- scenario 3 ---------------------------------------------------------
  blocks.push({ kind: 'h2', text: '3. The spread: what a fee repays, and what it costs' });
  blocks.push({
    kind: 'p',
    text:
      "The book is the maker, with the spec's 1% levels (a finer book is closer to the LMSR, scenario 2), and every fill pays the fee of #408, form (B): f * min(a, 1 - a) * shares, on top of a buy and out of a sale. " +
      'The creator is repaid its realised loss out of the fee pot first and never more than the loss (the pot over that goes to the treasury). Turnover is the ' +
      "volume over K. The same market (true probability, outcome, every trader's view) is traded at each fee; informed traders do not trade inside the " +
      'fee (no-trade band). Loss = what the maker pays winners less what it holds, outside K.',
  });
  const cells = PRESETS.flatMap((p) =>
    FEES.map((fee) => {
      const runs = bookMarkets(seed, p.id, markets, fee, scale, false);
      return { runs, preset: p.id, fee, cell: repaymentCell(p.id, fee, runs) };
    }),
  );
  blocks.push({
    kind: 'table',
    table: {
      title: 'Fees against the subsidy by turnover (delta in bp: 25 = 0.25%)',
      head: [
        'turnover',
        'delta',
        'markets',
        'volume (x K)',
        'fee on volume (bp)',
        'pot (% of K)',
        'markets at a loss',
        'mean loss (% of K)',
        'loss repaid',
        'repaid in full',
      ],
      rows: cells.map(({ cell: c }) => [
        c.preset,
        int(c.feeBps),
        int(c.markets),
        fix(c.turnover, 2),
        fix(c.effectiveBps, 1),
        fix(c.potShare * 100, 2),
        pct(c.lossMarkets, 0),
        fix(c.meanLossShare * 100, 1),
        pct(c.repaid),
        pct(c.fullyRepaid, 0),
      ]),
    },
  });
  const churn = cells.filter((x) => x.preset === 'churn' && x.fee > 0);
  blocks.push({
    kind: 'table',
    table: {
      title: 'Volume needed to repay (long markets, volume / K)',
      head: [
        'delta (bp)',
        'markets at a loss',
        'to repay each loss, median',
        'p90',
        'to repay all of K',
        "spec's K/delta",
      ],
      rows: churn.map(({ runs, fee }) => {
        const n = neededCell(fee, runs);
        return [int(fee), int(n.lossMarkets), fix(n.median, 0), fix(n.p90, 0), fix(n.fullK, 0), fix(10_000 / fee, 0)];
      }),
    },
  });
  blocks.push({
    kind: 'p',
    text:
      'Form (B) charges f of the cash only where the traded outcome costs at most half; where it costs more the fee is f * (1 - a) / a of the cash, ' +
      'so the fee on volume is below delta and K/delta is optimistic by the ratio of the two columns.',
  });

  const rtPrices = [0.1, 0.5, 0.9];
  const rtSpends = [1, 50];
  blocks.push({
    kind: 'table',
    table: {
      title: 'Honest round trip: buy YES with S credits and sell it back at once (cost, bp of the buy)',
      head: ['start price, S', ...FEES.map((f) => `delta ${f} bp`)],
      rows: rtPrices.flatMap((price) =>
        rtSpends.map((spend) => [
          `${price * 100}%, ${spend}`,
          ...FEES.map((f) => fix(roundTripBp(reference, price, spend, f), 1)),
        ]),
      ),
    },
  });
  const washPrices = [0.1, 0.3, 0.5, 0.7, 0.9];
  blocks.push({
    kind: 'table',
    table: {
      title:
        'Wash cycle (A buys YES, B buys NO, both sell back): cost in bp of its volume, 5 credits at the start price',
      head: ['start price', ...FEES.filter((f) => f > 0).map((f) => `delta ${f} bp`)],
      rows: washPrices.map((price) => [
        `${price * 100}%`,
        ...FEES.filter((f) => f > 0).map((f) => fix(washCycleBp(reference, price, 5, f), 1)),
      ]),
    },
  });
  const washRuns = FEES.map((fee) => ({ fee, runs: bookMarkets(seed, 'high', markets, fee, scale, true) }));
  blocks.push({
    kind: 'table',
    table: {
      title: 'Wash pair inside a market (turnover high): what it costs the owner',
      head: [
        'delta (bp)',
        'fees (bp of its volume)',
        'mean P&L per market (cr)',
        'markets it gained',
        'volume one 1,000-credit grant pays for',
        'fees a creator washing its own market gets back',
      ],
      rows: washRuns.map(({ fee, runs }) => {
        const w = washCell(fee, runs);
        return [
          int(fee),
          fix(w.feeBpsOfVolume, 1),
          fix(w.meanPnl, 4),
          int(w.gains),
          w.grantVolume === Infinity ? 'unbounded' : int(w.grantVolume),
          fee === 0 ? '-' : pct(w.creatorRefund, 0),
        ];
      }),
    },
  });

  // the money check of the book markets, now that they have been run
  const bookAll = [...cells.map((x) => x.runs), ...washRuns.map((x) => x.runs)].flat();
  const moneyChecks = bookAll.length;
  const moneyMiss = bookAll.reduce((m, r) => {
    const miss = r.conservation === null ? 0n : r.conservation < 0n ? -r.conservation : r.conservation;
    return miss > m ? miss : m;
  }, 0n);
  const moneyBad = bookAll.filter((r) => r.conservation !== 0n).length;
  invariantRows.push([
    "accounts' P&L + fee pot = the book's own loss (money adds up)",
    int(moneyChecks),
    int(moneyBad),
    `largest difference ${moneyMiss} mu`,
  ]);
  const violations = invariantRows.reduce((s, r) => s + Number(r[2].replace(/,/g, '')), 0);
  const checks = invariantRows.reduce((s, r) => s + Number(r[1].replace(/,/g, '')), 0);
  // The invariant table goes first in scenario 1, after the gap table.
  const at = blocks.findIndex((x) => x.kind === 'p' && x.text.startsWith('A fill inside a level'));
  blocks.splice(at + 1, 0, {
    kind: 'table',
    table: {
      title: `The spec's invariants, in the simulation (all ${spacings.length} spacings, every fill)`,
      head: ['claim', 'checks', 'violations', 'extreme'],
      rows: invariantRows,
    },
  });
  const pay = KINDS.map((kind) => {
    const accounts = shadow.reduce((s, r) => s + r.byKind[kind].accounts, 0);
    const pnl = shadow.reduce((s, r) => s + Number(r.byKind[kind].expectedPnl), 0);
    const vol = shadow.reduce((s, r) => s + Number(r.byKind[kind].volume), 0);
    return [kind, int(accounts), cr(pnl / Math.max(1, accounts), 3), cr(vol / Math.max(1, accounts), 1)];
  });
  blocks.splice(at + 2, 0, {
    kind: 'table',
    table: {
      title:
        'Who gains and who pays (the shadow markets, per account, credits; P&L settled at the true probability, so the luck of the outcome is out)',
      head: ['trader', 'accounts', 'expected P&L', 'mean volume'],
      rows: pay,
    },
  });

  // ---- scenario 4 ---------------------------------------------------------
  blocks.push({ kind: 'h2', text: '4. Order size and the cap' });
  const chosenStep = chosen.r.spacing.step ?? 0.001;
  const steps4 = [...new Set([0.01, 0.0025, chosenStep])].sort((x, y) => y - x);
  const books4 = steps4.map((step) => ({
    id: `${Number((step * 100).toFixed(4))}%`,
    step,
    book: boundaryBook(b, uniformPrices(step)),
  }));
  const spends = [1, 3, 10, 25, 50, 100, 200, 400];
  blocks.push({
    kind: 'table',
    table: {
      title: 'One order of S credits of YES from 50%: where it ends and how many levels it takes a piece of',
      head: ['S (credits)', 'ends at', 'points moved', ...books4.map((x) => `levels at ${x.id}`)],
      rows: spends.map((s) => {
        const sweeps = books4.map((x) => sweepFromPrice(x.book, 0.5, s));
        const to = sweeps[0].to;
        return [int(s), pct(to), fix((to - 0.5) * 100, 1), ...sweeps.map((w) => int(w.levels))];
      }),
    },
  });
  const reachCredits = (b * Math.log(0.5 / (1 - TOP))) / 1e6;
  blocks.push({
    kind: 'p',
    text:
      `The book ends at its last level (${TOP * 100}%): the most one order can spend from 50% is ${int(reachCredits)} ` +
      'credits, b ln 50, 5.6 times K; an order past it is cut there (the module refuses it). Levels all belong to one account, the maker; an order writes the ' +
      "market's position and cash and no level row.",
  });
  const styles: [string, number, MarketRun[]][] = [
    ['patient (a quarter of the way)', 0.25, shadowMarkets(seed, markets, scale, 0.25)],
    ['base (half of the way)', 0.5, shadow],
    ['all in (the whole way)', 1, shadowMarkets(seed, markets, scale, 1)],
  ];
  const rows4 = styles.flatMap(([label, , runs]) =>
    books4.map((x) => {
      const levels = orderLevels(boundaryPositions(x.book).map(Number), runs);
      const s = summarize(levels);
      return {
        label,
        id: x.id,
        levels,
        row: [
          `${label}, ${x.id}`,
          int(levels.length),
          int(s.p50),
          int(s.p99),
          int(s.p999),
          int(s.max),
          ...[25, 50, 100, 250].map((cap) => pct(shareOver(levels, cap), 2)),
        ],
      };
    }),
  );
  blocks.push({
    kind: 'table',
    table: {
      title: 'Levels an order takes a piece of: how informed traders size their orders, and the spacing',
      head: ['population, spacing', 'orders', 'median', 'p99', 'p99.9', 'max', '> 25 levels', '> 50', '> 100', '> 250'],
      rows: rows4.map((x) => x.row),
    },
  });
  const chosenId = books4.find((x) => x.step === chosenStep)?.id;
  const baseChosen = rows4.find((x) => x.label.startsWith('base') && x.id === chosenId);
  const levelsChosen = baseChosen ? baseChosen.levels : [];
  const cap = CAPS.find((c) => shareOver(levelsChosen, c) <= CAP_SHARE) ?? CAPS[CAPS.length - 1];
  const capShare = shareOver(levelsChosen, cap);
  const allIn = rows4.find((x) => x.label.startsWith('all in') && x.id === chosenId);
  const points = fix(cap * chosenStep * 100, 0);
  blocks.push({
    kind: 'p',
    text:
      `Cap rule: the smallest cap (of ${CAPS.join(', ')} levels) that cuts at most ${pct(CAP_SHARE, 0)} of orders at ${chosenId} steps in the base population: ${cap} levels ` +
      `(${points} points of price), cutting ${pct(capShare, 2)} of orders (${pct(allIn ? shareOver(allIn.levels, cap) : 0, 2)} if informed traders go all in). ` +
      'An order past the cap fills up to it and the rest is returned: the LMSR is path independent, so sending the rest again costs the same.',
  });

  // ---- choices ------------------------------------------------------------
  blocks.push({ kind: 'h2', text: 'Choices at this seed' });
  const medium50 = cells.find((x) => x.preset === 'medium' && x.fee === 50)?.cell;
  const high50 = cells.find((x) => x.preset === 'high' && x.fee === 50)?.cell;
  const churn50 = cells.find((x) => x.preset === 'churn' && x.fee === 50)?.cell;
  const roundTripAt = (fee: number): number => roundTripBp(reference, 0.5, 1, fee);
  const washAt = (fee: number): number => washCycleBp(reference, 0.5, 5, fee);
  const okFees = FEES.filter((f) => f > 0 && roundTripAt(f) <= ROUND_TRIP_MAX_BP && washAt(f) >= WASH_MIN_BP);
  blocks.push({
    kind: 'p',
    text: [
      `Spacing: ${chosen.r.spacing.id}, ${int(chosen.r.levelsPerSide)} levels per side (gap ${fix(chosen.bp.mean, 2)} bp mean, ${fix(chosen.bp.p99, 1)} bp p99).`,
      `Fee delta: ${okFees.length > 0 ? `${fix(Math.min(...okFees) / 100, 2)}% to ${fix(Math.max(...okFees) / 100, 2)}%` : 'none in the grid'} ` +
        `(rule: an honest 1-credit round trip at 50% costs at most ${ROUND_TRIP_MAX_BP} bp, a wash cycle at 50% at least ${WASH_MIN_BP} bp of its volume). At 0.5% the pot repays ` +
        `${medium50 ? pct(medium50.repaid) : '-'} of the loss at 2x K, ${high50 ? pct(high50.repaid) : '-'} at 20x K and ${churn50 ? pct(churn50.repaid) : '-'} at 200x K.`,
      `Cap: ${cap} levels per order (${points} points at the chosen spacing), cutting ${pct(capShare, 2)} of orders.`,
    ].join('\n'),
  });

  const facts: Facts = {
    fills,
    violations,
    checks,
    meetsTargets: meets ? meets.r.spacing.id : 'none',
    recommended: recommended ? recommended.r.spacing.id : 'none',
    capLevels: cap,
    capShare,
    moneyMiss,
  };
  return { blocks, facts };
}

/** The text a run prints. */
export function report(options: SimOptions): string {
  return renderSim(runSim(options), options.markdown);
}
