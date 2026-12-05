import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { MarketJson } from '@/components/market-types';
import { money } from '@/lib/format';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh() {}, push() {} }),
  usePathname: () => '/problems/100',
}));
const { TradeBox, QUICK_ADD, flipOnMinus, readAmount } = await import('@/app/problems/[slug]/TradeBox');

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
    creatorBanned: false,
    challenge: {
      id: 'c',
      slug: 'collatz',
      title: 'Collatz',
      creatorBanned: false,
      sourceUrl: null,
      locator: { git: null, params: {} },
      snapshot: null,
      sources: null,
      createdAt: '2026-10-01T09:00:00Z',
    },
    verifier: {
      id: 'v',
      slug: 'lean',
      name: 'Lean 4',
      locator: {
        git: { repoUrl: 'https://x', commit: 'b'.repeat(40), sha256: 'e'.repeat(64) },
        folder: 'f',
        image: 'i',
      },
      official: true,
      versions: {},
    },
    dueAt: '2027-01-31T23:59:59.000Z',
    maker: 'lmsr',
    b: 144269504,
    collateralMicro: '100000000',
    gifted: false,
    sponsoredCollateralMicro: '0',
    creatorFeeShareBps: 0,
    outcomes: [
      { id: 'y', label: 'yes', sharesMicro: '0', price: 0.63 },
      { id: 'n', label: 'no', sharesMicro: '0', price: 0.37 },
    ],
    volumeMicro: '0',
    orderCount: 0,
    lastTradeAt: null,
    resolvedOutcome: null,
    resolvedAt: null,
    solution: null,
    resubmitUntil: null,
    createdAt: '2026-10-01T09:00:00Z',
    ...over,
  };
}

const render = (props: Partial<Parameters<typeof TradeBox>[0]> = {}) => {
  const m = props.market ?? market();
  return renderToStaticMarkup(
    createElement(TradeBox, {
      market: m,
      markets: [m],
      onPick() {},
      signedIn: true,
      positions: [],
      onFilled() {},
      onTimeline() {},
      problemTitle: 'Collatz',
      shareUrl: 'http://test.local/problems/100',
      ...props,
    }),
  );
};

describe('the trade box (#171)', () => {
  it('F-171-AC2: shows Buy and Sell, Yes and No at their prices, the amount in $𝕚, quick adds and one Trade button', () => {
    const html = render();
    expect(html).toContain('>Buy<');
    expect(html).toContain('>Sell<');
    expect(html).toMatch(/Yes <span[^>]*>63%</);
    expect(html).toMatch(/No <span[^>]*>37%</);
    // The amount, then $𝕚 (#171).
    expect(html).toMatch(/<input[^>]*placeholder="0"[^>]*\/><span[^>]*>\$𝕚<\/span>/);
    for (const n of QUICK_ADD) expect(html.replaceAll('<!-- -->', '')).toContain(`>+${n}<`);
    expect(html.match(/>Trade</g)).toHaveLength(1);
    expect(html).toContain('Estimate the timeline');
  });

  it('F-386: the collateral is a line of the trade box, with what it is on hover; there is no Depth section', () => {
    const html = render().replaceAll('<!-- -->', '');
    expect(html).toContain('data-testid="trade-line"');
    expect(html).toContain('>Collateral<');
    expect(html).toContain(money(100n * 1_000_000n, 0));
    expect(html).not.toContain('Depth');
    expect(html).not.toContain('one share moves');
  });

  it('F-171-AC3: names the market it trades, Yes picked first', () => {
    const html = render();
    expect(html).toContain('31 Jan 2027');
    expect(html).toMatch(/aria-checked="true"[^>]*>Yes/);
  });

  it('F-171-AC4: signed out, the button is a black "Sign in" back to this page, not "Sign in to bet"', () => {
    const html = render({ signedIn: false });
    expect(html).toMatch(/<a class="[^"]*bg-ink[^"]*" href="\/sign-in\?next=%2Fproblems%2F100">Sign in<\/a>/);
    expect(html).not.toContain('Sign in to bet');
  });

  it('F-171-AC5: a paused market says so and takes no amount', () => {
    const html = render({ market: market({ pause: { since: '2026-11-01T00:00:00Z', reason: 'x' } }) });
    expect(html).toContain('an admin has paused it');
    expect(html).toMatch(/<input[^>]*disabled/);
  });
});

describe('the first-trade screen (#171)', () => {
  it('F-171-AC13: says what was bet as a sentence to post, and posts it on X with the link', async () => {
    const { firstTradeStatement } = await import('@/app/problems/[slug]/FirstTrade');
    const { shareHref } = await import('@/components/ShareDialog');
    const yes = firstTradeStatement({ side: 'yes', title: 'The Collatz conjecture', due: '15 Mar 2032' });
    expect(yes).toBe('I bet that The Collatz conjecture will be proven in Lean by 15 Mar 2032. What do you think?');
    expect(firstTradeStatement({ side: 'no', title: 'X', due: 'D' })).toContain("won't be proven");
    expect(shareHref('x', yes, 'https://qedmarket.com/problems/100')).toMatch(
      /^https:\/\/x\.com\/intent\/post\?text=I%20bet/,
    );
  });

  it("F-171-AC13: offers X and LinkedIn as the standard button, in each service's colours", async () => {
    const { ShareButtons } = await import('@/components/ShareDialog');
    const html = renderToStaticMarkup(
      createElement(ShareButtons, { text: 'I bet', url: 'https://q.test/p', services: ['x', 'linkedin'] }),
    );
    expect(html).toContain('href="https://x.com/intent/post?text=I%20bet&amp;url=https%3A%2F%2Fq.test%2Fp"');
    expect(html).toContain('href="https://www.linkedin.com/sharing/share-offsite/?url=https%3A%2F%2Fq.test%2Fp"');
    expect(html).not.toContain('bluesky');
    expect(html.match(/class="cursor-pointer text-center/g)).toHaveLength(2);
  });

  it('#214: says what is wrong with an amount it cannot read, and nothing for an empty field or a good amount', () => {
    expect(readAmount('')).toEqual({ value: null, problem: null });
    expect(readAmount('  ')).toEqual({ value: null, problem: null });
    expect(readAmount('25')).toEqual({ value: 25_000_000n, problem: null });
    expect(readAmount('$1,000.5')).toEqual({ value: 1_000_500_000n, problem: null });
    // There is no negative amount (a leading minus never gets here: see the next test).
    expect(readAmount('-5')).toEqual({ value: null, problem: "An amount can't be negative." });
    expect(readAmount('−5').problem).toMatch(/negative/);
    // Text that isn't a number gets the parser's own words.
    expect(readAmount('abc')).toEqual({ value: null, problem: 'Enter a number, e.g. 25 or 2.5.' });
  });

  it('#214: a minus in front of the amount switches Buy and Sell, and the sign is taken out', () => {
    expect(flipOnMinus('-', 'buy')).toEqual({ text: '', mode: 'sell' });
    expect(flipOnMinus('-5', 'buy')).toEqual({ text: '5', mode: 'sell' });
    expect(flipOnMinus('-5', 'sell')).toEqual({ text: '5', mode: 'buy' });
    // The other minus signs people type or paste, and a sign after a currency mark or a space.
    expect(flipOnMinus('−5', 'buy')).toEqual({ text: '5', mode: 'sell' });
    expect(flipOnMinus('–5', 'buy')).toEqual({ text: '5', mode: 'sell' });
    expect(flipOnMinus(' - 5', 'buy')).toEqual({ text: '5', mode: 'sell' });
    expect(flipOnMinus('$-2.5', 'buy')).toEqual({ text: '2.5', mode: 'sell' });
    expect(flipOnMinus('-0.5', 'sell')).toEqual({ text: '0.5', mode: 'buy' });
    // Without a leading minus the text and the tab stay as they are, thousands separators included.
    expect(flipOnMinus('25', 'buy')).toEqual({ text: '25', mode: 'buy' });
    expect(flipOnMinus('1,000', 'sell')).toEqual({ text: '1,000', mode: 'sell' });
    expect(flipOnMinus('', 'buy')).toEqual({ text: '', mode: 'buy' });
    expect(flipOnMinus('5-', 'buy')).toEqual({ text: '5-', mode: 'buy' });
    // The tab is switched once: a second sign stays and is told it can't be read as an amount.
    const twice = flipOnMinus('--5', 'buy');
    expect(twice).toEqual({ text: '-5', mode: 'sell' });
    expect(readAmount(twice.text).problem).toMatch(/negative/);
  });
});
