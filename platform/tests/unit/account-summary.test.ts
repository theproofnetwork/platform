import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AccountSummary } from '@/app/account/AccountSummary';

const render = (institution: string | null) =>
  renderToStaticMarkup(
    createElement(AccountSummary, {
      displayName: 'Ada <b>Lovelace</b>',
      handle: 'ada',
      balanceMicro: 997_540_000n,
      email: 'ada@example.org',
      institution,
    }),
  );

describe('the settings page’s head (#78)', () => {
  it('I78: name and handle in one column; balance, email and institution one under the other in the next', () => {
    const html = render('ETH Zürich');
    const [names, column] = html.split('<dl');
    expect(names).toContain('<h1');
    expect(names).toContain('@ada');
    expect(names).not.toContain('Balance');
    // A column of its own, each label above the next.
    expect(column).toContain('grid-cols-[max-content_minmax(0,1fr)]');
    const labels = [...column.matchAll(/<dt[^>]*>([^<]*)<\/dt>/g)].map((m) => m[1]);
    expect(labels).toEqual(['Balance', 'Email', 'Institution']);
    expect(column).toContain('997.54');
    expect(column).toContain('ada@example.org');
    expect(column).toContain('ETH Zürich');
  });

  it('I78: without an institution the column has balance and email only', () => {
    const labels = [...render(null).matchAll(/<dt[^>]*>([^<]*)<\/dt>/g)].map((m) => m[1]);
    expect(labels).toEqual(['Balance', 'Email']);
  });

  it('I78: the name is text, never markup', () => {
    expect(render(null)).toContain('Ada &lt;b&gt;Lovelace&lt;/b&gt;');
  });
});
