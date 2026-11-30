import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import PrivacyPage from '@/app/privacy/page';
import { openApiDocument } from '@/server/api/openapi';

/** Issue #257: the ranking lists a trader from the first trade; its figures count resolved markets only. */
describe('how the ranking says who is on it (#257)', () => {
  it('F-257-AC3: the API docs and the privacy page say a trader is listed from the first trade, figures from resolved markets', () => {
    const ranking = openApiDocument().paths?.['/ranking']?.get?.description;
    expect(ranking).toContain('listed from their first trade, in any market');
    expect(ranking).toContain('the figures count resolved markets only');
    const privacy = renderToStaticMarkup(createElement(PrivacyPage))
      .replace(/<[^>]+>/g, '')
      .replace(/\s+/g, ' ');
    expect(privacy).toContain('the ranking lists your handle from your first trade');
    expect(privacy).toContain('never your balance or open positions');
  });
});
