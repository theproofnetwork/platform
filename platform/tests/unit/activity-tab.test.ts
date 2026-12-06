import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh() {}, push() {}, replace() {} }),
  usePathname: () => '/problems/100',
  useSearchParams: () => new URLSearchParams(),
}));
const { Comments } = await import('@/app/problems/[slug]/Comments');

const render = (activity: boolean = true, mentioned?: { count: number; list: ReturnType<typeof createElement> }) =>
  renderToStaticMarkup(
    createElement(Comments, {
      problemId: 'p',
      initial: { comments: [], replies: [], nextCursor: null, total: 3 },
      viewer: { signedIn: false, handle: null },
      version: 0,
      activity: activity ? createElement('table', { id: 'the-tape' }) : undefined,
      mentioned,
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

describe('the tabs that are only there when they have something', () => {
  it('without the trades passed in, the discussion has no Activity tab', () => {
    const html = render(false);
    expect(html).toContain('Discussion (3)');
    expect(html).not.toContain('Activity');
  });

  it('the comments of other problems that link here are a last tab, "Mentioned in", with their number', () => {
    const html = render(true, { count: 2, list: createElement('ul', { id: 'the-mentions' }) });
    const tabs = [...html.matchAll(/role="tab"[^>]*>([^<]*(?:<!-- -->[^<]*)*)</g)].map((m) =>
      m[1].replaceAll('<!-- -->', ''),
    );
    expect(tabs).toEqual(['Discussion (3)', 'Activity', 'Mentioned in (2)']);
    expect(html).toContain('id="the-mentions"');
    expect(render()).not.toContain('Mentioned in');
  });
});
