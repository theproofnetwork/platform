import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Collapsible } from '@/components/ui';
import { rememberOpen } from '@/components/ui/Collapsible';

const props = (open: boolean) => ({
  cookie: 'home_onboarding_open',
  open,
  summary: 'How it works',
  children: createElement('ol', null, 'the four steps'),
});

describe('a section that folds away and stays folded (#78: the dashboard’s onboarding block)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('I78: renders open or folded as the cookie the server read says, with the content inside either way', () => {
    const open = renderToStaticMarkup(createElement(Collapsible, props(true)));
    const folded = renderToStaticMarkup(createElement(Collapsible, props(false)));
    expect(open).toMatch(/^<details open=""/);
    expect(folded).toMatch(/^<details class=/);
    expect(folded).not.toContain(' open=""');
    expect(folded).toContain('How it works');
    expect(folded).toContain('the four steps');
  });

  it('I78: folding or opening it stores that in its cookie for a year, which the next page load reads', () => {
    const jar = { cookie: '' };
    vi.stubGlobal('document', jar);
    // What its `onToggle` calls (the component uses hooks now, for its animation, so it can't be called bare).
    rememberOpen('home_onboarding_open', false);
    expect(jar.cookie).toBe('home_onboarding_open=0; path=/; max-age=31536000; samesite=lax');
    rememberOpen('home_onboarding_open', true);
    expect(jar.cookie).toBe('home_onboarding_open=1; path=/; max-age=31536000; samesite=lax');
  });

  it('I78: the heading’s margins can be set by the caller', () => {
    const html = renderToStaticMarkup(createElement(Collapsible, { ...props(true), summaryClassName: 'mt-0' }));
    expect(html).toMatch(/<summary class="[^"]*\bmt-0\b/);
    expect(html).not.toMatch(/<summary class="[^"]*\bmt-7\b/);
  });
});
