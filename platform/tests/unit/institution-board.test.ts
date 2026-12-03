import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import PrivacyPage from '@/app/privacy/page';
import { FilterBar, type FilterField, type OrderBy } from '@/components/FilterBar';
import { institutionBoardPath } from '@/lib/nav';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push() {} }) }));

/** Issue #239: an institution's board on the ranking. */

const ORDER: OrderBy = {
  sortKey: 'sort',
  value: 'netWorth',
  defaultValue: 'netWorth',
  options: [
    { value: 'netWorth', label: 'Net worth' },
    { value: 'roi', label: 'Return' },
  ],
  direction: { key: 'order', value: 'desc', default: 'desc', labels: { desc: 'Most first', asc: 'Least first' } },
};

const INSTITUTIONS = [
  { value: 'Example University', label: 'Example University', hint: 'yours, 2' },
  { value: 'ETH Zurich', label: 'ETH Zurich', hint: '3' },
];

/** The ranking page's bar: the board, the trader and the order. */
const bar = (institution: string | null, order: Partial<OrderBy> = {}, trader: string | null = null) => {
  const fields: FilterField[] = [
    { kind: 'choice', key: 'institution', label: 'Institution', value: institution, options: INSTITUTIONS },
    { kind: 'text', key: 'trader', label: 'Trader', value: trader },
  ];
  return renderToStaticMarkup(createElement(FilterBar, { path: '/ranking', fields, order: { ...ORDER, ...order } }));
};

/** What a person reads: the markup without its tags. */
const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

describe('institution boards (#239)', () => {
  it('F-239-AC4, #336: the board is a filter: a chip names it, with a cross that leads back to everyone', () => {
    const html = bar('ETH Zurich');
    expect(text(html)).toContain('Institution: ETH Zurich');
    expect(html).toContain('href="/ranking"');
    expect(html).toContain('aria-label="Remove the institution filter"');
    // Everyone's board: no chip, and the bar still offers the filter.
    expect(text(bar(null))).not.toContain('Institution:');
    expect(text(bar(null))).toContain('Filter by');
  });

  it('F-239-AC4, #336: keeps the order when the board is taken off, and an institution not in the list stays chosen', () => {
    const html = bar('Nowhere', { value: 'roi', direction: { ...ORDER.direction!, value: 'asc' } });
    expect(text(html)).toContain('Institution: Nowhere');
    expect(html).toContain('href="/ranking?sort=roi&amp;order=asc"');
  });

  it('F-239-AC4, #336: without JavaScript the bar is a plain GET form to the ranking, with the board offered', () => {
    const html = bar('ETH Zurich', { value: 'roi' });
    expect(html).toMatch(/<form[^>]*action="\/ranking"[^>]*method="get"/);
    expect(html).toContain('name="institution"');
    expect(html).toContain('name="trader"');
    expect(html).toContain('<input type="hidden" name="sort" value="roi"/>');
    expect(html).toMatch(/<option value="ETH Zurich" selected=""/);
  });

  it('F-239-AC4: an institution links to its own board', () => {
    expect(institutionBoardPath('ETH Zurich')).toBe('/ranking?institution=ETH+Zurich');
    expect(institutionBoardPath('A & B')).toBe('/ranking?institution=A+%26+B');
  });

  it('F-239-AC5, #262: the privacy page says every account and its institution are on the ranking, with no opting out', () => {
    const text = renderToStaticMarkup(createElement(PrivacyPage))
      .replace(/<[^>]+>/g, '')
      .replace(/&#x27;/g, "'");
    expect(text).toContain('Every account is on the ranking, with no opting out');
    expect(text).toContain("lists you on your institution's board");
    expect(text).not.toContain('until you turn it off');
  });
});
