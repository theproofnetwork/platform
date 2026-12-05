import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { InstitutionsTable, type InstitutionColumn } from '@/app/institutions/InstitutionsTable';
import { BookDepthView } from '@/app/problems/[slug]/BookDepth';
import { MakerState } from '@/app/problems/[slug]/MakerState';
import { RankingTable, type RankRow } from '@/app/ranking/RankingRows';
import { PhoneSheet, Table, TableBody, Td } from '@/components/ui';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push() {}, refresh() {} }), usePathname: () => '/ranking' }));

/**
 * Issue #333, the phone layouts: a table is stacked rows there (the CSS of a row is `max-sm:`, so the table on a wider
 * screen is as it was), and the trade box a sheet. The browser check (`tests/workers/phone-width.test.ts`) looks at the
 * result in a phone; these keep the rules in the markup where `npm test` sees them.
 */
describe('tables stacked on a phone', () => {
  it('I333: a cell with a label carries it for the phone, one without carries nothing', () => {
    const html = renderToStaticMarkup(
      createElement(
        Table,
        null,
        createElement(
          TableBody,
          null,
          createElement('tr', null, createElement(Td, { label: 'Volume' }, '5'), createElement(Td, null, '6')),
        ),
      ),
    );
    expect(html).toContain('data-label="Volume"');
    expect(html.match(/data-label="/g)).toHaveLength(1);
    expect(html).toContain('max-sm:before:content-[attr(data-label)]');
  });

  const row: RankRow = {
    rank: 1,
    listed: true,
    handle: 'ada',
    isBot: false,
    official: false,
    institution: 'Example University',
    institutionHidden: false,
    netWorthMicro: '1000000000',
    profitMicro: '0',
    realisedMicro: '5000000',
    winRate: 0.6,
    volumeMicro: '0',
    openedMarkets: 7,
    proofs: 2,
  };

  it('I333: the ranking: a row is a grid on a phone with all six figures named, the heading row hidden, the sorted one bold', () => {
    const html = renderToStaticMarkup(
      createElement(RankingTable, {
        rows: [row],
        me: null,
        withInstitution: true,
        columns: 9,
        sorted: 'winRate',
        head: createElement('thead', { className: 'max-sm:hidden' }),
      }),
    );
    expect(html).toContain('max-sm:grid');
    for (const label of ['Net worth', 'Realised', 'Win rate', 'Volume', 'Opened', 'Proofs'])
      expect(html).toContain(`data-label="${label}"`);
    // The table and its body are blocks there, or the grid of a row has nothing to fill.
    expect(html.match(/<(table|tbody) class="[^"]*max-sm:block/g)).toHaveLength(2);
    // Only the cell of the order is bold: `Win rate` here.
    const bold = html.match(/<td[^>]*data-label="([^"]+)"[^>]*max-sm:font-semibold/g) ?? [];
    expect(bold).toHaveLength(1);
    expect(bold[0]).toContain('data-label="Win rate"');
  });

  it('I333: the institutions: the traders on the first line, the three figures named under it', () => {
    const columns: InstitutionColumn[] = [
      { sort: 'total', phrase: 'total gain', label: 'Total gain', title: '' },
      { sort: 'average', phrase: 'average gain', label: 'Average gain', title: '' },
      { sort: 'proofs', phrase: 'accepted proofs', label: 'Proofs', title: '' },
    ];
    const html = renderToStaticMarkup(
      createElement(InstitutionsTable, {
        rows: [
          {
            rank: 1,
            name: 'Example University',
            traders: 12,
            gainMicro: 5_000_000n,
            averageGainMicro: 400_000n,
            proofs: 3,
            volumeMicro: 0n,
          },
        ],
        columns,
        sort: 'total',
        order: 'desc',
        yours: null,
        href: () => '/institutions',
      }),
    );
    expect(html).toContain('max-sm:grid');
    expect(html).toContain('<thead class="max-sm:hidden">');
    for (const label of ['Gain', 'Average gain', 'Proofs']) expect(html).toContain(`data-label="${label}"`);
    expect(html).toContain('max-sm:after:content-[&#x27;_traders&#x27;]');
  });
});

describe('the sheet on a phone', () => {
  it('I333: closed, the panel is hidden on a phone and kept in the page, the bar is for a phone only', () => {
    const html = renderToStaticMarkup(
      // The props type requires children; this file is .ts, so no JSX.
      // eslint-disable-next-line react/no-children-prop
      createElement(PhoneSheet, {
        title: 'Trade',
        action: 'Trade',
        bar: 'Yes 35%',
        children: createElement('p', null, 'the box'),
      }),
    );
    // Hidden on a phone only: a wider screen shows the panel as it was.
    expect(html).toMatch(/<div id="[^"]+" tabindex="-1" class="[^"]*max-sm:hidden/);
    expect(html).toContain('the box');
    // The bar and its button: closed, named by what it controls.
    const id = html.match(/<div id="([^"]+)"/)![1];
    expect(html).toContain(`aria-controls="${id}"`);
    expect(html).toContain('aria-expanded="false"');
    expect(html).toMatch(/fixed inset-x-0 bottom-0[^"]*sm:hidden/);
    expect(html).toContain('Yes 35%');
    // No backdrop while it is closed.
    expect(html).not.toContain('bg-ink/40');
  });
});

/** Issue #333 with the book markets (#219): the maker line and the book keep 44 px targets on a phone only. */
describe('book market pieces on a phone', () => {
  it('I333: the "?" of the maker line is a 44 px target on a phone', () => {
    const html = renderToStaticMarkup(createElement(MakerState, { state: { phase: 'quoting', withdrawn: 0 } }));
    expect(html).toContain('max-sm:min-h-11 max-sm:min-w-11');
  });

  it('I333: the Yes/No toggle of the book is 44 px tall on a phone and as before on a wider screen', () => {
    const html = renderToStaticMarkup(
      createElement(BookDepthView, { view: null, failed: false, maker: { phase: 'quoting', withdrawn: 0 } }),
    );
    expect(html).toContain('min-h-7 px-3 max-sm:min-h-11 max-sm:px-5');
  });
});
