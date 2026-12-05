import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import fc from 'fast-check';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { MarketJson, QuoteJson } from '@/components/market-types';
import { FEE_POT_TIP } from '@/lib/fee';
import { money } from '@/lib/format';
import { LMSR_UI } from '@/lib/lmsr-ui';
import {
  curveOf,
  makerUi,
  makerUiTypes,
  registerMakerUi,
  unregisterMakerUi,
  weightOf,
  type MakerUi,
} from '@/lib/maker-ui';
import { forecast } from '@/lib/forecast';
import { NO_DEPTH, UNPRICED } from '@/lib/price-curve';
import { stageForBelief, stageForTarget, stagedPrice } from '@/lib/staging';
import { getMaker, makerTypes, registerMaker, unregisterMaker } from '@/server/makers';
import { lmsr } from '@/server/makers/lmsr';
import { HYPERBOLIC_TYPE, registerHyperbolicMaker } from '../helpers/hyperbolic-maker';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh() {}, push() {} }),
  usePathname: () => '/problems/100',
}));
const { MarketDetails, marketDetails } = await import('@/app/problems/[slug]/MarketDetails');
const { QuoteExtras, TradeLines } = await import('@/app/problems/[slug]/TradeBox');
const { CollateralField } = await import('@/app/create/CollateralField');
const { Cost } = await import('@/app/create/CreateLive');
const { sharesForStake } = await import('@/components/quote');

/**
 * Issue #408: the pages read a market's maker type and ask `makerUi(type)` what to show. These render the market page's
 * details and depth, the trade box's quote lines and the create page's collateral field and cost panel for the LMSR
 * and for a second, invented type, and check that what differs follows from the descriptor alone.
 */

const UNIT = 1_000_000n;

/** A type with no collateral line, no fee tip, no price line and no size parameter: the page shows only what is the same for all. */
const FAKE_UI: MakerUi = {
  label: 'Order book (fake)',
  how: 'Orders meet one another.',
  sizeLabel: null,
  tradeLines: () => [],
  feeTip: null,
  priceImpact: false,
  collateralNote: 'FAKE-NOTE: the collateral backs the book.',
  collateralDepth: false,
  sharesForStake: () => 7n,
  curve: () => UNPRICED,
  weight: () => 1,
  depthModel: NO_DEPTH,
};

afterEach(() => {
  unregisterMakerUi('fake-book');
});

function market(over: Partial<MarketJson> = {}): MarketJson {
  return {
    id: 'm1',
    question: 'Collatz solved by 31 Jan 2027?',
    label: 'by 31 Jan 2027',
    status: 'open',
    createdAt: '2026-10-01T09:00:00Z',
    dueAt: '2027-01-31T12:00:00Z',
    maker: 'lmsr',
    b: 144269504,
    collateralMicro: '100000000',
    creatorFeeShareBps: 2500,
    outcomes: [
      { id: 'y', label: 'yes', sharesMicro: '0', price: 0.5 },
      { id: 'n', label: 'no', sharesMicro: '0', price: 0.5 },
    ],
    volumeMicro: '5000000',
    orderCount: 3,
    ...over,
  } as MarketJson;
}

const html = (node: Parameters<typeof renderToStaticMarkup>[0]) =>
  renderToStaticMarkup(node).replaceAll('<!-- -->', '');

describe('the pages follow the maker type (issue #408)', () => {
  it('F-408-ui-registry: every market maker the server has is described for the pages, with the descriptor it carries', () => {
    for (const type of makerTypes()) {
      expect(makerUiTypes(), `${type} has no descriptor in lib/maker-ui.ts`).toContain(type);
      expect(getMaker(type).ui).toBe(makerUi(type));
    }
    expect(makerUi('lmsr')).toBe(LMSR_UI);
  });

  it('F-408-ui-registry-fake: a type registered on the server and for the pages is found by both', () => {
    registerMaker({ ...lmsr, type: 'fake-book', ui: FAKE_UI });
    registerMakerUi('fake-book', FAKE_UI);
    try {
      expect(makerTypes()).toContain('fake-book');
      expect(getMaker('fake-book').ui).toBe(makerUi('fake-book'));
    } finally {
      unregisterMaker('fake-book');
    }
  });

  it('F-408-ui-unknown: a type the page was not built for shows no block of its own, and offers no trade', () => {
    const ui = makerUi('from-the-future');
    expect([ui.label, ui.feeTip, ui.priceImpact, ui.collateralDepth, ui.sizeLabel]).toEqual([
      'from-the-future',
      null,
      false,
      false,
      null,
    ]);
    expect(ui.tradeLines({ collateralMicro: '100000000', b: 144269504 })).toEqual([]);
    expect(sharesForStake(market({ maker: 'from-the-future' }), 0, 10n * UNIT)).toBe(0n);
    expect(html(createElement(TradeLines, { market: market({ maker: 'from-the-future' }), ui }))).toBe('');
  });

  it('F-408-ui-details: the market page says its maker, the size parameter that maker has, and the creator’s share of the fees', () => {
    const lm = html(createElement(MarketDetails, { m: market(), picked: false, color: '#000' }));
    expect(lm).toContain('Automated market maker (LMSR)');
    expect(lm).toContain('liquidity b');
    expect(lm).toContain('creator’s fee share');
    expect(lm).toContain('>25%<');
    expect(marketDetails(market(), false)).toContain('the creator’s share of the fees 25%');
    expect(marketDetails(market({ creatorFeeShareBps: 0 }), false)).toContain('the creator’s share of the fees 0%');

    registerMakerUi('fake-book', FAKE_UI);
    const fake = html(
      createElement(MarketDetails, { m: market({ maker: 'fake-book' }), picked: false, color: '#000' }),
    );
    expect(fake).toContain('Order book (fake)');
    expect(fake).not.toContain('liquidity b');
    expect(fake).toContain('collateral');
    expect(marketDetails(market({ maker: 'fake-book' }), false)).not.toMatch(/liquidity b/i);
  });

  it('F-408-ui-trade-lines: the trade box shows the LMSR’s collateral with its number, and a maker without one shows no line', () => {
    const lm = html(createElement(TradeLines, { market: market(), ui: makerUi('lmsr') }));
    expect(lm).toContain('Collateral');
    expect(lm).toContain(money(100n * UNIT, 0));
    // How far a share moves the odds is not on the line: only what the collateral is.
    expect(lm).not.toContain('one share moves');
    const [line] = makerUi('lmsr').tradeLines(market());
    expect(line.tip).toContain('the most it can lose');
    expect(line.tip).toContain('A larger one is a deeper market');
    expect(line.tip).not.toMatch(/one share|a buy of|move less/);
    // A maker with no market-maker collateral (a book) has no such line, whatever its market says.
    registerMakerUi('fake-book', FAKE_UI);
    expect(html(createElement(TradeLines, { market: market({ maker: 'fake-book' }), ui: makerUi('fake-book') }))).toBe(
      '',
    );
  });

  it('F-408-ui-trade-box: the fee is said before the trade, as "Fee" with a "?" where the maker says what it does; the price line is the maker’s', () => {
    const quote: QuoteJson = {
      marketId: 'm1',
      outcome: 'yes',
      sharesMicro: '10000000',
      costMicro: '5000000',
      feeMicro: '50000',
      priceBefore: 0.5,
      priceAfter: 0.54,
    };
    const lmsrUi = makerUi('lmsr');
    const buy = html(createElement(QuoteExtras, { quote, mode: 'buy', side: 'yes', ui: lmsrUi, closesAll: false }));
    // Just "Fee", for a buy as for a sell: the order summary says which way it goes.
    expect(buy).toMatch(/>Fee<button[^>]*aria-label="About the fee"/);
    expect(buy).not.toContain('on top');
    expect(buy).toContain('0.05');
    expect(buy).toContain('You pay in all');
    expect(buy).toContain('5.05');
    expect(buy).toContain('Yes price');
    expect(buy).toContain('50.0% → 54.0%');

    const sell = html(
      createElement(QuoteExtras, {
        quote: { ...quote, sharesMicro: '-10000000', costMicro: '-5000000' },
        mode: 'sell',
        side: 'yes',
        ui: lmsrUi,
        closesAll: false,
      }),
    );
    expect(sell).toMatch(/>Fee<button[^>]*aria-label="About the fee"/);
    expect(sell).not.toContain('already taken off');
    expect(sell).not.toContain('You pay in all');
    // The "?" says one line, which is the maker's.
    expect(lmsrUi.feeTip).toBe(FEE_POT_TIP);
    expect(FEE_POT_TIP).not.toContain('\n');

    // No fee, nothing about one; a quote from before fees has no field at all.
    const bare = html(
      createElement(QuoteExtras, {
        quote: { ...quote, feeMicro: '0' },
        mode: 'buy',
        side: 'no',
        ui: lmsrUi,
        closesAll: false,
      }),
    );
    expect(bare).not.toContain('Fee');
    expect(bare).toContain('No price');
    const old = { ...quote, feeMicro: undefined };
    expect(
      html(createElement(QuoteExtras, { quote: old, mode: 'buy', side: 'yes', ui: lmsrUi, closesAll: false })),
    ).not.toContain('Fee');

    // A buy that only closes pairs: the cost line above already says what is paid.
    expect(
      html(createElement(QuoteExtras, { quote, mode: 'buy', side: 'yes', ui: lmsrUi, closesAll: true })),
    ).not.toContain('You pay in all');

    // A second type with no price line: the fee line stays (it is the platform's), the price line goes.
    const fake = html(createElement(QuoteExtras, { quote, mode: 'buy', side: 'yes', ui: FAKE_UI, closesAll: false }));
    // A maker whose fee goes into no pot that refunds a collateral shows the fee without the "?".
    expect(fake).toContain('>Fee<');
    expect(fake).not.toContain('About the fee');
    expect(fake).not.toContain('Yes price');
  });

  it('F-219-book-ui-trade-box: a book market shows the fee as the LMSR does, with its "?", and says how much the book still takes', () => {
    const quote: QuoteJson = {
      marketId: 'm1',
      outcome: 'yes',
      sharesMicro: '30000000',
      costMicro: '5000000',
      feeMicro: '50000',
      priceBefore: 0.5,
      priceAfter: 0.54,
      maxSharesMicro: '48500000',
    };
    const extras = (q: QuoteJson, ui: MakerUi, mode: 'buy' | 'sell' = 'buy') =>
      html(createElement(QuoteExtras, { quote: q, mode, side: 'yes', ui, closesAll: false }));
    const bookUi = makerUi('book');
    expect(bookUi.feeTip).toBe(FEE_POT_TIP);

    const buy = extras(quote, bookUi);
    // The fee, with its "?", the total, the price line: the same markup as the LMSR's for the same quote.
    expect(buy).toMatch(/>Fee<button[^>]*aria-label="About the fee"/);
    expect(buy).toContain('0.05');
    expect(buy).toContain('You pay in all');
    expect(buy).toContain('5.05');
    expect(buy).toContain('50.0% → 54.0%');
    const limitLine = /<p[^>]*data-testid="trade-limit">.*?<\/p>/;
    expect(buy.replace(limitLine, '')).toBe(extras({ ...quote, maxSharesMicro: null }, makerUi('lmsr')));
    // What the book still takes, in shares, a sale as a size without its sign; the LMSR has no such line.
    expect(buy).toMatch(
      /data-testid="trade-limit"><span>Max size<button[^>]*aria-label="About the max size"[^>]*>.*?<\/button><\/span><span[^>]*>48\.5 shares<\/span>/,
    );
    const sell = extras(
      { ...quote, sharesMicro: '-20000000', costMicro: '-5000000', maxSharesMicro: '-30250000' },
      bookUi,
      'sell',
    );
    expect(sell).toMatch(/>Fee<button[^>]*aria-label="About the fee"/);
    expect(sell).toContain('30.25 shares');
    expect(extras({ ...quote, maxSharesMicro: null }, makerUi('lmsr'))).not.toContain('trade-limit');
    // A small order says nothing of the limit.
    expect(extras({ ...quote, sharesMicro: '10000000' }, bookUi)).not.toContain('trade-limit');
    // No fee set, no fee line, on the book as on the LMSR.
    expect(extras({ ...quote, feeMicro: '0' }, bookUi)).not.toContain('Fee');

    // Before an amount is typed there is no quote: the box shows the collateral line, for the book as for the LMSR.
    const lines = html(createElement(TradeLines, { market: market({ maker: 'book' }), ui: bookUi }));
    expect(lines).toContain('Collateral');
    expect(lines).toContain(money(100n * UNIT, 0));
  });

  it('F-408-ui-stake: the trade box turns an amount into shares as the market’s maker prices them', () => {
    const lm = sharesForStake(market(), 0, 10n * UNIT);
    // At 50%, 10 credits buy a little under 20 shares.
    expect(lm).toBeGreaterThan(18n * UNIT);
    expect(lm).toBeLessThan(20n * UNIT);
    registerMakerUi('fake-book', FAKE_UI);
    expect(sharesForStake(market({ maker: 'fake-book' }), 0, 10n * UNIT)).toBe(7n);
  });

  it('F-408-ui-create: the create page’s depth text and cost note come from the type of the market it will open', () => {
    const depth = (maker: string) => ({
      minMicro: 100n * UNIT,
      maxMicro: 500n * UNIT,
      valueMicro: 100n * UNIT,
      maker,
      onChange: () => {},
    });
    const lm = html(createElement(CollateralField, { depth: depth('lmsr'), disabled: false }));
    expect(lm).toContain('One share moves the odds');
    expect(lm).toContain('85% of the collateral');

    registerMakerUi('fake-book', FAKE_UI);
    const fake = html(createElement(CollateralField, { depth: depth('fake-book'), disabled: false }));
    expect(fake).toContain('Collateral: how deep the market is');
    expect(fake).toContain('role="slider"');
    expect(fake).not.toContain('One share moves the odds');
    expect(fake).not.toContain('85% of the collateral');

    const cost = (maker: string, tradeFeeBps: number, creatorFeeShareBps: number, collateral = 100n, gift = 0n) =>
      html(
        createElement(Cost, {
          collateralMicro: (collateral * UNIT).toString(),
          balanceMicro: (1000n * UNIT).toString(),
          short: false,
          giftMicro: gift * UNIT,
          maker,
          tradeFeeBps,
          creatorFeeShareBps,
        }),
      );
    expect(cost('lmsr', 0, 0)).toContain('A larger one makes the market deeper');
    expect(cost('lmsr', 0, 0)).not.toContain('fee');
    expect(cost('fake-book', 0, 0)).toContain('FAKE-NOTE');
    expect(cost('fake-book', 0, 0)).not.toContain('deeper');
    // With a fee, the creator is told what it pays back first and what share it gets; the platform keeps the rest.
    const withFee = cost('lmsr', 100, 2500);
    expect(withFee).toContain('a fee of 1%');
    expect(withFee).toContain('25% of the rest is yours');
    expect(withFee).toContain('what is left goes to the platform');
    expect(cost('lmsr', 100, 0)).not.toContain('is yours');
    // A market the platform pays for (a free creation) has no creator's loss or share to tell: the fees go to the platform.
    const gift = cost('lmsr', 100, 2500, 100n, 100n);
    expect(gift).toContain('a fee of 1%');
    expect(gift).toContain('the fees go to the platform');
    expect(gift).not.toContain('is yours');
    const partialGift = cost('lmsr', 100, 2500, 150n, 100n);
    expect(partialGift).toContain(`Your gift covers ${money(100n * UNIT)} and you pay ${money(50n * UNIT)}`);
    expect(partialGift).toContain('in proportion to what you put in');
  });
});

/**
 * Issue #408: the pages with a second maker whose price function is not the LMSR's (`tests/helpers/hyperbolic-maker.ts`).
 * Everything a page computes from a market goes through its descriptor, so each of these comes out different for it,
 * and none of it from an `if` on the type.
 */
describe('F-408-ui-second-maker: what a page computes follows the maker, not the LMSR', () => {
  let remove: () => void;
  beforeAll(() => {
    remove = registerHyperbolicMaker();
  });
  afterAll(() => remove());

  const hyper = (over: Partial<MarketJson> = {}) => market({ maker: HYPERBOLIC_TYPE, b: 200_000_000, ...over });

  it('the trade box’s collateral line is this maker’s: its amount, and its sentence on hover', () => {
    expect(html(createElement(TradeLines, { market: market(), ui: makerUi('lmsr') }))).toContain(money(100n * UNIT, 0));
    const ui = makerUi(HYPERBOLIC_TYPE);
    expect(html(createElement(TradeLines, { market: hyper(), ui }))).toContain(money(100n * UNIT, 0));
    const [line] = ui.tradeLines(hyper());
    expect(line.tip).toBe('FAKE-HYP-ABOUT: the collateral is half of s = 200.');
    expect(line.tip).not.toContain('ln 2');
    expect(makerUi('lmsr').tradeLines(market())[0].tip).toContain('b · ln 2, with b = 144');
  });

  it('the create page’s depth text and its risk line are this maker’s', () => {
    const depth = (maker: string) => ({
      minMicro: 100n * UNIT,
      maxMicro: 500n * UNIT,
      valueMicro: 100n * UNIT,
      maker,
      onChange: () => {},
    });
    const lm = html(createElement(CollateralField, { depth: depth('lmsr'), disabled: false }));
    expect(lm).toContain('One share moves the odds 0.17 points at 50%');
    expect(lm).toContain('85% of the collateral');
    const hy = html(createElement(CollateralField, { depth: depth(HYPERBOLIC_TYPE), disabled: false }));
    expect(hy).toContain('One share moves the odds 0.25 points at 50%');
    expect(hy).toContain('from 50% to 54.8%');
    // 1 − √((1 − 0.9)/0.9): a third of the collateral is kept at a winner on 90%, the LMSR keeps 15%.
    expect(hy).toContain('67% of the collateral');
  });

  it('the market’s details name the size parameter this maker has', () => {
    const hy = html(createElement(MarketDetails, { m: hyper(), picked: false, color: '#000' }));
    expect(hy).toContain('Hyperbolic maker (fake)');
    expect(hy).toContain('curvature s');
    expect(hy).not.toContain('liquidity b');
    expect(marketDetails(hyper(), false)).toContain('Curvature s = 200');
  });

  it('the trade box turns a stake into shares by this maker’s curve', () => {
    // 10 units at 50% with s = 200: 2c(c + R)/(2c + R) = 19.09 shares, where the LMSR gives 19.2.
    expect(sharesForStake(hyper(), 0, 10n * UNIT)).toBe(19_090_909n);
    expect(sharesForStake(market({ b: 200_000_000 }), 0, 10n * UNIT)).not.toBe(19_090_909n);
  });

  it('a market’s price counts in its problem’s forecast as its maker says', () => {
    expect(weightOf(market({ b: 100_000_000 }))).toBe(100_000_000);
    expect(weightOf(hyper({ b: 400_000_000 }))).toBe(20_000);
    // Two markets out of order (60% by the earlier date, 40% by the later) are pooled by their weights. The LMSR one
    // has b = 1e8, the other s = 4e8: by the raw sizes the pool would be 44%, by their makers' weights it is 60%.
    const now = Date.parse('2026-12-01T00:00:00Z');
    const a = market({ maker: 'lmsr', b: 100_000_000 });
    const b = hyper({ b: 400_000_000 });
    const f = forecast(
      [
        { at: now + 86_400_000, price: 0.6, weight: weightOf(a) },
        { at: now + 2 * 86_400_000, price: 0.4, weight: weightOf(b) },
      ],
      now,
    )!;
    expect(f.curve[0].price).toBeCloseTo((0.6 * 1e8 + 0.4 * 2e4) / (1e8 + 2e4), 9);
    expect(f.curve[0].price).toBeGreaterThan(0.59);
    expect(f.monotone).toBe(false);
  });

  it('a type the page does not know prices nothing: no stage, weight one, no depth', () => {
    const ui = makerUi('from-the-future');
    const curve = curveOf({ maker: 'from-the-future', b: 1e8 });
    expect(ui.curve(1e8)).toBe(UNPRICED);
    expect(curve.betToPrice(0.4, 0.6)).toBeNull();
    expect(stageForBelief(0.4, 0.6, curve)).toBeNull();
    expect(stageForTarget(0.4, curve, 0, 0, 0.6)).toBeNull();
    expect(stageForTarget(0.4, curve, 5_000_000, 0, 0.6)).toBeNull();
    expect(weightOf({ maker: 'from-the-future', b: 1e8 })).toBe(1);
    expect(ui.depthModel).toBe(NO_DEPTH);
  });

  for (const type of ['lmsr', HYPERBOLIC_TYPE]) {
    it(`${type}: dragging a market to a belief stages the bet that leaves the price there, with or without shares held`, () => {
      const curve = curveOf({ maker: type, b: 700_000_000 });
      fc.assert(
        fc.property(
          fc.double({ min: 0.02, max: 0.98, noNaN: true }),
          fc.double({ min: 0.02, max: 0.98, noNaN: true }),
          fc.constantFrom(0, 40_000_000, 300_000_000),
          fc.constantFrom('yes', 'no'),
          (p, q, held, side) => {
            const stage = stageForTarget(p, curve, side === 'yes' ? held : 0, side === 'no' ? held : 0, q);
            if (stage === null) {
              expect(Math.abs(q - p)).toBeLessThan(0.02);
              return;
            }
            expect(Math.abs(stagedPrice(p, curve, stage)! - q)).toBeLessThan(6e-3);
            if (held === 0) expect(stage).toEqual(stageForBelief(p, q, curve));
          },
        ),
        { numRuns: 200 },
      );
    });
  }
});
