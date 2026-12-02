import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AccountTick } from '@/components/AccountHandle';

/** Issue #269: the official tick on the middle of the handle's letters, not above it. */
describe('the official tick (#269)', () => {
  it('F-269-AC1: is aligned on the middle of the text, not by a fixed offset', () => {
    const html = renderToStaticMarkup(createElement(AccountTick, { official: true }));
    expect(html).toContain('align-middle');
    expect(html).not.toMatch(/align-\[/);
    expect(renderToStaticMarkup(createElement(AccountTick, { official: false }))).toBe('');
  });
});
