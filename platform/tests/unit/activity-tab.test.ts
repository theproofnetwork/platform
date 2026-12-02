import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh() {}, push() {}, replace() {} }),
  usePathname: () => '/problems/100',
  useSearchParams: () => new URLSearchParams(),
}));
const { Comments } = await import('@/app/problems/[slug]/Comments');

const render = (activity: boolean = true) =>
  renderToStaticMarkup(
    createElement(Comments, {
      problemId: 'p',
      initial: { comments: [], replies: [], nextCursor: null, total: 3 },
      viewer: { signedIn: false, handle: null },
      version: 0,
      activity: activity ? createElement('table', { id: 'the-tape' }) : undefined,
    }),
  );

describe('Activity beside Discussion (#171)', () => {
  it('F-171-AC17: Discussion and Activity are two tabs side by side as the heading, Discussion shown first', () => {
    const html = render();
    const tabs = [
      ...html.matchAll(/<button[^>]*role="tab"[^>]*aria-selected="(true|false)"[^>]*>([^<]*(?:<!-- -->[^<]*)*)</g),
    ].map((m) => [m[2].replaceAll('<!-- -->', ''), m[1]]);
    expect(tabs).toEqual([
      ['Discussion (3)', 'true'],
      ['Activity', 'false'],
    ]);
    expect(html).toMatch(/\[font-variant-caps:small-caps\]/);
  });

  it('F-171-AC17: the trades are in the Activity panel, mounted but hidden until it is chosen', () => {
    const html = render();
    const panel = html.slice(html.lastIndexOf('<div', html.lastIndexOf('role="tabpanel"')));
    expect(panel).toContain('data-state="inactive"');
    expect(panel).toContain('id="the-tape"');
  });
});

describe('the pro layout (#211)', () => {
  it('without the trades passed in, the discussion has no Activity tab: they are a tab beside the charts', () => {
    const html = render(false);
    expect(html).toContain('Discussion (3)');
    expect(html).not.toContain('Activity');
  });
});
