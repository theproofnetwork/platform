import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { HOLDERS_SHOWN, HoldersTable, MarketHoldersTable, type HoldersJson } from '@/app/problems/[slug]/Holders';

/** Issue #217: the problem page's Holders tab, in two columns. */

const holder = (handle: string, over: Partial<HoldersJson['items'][number]> = {}): HoldersJson['items'][number] => ({
  handle,
  displayName: handle,
  isBot: false,
  official: false,
  url: `http://test.local/u/${handle}`,
  positions: [{ outcome: 'yes', sharesMicro: '12345678' }],
  profitMicro: null,
  ...over,
});

const render = (data: Partial<HoldersJson> & Pick<HoldersJson, 'items'>) =>
  renderToStaticMarkup(
    createElement(HoldersTable, {
      data: { status: 'open', resolvedOutcome: null, total: data.items.length, ...data },
    }),
  );

/** The markup of one column, YES or NO. */
const column = (html: string, outcome: 'YES' | 'NO'): string => {
  const start = html.indexOf(`<section aria-label="Holders of ${outcome}"`);
  expect(start, `the ${outcome} column is there`).toBeGreaterThanOrEqual(0);
  const end = html.indexOf('</section>', start);
  return html.slice(start, end);
};

/** The handles in a column, in the order shown. */
const names = (html: string): string[] => [...html.matchAll(/href="\/u\/([^"]+)"/g)].map((m) => m[1]);

describe('the Holders tab (#217)', () => {
  it('F-217-AC10: while the market trades it names each account and its shares, no profit column', () => {
    const html = render({
      items: [
        holder('bob'),
        holder('dave', {
          positions: [
            { outcome: 'yes', sharesMicro: '3500000' },
            { outcome: 'no', sharesMicro: '2000000' },
          ],
        }),
      ],
    });
    expect(html).toContain('href="/u/bob"');
    expect(html).toContain('@bob');
    // Truncated to two decimals, as a profile shows shares.
    expect(column(html, 'YES')).toContain('>12.34<');
    expect(column(html, 'YES')).toContain('>3.5<');
    expect(column(html, 'NO')).toContain('>2<');
    expect(html).toContain('>Shares<');
    expect(html).not.toContain('>Made<');
    expect(html).toContain('Once it resolves');
  });

  it('F-217-AC15: two columns, YES and NO, the biggest position first in each; an account with both is in both', () => {
    const html = render({
      items: [
        holder('small-yes', { positions: [{ outcome: 'yes', sharesMicro: '1000000' }] }),
        holder('big-no', { positions: [{ outcome: 'no', sharesMicro: '90000000' }] }),
        holder('big-yes', { positions: [{ outcome: 'yes', sharesMicro: '50000000' }] }),
        holder('mid-no', { positions: [{ outcome: 'no', sharesMicro: '7000000' }] }),
        holder('both', {
          positions: [
            { outcome: 'yes', sharesMicro: '20000000' },
            { outcome: 'no', sharesMicro: '8000000' },
          ],
        }),
        // The same size: by name, so the order is the same on every poll.
        holder('zed', { positions: [{ outcome: 'yes', sharesMicro: '1000000' }] }),
      ],
    });
    expect(names(column(html, 'YES'))).toEqual(['big-yes', 'both', 'small-yes', 'zed']);
    expect(names(column(html, 'NO'))).toEqual(['big-no', 'both', 'mid-no']);
    // YES first, then NO: the left column and the right.
    expect(html.indexOf('Holders of YES')).toBeLessThan(html.indexOf('Holders of NO'));
    // The columns are side by side on a wide screen, one above the other on a phone.
    expect(html).toContain('sm:grid-cols-2');
  });

  it('F-217-AC15: a side nobody holds says so, and has no table', () => {
    const html = render({ items: [holder('bob')] });
    expect(column(html, 'NO')).toContain('none');
    expect(column(html, 'NO')).not.toContain('<table');
    expect(column(html, 'YES')).toContain('<table');
  });

  it('F-217-AC11: once resolved it says what each held at the end and what it made, a loss in red; those who sold out are listed under', () => {
    const html = render({
      status: 'resolved',
      resolvedOutcome: 'yes',
      items: [
        holder('bob', { profitMicro: '14000000' }),
        holder('erin', { positions: [], profitMicro: '650000' }),
        holder('dave', { positions: [{ outcome: 'no', sharesMicro: '15000000' }], profitMicro: '-3300000' }),
      ],
    });
    expect(html).toContain('>Held at the end<');
    expect(html).toContain('>Made<');
    expect(column(html, 'YES')).toMatch(/text-up">\+14\s/);
    expect(column(html, 'NO')).toMatch(/text-down">−3\.3\s/);
    // Sold out: in neither column, under both with what they made.
    expect(names(column(html, 'YES'))).toEqual(['bob']);
    expect(names(column(html, 'NO'))).toEqual(['dave']);
    expect(html).toMatch(/Sold out before it resolved:.*href="\/u\/erin".*\+0\.65/);
  });

  it('F-217-AC12: an agent’s account is marked, the platform’s own account has its tick', () => {
    const html = render({ items: [holder('helper-bot', { isBot: true }), holder('qedmarket', { official: true })] });
    expect(html).toContain('agent');
    expect(html).toContain('aria-label="official account"');
  });

  it('F-217-AC13: ten of each column are shown, with a "Load more" button for the rest, and a note when the list was cut', () => {
    const items = Array.from({ length: HOLDERS_SHOWN + 5 }, (_, i) => holder(`trader-${String(i).padStart(2, '0')}`));
    const html = render({ items, total: 400 });
    expect(HOLDERS_SHOWN).toBe(10);
    expect(names(column(html, 'YES'))).toHaveLength(HOLDERS_SHOWN);
    expect(html).toContain('Load more');
    expect(html).not.toContain('Show all');
    expect(html).toContain(`The first ${HOLDERS_SHOWN + 5} of 400 holders.`);
    // With few enough on each side there is nothing to load.
    expect(render({ items: items.slice(0, HOLDERS_SHOWN) })).not.toContain('Load more');
  });

  it('F-217-AC16: the column heading is the outcome alone, no "biggest first"', () => {
    const html = render({
      items: [holder('bob'), holder('erin', { positions: [{ outcome: 'no', sharesMicro: '5000000' }] })],
    });
    expect(html).not.toContain('biggest first');
    expect(html).toContain('>YES<');
    expect(html).toContain('>NO<');
    // A side nobody holds still says so.
    expect(column(render({ items: [holder('bob')] }), 'NO')).toContain('none');
  });

  it('F-217-AC14: an empty list says nobody holds it, a voided one says so', () => {
    expect(render({ items: [] })).toContain('Nobody holds it yet.');
    expect(render({ status: 'voided', items: [] })).toContain('Voided: nobody holds it.');
  });
});

describe('the pro Holders table', () => {
  it('keeps an account’s shares and realised profit on separate market rows', () => {
    const html = renderToStaticMarkup(
      createElement(MarketHoldersTable, {
        filter: 'all',
        sort: { by: 'total', direction: 'descending' },
        onSort: () => {},
        markets: [
          {
            id: 'later',
            label: 'by 1 Dec 2027',
            data: {
              status: 'open',
              resolvedOutcome: null,
              total: 1,
              items: [holder('bob', { positions: [{ outcome: 'no', sharesMicro: '17000000' }] })],
            },
          },
          {
            id: 'earlier',
            label: 'by 1 Jun 2027',
            data: {
              status: 'resolved',
              resolvedOutcome: 'yes',
              total: 1,
              items: [holder('bob', { profitMicro: '14000000' })],
            },
          },
        ],
      }),
    );
    const rows = [...html.matchAll(/<tr[^>]*>.*?<\/tr>/g)].slice(1).map(([row]) => row);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain('@bob');
    expect(rows[0]).toContain('by 1 Dec 2027');
    expect(rows[0]).toContain('>17<');
    expect(rows[0]).not.toContain('+14');
    expect(rows[1]).toContain('@bob');
    expect(rows[1]).toContain('by 1 Jun 2027');
    expect(rows[1]).toContain('+14');
  });

  it('filters positive positions and sorts by the chosen share column in either direction', () => {
    const items = [
      holder('yes-only'),
      holder('no-large', { positions: [{ outcome: 'no', sharesMicro: '17000000' }] }),
      holder('both', {
        positions: [
          { outcome: 'yes', sharesMicro: '21000000' },
          { outcome: 'no', sharesMicro: '2000000' },
        ],
      }),
    ];
    const markets: Parameters<typeof MarketHoldersTable>[0]['markets'] = [
      { id: 'm', label: 'by 1 Dec 2027', data: { status: 'open', resolvedOutcome: null, total: items.length, items } },
    ];
    const renderOutcome = (filter: 'yes' | 'no', direction: 'ascending' | 'descending') =>
      renderToStaticMarkup(
        createElement(MarketHoldersTable, {
          markets,
          filter,
          sort: { by: filter, direction },
          onSort: () => {},
        }),
      );
    const noAscending = renderOutcome('no', 'ascending');
    expect(names(noAscending)).toEqual(['both', 'no-large']);
    expect(noAscending).toMatch(/aria-sort="ascending"[^>]*><button[^>]*aria-label="Sort by NO shares"/);
    expect(names(renderOutcome('no', 'descending'))).toEqual(['no-large', 'both']);
    expect(names(renderOutcome('yes', 'descending'))).toEqual(['both', 'yes-only']);
  });
});
