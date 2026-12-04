import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MarketJson, QuoteJson } from '@/components/market-types';
import { LMSR_UI } from '@/lib/lmsr-ui';
import { makerUi, makerUiTypes, registerMakerUi, unregisterMakerUi, type MakerUi } from '@/lib/maker-ui';
import { NO_DEPTH, UNPRICED } from '@/lib/price-curve';
import { getMaker, makerTypes, registerMaker, unregisterMaker } from '@/server/makers';
import { lmsr } from '@/server/makers/lmsr';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh() {}, push() {} }),
  usePathname: () => '/problems/100',
}));
const { Depth } = await import('@/app/problems/[slug]/Depth');
const { MarketDetails, marketDetails } = await import('@/app/problems/[slug]/MarketDetails');
const { QuoteExtras } = await import('@/app/problems/[slug]/TradeBox');
const { CollateralField } = await import('@/app/create/CollateralField');
const { Cost } = await import('@/app/create/CreateLive');
const { sharesForStake } = await import('@/components/quote');

/**
 * Issue #408: the pages read a market's maker type and ask `makerUi(type)` what to show. These render the market page's
 * details and depth, the trade box's quote lines and the create page's collateral field and cost panel for the LMSR
 * and for a second, invented type, and check that what differs follows from the descriptor alone.
 */

const UNIT = 1_000_000n;

/** A type with no depth block, no price line and no size parameter: the page shows only what is the same for all. */
const FAKE_UI: MakerUi = {
  label: 'Order book (fake)',
  how: 'Orders meet one another.',
  sizeLabel: null,
  depth: false,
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
    expect([ui.label, ui.depth, ui.priceImpact, ui.collateralDepth, ui.sizeLabel]).toEqual([
      'from-the-future',
      false,
      false,
      false,
      null,
    ]);
    expect(sharesForStake(market({ maker: 'from-the-future' }), 0, 10n * UNIT)).toBe(0n);
    expect(html(createElement(Depth, { market: market({ maker: 'from-the-future' }), several: false }))).toBe('');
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

  it('F-408-ui-depth: the depth block is the LMSR’s, and a type without one has none', () => {
    expect(html(createElement(Depth, { market: market(), several: false }))).toContain('one share moves the odds');
    registerMakerUi('fake-book', FAKE_UI);
    expect(html(createElement(Depth, { market: market({ maker: 'fake-book' }), several: false }))).toBe('');
  });

  it('F-408-ui-trade-box: the fee is said before the trade, on top of a buy and out of a sell; the price line is the maker’s', () => {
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
    expect(buy).toContain('Fee, on top');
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
    expect(sell).toContain('Fee, already taken off');
    expect(sell).not.toContain('You pay in all');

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
    expect(fake).toContain('Fee, on top');
    expect(fake).not.toContain('Yes price');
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
    expect(lm).toContain('You put all of it at risk');

    registerMakerUi('fake-book', FAKE_UI);
    const fake = html(createElement(CollateralField, { depth: depth('fake-book'), disabled: false }));
    expect(fake).toContain('Collateral: how deep the market is');
    expect(fake).toContain('role="slider"');
    expect(fake).not.toContain('One share moves the odds');
    expect(fake).not.toContain('You put all of it at risk');

    const cost = (maker: string, tradeFeeBps: number, creatorFeeShareBps: number) =>
      html(
        createElement(Cost, {
          collateralMicro: (100n * UNIT).toString(),
          balanceMicro: (1000n * UNIT).toString(),
          short: false,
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
  });
});
