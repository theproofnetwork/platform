import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { TradeBox } from '@/app/problems/[slug]/TradeBox';
import type { MarketJson } from '@/components/market-types';

// Rendered outside Next: the order hook only needs a router to refresh with.
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh() {} }), usePathname: () => '/' }));

const market = (frozen: boolean) =>
  ({
    id: 'm',
    slug: 'm',
    label: 'by 31 Jan 2027',
    question: 'Collatz solved by 31 Jan 2027?',
    status: 'open',
    dueAt: '2027-01-31T23:59:59.000Z',
    b: 144269504,
    collateralMicro: '100000000',
    outcomes: [
      { id: 'y', label: 'yes', sharesMicro: '0', price: 0.5 },
      { id: 'n', label: 'no', sharesMicro: '0', price: 0.5 },
    ],
    resubmitUntil: null,
    frozen,
  }) as unknown as MarketJson;

const render = (m: MarketJson) =>
  renderToStaticMarkup(
    createElement(TradeBox, {
      markets: [m],
      market: m,
      onSelect: () => {},
      cashMicro: 100_000_000n,
      signedIn: true,
      onFilled: () => {},
    }),
  );

describe('a frozen market', () => {
  it('issue #86 shows that trading is paused while a proof is checked, and offers no order', () => {
    const html = render(market(true));
    expect(html).toContain('Trading is paused while a proof is checked.');
    const buttons = html.match(/<button[^>]*>/g) ?? [];
    expect(buttons.length).toBeGreaterThan(0);
    for (const b of buttons) expect(b).toContain('disabled=""');
  });

  it('issue #86 an open market that isn’t frozen trades as before', () => {
    expect(render(market(false))).not.toContain('Trading is paused');
  });
});
