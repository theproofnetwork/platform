import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import PrivacyPage from '@/app/privacy/page';
import { INSTITUTION_SHOWN_ABOVE } from '@/lib/ranking';

/** Issue #343: one documented threshold, and the privacy page says it. */
describe('the institution threshold (#343)', () => {
  it('F-343-AC4: one constant, and the privacy page says an institution is shown only above it', () => {
    expect(INSTITUTION_SHOWN_ABOVE).toBe(5);
    const privacy = renderToStaticMarkup(createElement(PrivacyPage))
      .replace(/<[^>]+>/g, '')
      .replace(/\s+/g, ' ');
    expect(privacy).toContain('your institution (only once more than 5 confirmed accounts are from it)');
  });
});
