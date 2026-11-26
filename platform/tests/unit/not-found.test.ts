import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import NotFound from '@/app/not-found';

describe('the 404 page', () => {
  it('I48: says so in the site’s style and links home', () => {
    const html = renderToStaticMarkup(createElement(NotFound));
    expect(html).toContain('Page not found');
    expect(html).toMatch(/<a[^>]*href="\/"[^>]*>Back to the markets<\/a>/);
  });
});
