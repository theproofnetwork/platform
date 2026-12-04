import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { MarketJson } from '@/components/market-types';
import type { CreateVerifier } from '@/lib/create-market';
import { buildAnotherMarket, buildNewMarket } from '@/lib/create-market';
import { liquidityUnits, LMSR_DEPTH } from '@/lib/lmsr-curve';
import { depthSummary, MAX_MARKET_COLLATERAL_MICRO, oddsText, pointsText } from '@/lib/market-depth';
import { Parameters } from '@/lib/contract/parameters';
import { money } from '@/lib/format';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh() {}, push() {} }),
  usePathname: () => '/create',
}));
const { CollateralField, collateralToAsk, microOf } = await import('@/app/create/CollateralField');
const { NewForm, AnotherForm } = await import('@/app/create/CreateLive');
const { Depth, depthHint } = await import('@/app/problems/[slug]/Depth');

const UNIT = 1_000_000n;
const K100 = (100n * UNIT).toString();
const K300 = (300n * UNIT).toString();

describe('F-386: how deep a market is, from its collateral', () => {
  it('b is the collateral over ln 2, in units; the most a creator may put in is 500', () => {
    expect(liquidityUnits(K100)).toBeCloseTo(144.2695, 4);
    expect(liquidityUnits(K300)).toBeCloseTo(432.8085, 4);
    expect(MAX_MARKET_COLLATERAL_MICRO).toBe(500n * UNIT);
  });

  it('one share moves the odds p(1−p)/b: 0.17 points at 50% with 100, 0.058 with 300', () => {
    expect(LMSR_DEPTH.pointsPerShare(K100)).toBeCloseTo(0.1733, 4);
    expect(LMSR_DEPTH.pointsPerShare(K300)).toBeCloseTo(0.0578, 4);
    // Nearer the ends it moves less: 0.062 at 90%.
    expect(LMSR_DEPTH.pointsPerShare(K100, 0.9)).toBeCloseTo(0.0624, 4);
  });

  it('a 10-unit buy takes YES from 50% to 53.3% with 100 and to 51.14% with 300; 100 units reach 75% with 100', () => {
    expect(LMSR_DEPTH.priceAfterBuy(K100, 10)).toBeCloseTo(0.5335, 4);
    expect(LMSR_DEPTH.priceAfterBuy(K300, 10)).toBeCloseTo(0.5114, 4);
    expect(LMSR_DEPTH.priceAfterBuy(K100, 100)).toBeCloseTo(0.75, 10);
  });

  it('more collateral always moves the odds less, per share and per unit spent', () => {
    let share = Infinity;
    let spent = 1;
    for (let units = 100; units <= 500; units += 10) {
      const k = (BigInt(units) * UNIT).toString();
      expect(LMSR_DEPTH.pointsPerShare(k)).toBeLessThan(share);
      expect(LMSR_DEPTH.priceAfterBuy(k, 10)).toBeLessThan(spent);
      share = LMSR_DEPTH.pointsPerShare(k);
      spent = LMSR_DEPTH.priceAfterBuy(k, 10);
    }
  });

  it('what the maker loses when the winner ends at p is b · ln(2p): 58.5% of the collateral at 75%, 84.8% at 90%', () => {
    expect(LMSR_DEPTH.lossShare(0.75)).toBeCloseTo(0.585, 3);
    expect(LMSR_DEPTH.lossShare(0.9)).toBeCloseTo(0.848, 3);
    expect(LMSR_DEPTH.lossShare(0.99)).toBeCloseTo(0.986, 3);
    expect(LMSR_DEPTH.lossShare(0.5)).toBe(0);
  });

  it('is written to two significant digits, never as 0.00', () => {
    expect(pointsText(0.1733)).toBe('0.17');
    expect(pointsText(0.0578)).toBe('0.058');
    expect(pointsText(0.0035)).toBe('0.0035');
    expect(pointsText(2.46)).toBe('2.5');
    expect(oddsText(0.5336)).toBe('53.4%');
    expect(depthSummary(LMSR_DEPTH, K100)).toEqual({ share: '0.17 points', buy: '53.3%' });
    expect(depthSummary(LMSR_DEPTH, K300)).toEqual({ share: '0.058 points', buy: '51.1%' });
  });
});

const FIELDS = Parameters.parse({
  challenge: { fields: { module: { type: 'string', label: 'Module', format: 'lean_module' } } },
}).challenge.fields;
const lean: CreateVerifier = {
  id: 'v1',
  slug: 'lean',
  name: 'Lean',
  description: null,
  source: 'none',
  fields: FIELDS,
  checks: false,
  state: 'ready',
  card: {
    slug: 'lean',
    name: 'Lean',
    repoUrl: 'https://github.com/x/y',
    commit: 'ab'.repeat(20),
    folder: 'verifiers/lean',
    official: true,
    versions: {},
  },
};

const choice = (units: number, over: Partial<{ min: number; max: number }> = {}) => ({
  minMicro: BigInt(over.min ?? 100) * UNIT,
  maxMicro: BigInt(over.max ?? 500) * UNIT,
  valueMicro: BigInt(units) * UNIT,
  maker: 'lmsr',
  onChange: () => {},
});

describe('F-386: the collateral slider on the create page', () => {
  it('starts at the usual 100, says how far one share and a 10-unit buy move the odds, and that all of it is at risk', () => {
    const html = renderToStaticMarkup(createElement(CollateralField, { depth: choice(100), disabled: false }));
    expect(html).toContain('Collateral: how deep the market is');
    expect(html).toContain('role="slider"');
    expect(html).toContain('aria-valuemin="100"');
    expect(html).toContain('aria-valuemax="500"');
    // The handle at the left end: the filled part of the track is empty.
    expect(html).toContain('left:0%;right:100%');
    expect(html).toContain('One share moves the odds 0.17 points at 50%.');
    expect(html).toContain('A buy of 10');
    expect(html).toContain('from 50% to 53.3%');
    expect(html).toContain('You put all of it at risk and get back what the market maker did not lose.');
    expect(html).toContain('you lose 85% of it');
  });

  it('follows the chosen amount: 300 moves the odds 0.058 points a share', () => {
    const html = renderToStaticMarkup(createElement(CollateralField, { depth: choice(300), disabled: false }));
    // 300 of 100 to 500: halfway.
    expect(html).toContain('left:0%;right:50%');
    expect(html).toContain('One share moves the odds 0.058 points at 50%.');
    expect(html).toContain('from 50% to 51.1%');
  });

  it('has no slider when the balance covers only the usual collateral, and says so', () => {
    const html = renderToStaticMarkup(
      createElement(CollateralField, { depth: choice(100, { max: 100 }), disabled: false }),
    );
    expect(html).not.toContain('role="slider"');
    expect(html).toContain('Your balance covers only the usual collateral.');
  });

  it('asks for a collateral only above the usual one, exactly at both ends', () => {
    const depth = choice(300);
    expect(collateralToAsk(depth)).toBe(300n * UNIT);
    expect(collateralToAsk(choice(100))).toBeUndefined();
    expect(collateralToAsk(undefined)).toBeUndefined();
    expect(microOf(100, depth)).toBe(100n * UNIT);
    expect(microOf(500, depth)).toBe(500n * UNIT);
    expect(microOf(240, depth)).toBe(240n * UNIT);
  });

  it('both open-market forms show it, and send it in the request only when it is more', () => {
    const form = (c: ReturnType<typeof choice>) => ({
      verifiers: [lean],
      disabled: false,
      signedOut: false,
      depth: c,
    });
    expect(renderToStaticMarkup(createElement(NewForm, form(choice(250))))).toContain('One share moves the odds 0.069');
    expect(
      renderToStaticMarkup(
        createElement(AnotherForm, {
          problem: { id: 'p1', number: 100 },
          targets: [
            {
              challengeId: 'c1',
              title: 'One',
              verifier: 'Lean',
              ready: true,
              deprecated: false,
              checks: false,
              dues: [],
            },
          ],
          disabled: false,
          signedOut: false,
          depth: choice(250),
        }),
      ),
    ).toContain('Collateral: how deep the market is');
    // Without it (as before), nothing about collateral is on the form.
    const without = renderToStaticMarkup(
      createElement(NewForm, { verifiers: [lean], disabled: false, signedOut: false }),
    );
    expect(without).not.toContain('how deep the market is');

    const now = new Date('2026-12-01T00:00:00Z');
    const due = '2027-01-31T12:00';
    const built = buildAnotherMarket({ challengeId: 'c1', problemId: 'p1' }, due, '', now, 300n * UNIT);
    expect(built).toMatchObject({ body: { challenge: 'c1', collateralMicro: '300000000' } });
    expect(buildAnotherMarket({ challengeId: 'c1', problemId: 'p1' }, due, '', now)).not.toHaveProperty(
      'body.collateralMicro',
    );
    const newForm = {
      title: 'T',
      description: '',
      verifier: { ...lean, fields: {} },
      repo: '',
      commit: '',
      inputs: {},
    };
    expect(buildNewMarket(newForm, due, '', now, 150n * UNIT)).toMatchObject({
      body: { verifier: 'lean', collateralMicro: '150000000' },
    });
    expect(buildNewMarket(newForm, due, '', now)).not.toHaveProperty('body.collateralMicro');
  });
});

function market(over: Partial<MarketJson> = {}): MarketJson {
  return {
    id: 'm1',
    slug: 'collatz-2027',
    url: 'http://test.local/problems/100?market=collatz-2027',
    kind: 'solved_by',
    problem: {
      id: 'p',
      number: 100,
      slug: 'collatz',
      title: 'Collatz',
      url: 'http://test.local/problems/100',
      tags: [],
    },
    label: 'by 31 Jan 2027',
    question: 'Collatz solved by 31 Jan 2027?',
    status: 'open',
    dueAt: '2027-01-31T23:59:59.000Z',
    b: 144269504,
    collateralMicro: '100000000',
    maker: 'lmsr',
    creatorFeeShareBps: 0,
    outcomes: [
      { id: 'y', label: 'yes', sharesMicro: '0', price: 0.5 },
      { id: 'n', label: 'no', sharesMicro: '0', price: 0.5 },
    ],
    ...over,
  } as MarketJson;
}

describe('F-386: the Depth line on the market page', () => {
  it('shows the collateral and how far one share moves the odds at the price now', () => {
    const html = renderToStaticMarkup(createElement(Depth, { market: market(), several: false }));
    expect(html).toContain('>Depth</h2>');
    expect(html).toContain('Collateral');
    expect(html).toContain(money(100n * UNIT, 0));
    expect(html).toMatch(/one share moves the odds <span[^>]*>0\.17<\/span> points/);
    // At 63% a share moves it less: 0.63 · 0.37 / 144.27 = 0.16 points.
    const moved = market({
      outcomes: [
        { id: 'y', label: 'yes', sharesMicro: '0', price: 0.63 },
        { id: 'n', label: 'no', sharesMicro: '0', price: 0.37 },
      ],
    });
    expect(renderToStaticMarkup(createElement(Depth, { market: moved, several: false }))).toMatch(
      />0\.16<\/span> points/,
    );
  });

  it('a deeper market says so: 300 gives 0.058 points, and names its due date among several', () => {
    const deep = market({ collateralMicro: K300, b: 432_808_512 });
    const html = renderToStaticMarkup(createElement(Depth, { market: deep, several: true }));
    expect(html).toContain('Depth · by 31 Jan 2027');
    expect(html).toContain(money(300n * UNIT, 0));
    expect(html).toMatch(/>0\.058<\/span> points/);
  });

  it('an ended market shows only its collateral', () => {
    const html = renderToStaticMarkup(
      createElement(Depth, {
        market: market({
          status: 'resolved',
          outcomes: [
            { id: 'y', label: 'yes', sharesMicro: '0', price: 1 },
            { id: 'n', label: 'no', sharesMicro: '0', price: 0 },
          ],
        }),
        several: false,
      }),
    );
    expect(html).toContain(money(100n * UNIT, 0));
    expect(html).not.toContain('one share moves');
  });

  it('the tooltip says what it is, what b is, and what a 10-unit buy does from here', () => {
    const hint = depthHint(market());
    expect(hint).toContain('the most it can lose, b · ln 2, with b = 144.');
    expect(hint).toContain('A larger one is a deeper market');
    expect(hint).toContain(`From 50.0%, a buy of ${money(10n * UNIT, 0)} on Yes takes them to 53.3%.`);
    expect(depthHint(market({ status: 'resolved' }))).not.toContain('a buy of');
  });
});
