import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import PrivacyPage from '@/app/privacy/page';

/** Issue #260: "Show me on the ranking", on the account page and on the privacy page. */
describe('the setting to leave the ranking (#260)', () => {
  it('F-260-AC4: the account page has the setting, and the privacy page says it can be turned off', () => {
    // The account page needs a session to render; its source has the checkbox, for everyone (not only with an
    // institution).
    const account = readFileSync('src/app/account/page.tsx', 'utf8');
    expect(account).toMatch(/field="showOnRanking"[^]*label="Show me on the ranking"/);
    expect(account.indexOf('field="showOnRanking"')).toBeLessThan(account.indexOf('{account.institution && ('));
    const privacy = renderToStaticMarkup(createElement(PrivacyPage))
      .replace(/<[^>]+>/g, '')
      .replace(/\s+/g, ' ');
    expect(privacy).toContain('unless you turn off “Show me on the ranking” on your account page');
    expect(privacy).toContain('whether you are shown on the ranking at all');
  });
});
