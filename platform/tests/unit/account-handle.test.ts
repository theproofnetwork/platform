import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AccountHandle } from '@/components/AccountHandle';

const render = (handle: string, official: boolean) =>
  renderToStaticMarkup(createElement(AccountHandle, { handle, official }));

describe('#78: the official tick beside an account', () => {
  it('shows for the platform account only, from its flag and never from its handle', () => {
    expect(render('qedmarket', true)).toContain('aria-label="official account"');
    expect(render('qedmarket', true)).toMatch(/@(<!-- -->)?qedmarket/);
    // A handle alone draws nothing: the flag decides.
    expect(render('qedmarket', false)).not.toContain('official account');
    expect(render('alice', false)).not.toContain('official account');
  });
});
