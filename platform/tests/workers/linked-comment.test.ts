import { afterEach, describe, expect, it } from 'vitest';
import { chromePath, openPage, type Page } from './chrome';

/**
 * Issue #37: a comment's link (`/comments/<id>`) opens its problem's page with
 * the comment highlighted, whichever page of the discussion it is on. Against
 * the seeded database (`scripts/seed.ts`, `seedLongDiscussion`): its deep reply
 * "Only up to a constant." is on the discussion's second page.
 */
const base = process.env.WORKERS_URL;

interface Entry {
  id: string;
  body: string;
  parentId: string | null;
  problem: { id: string };
}

async function feed(): Promise<Entry[]> {
  const res = await fetch(`${base}/api/v1/comments?limit=100`);
  return (await res.json()).items;
}

const state = `(() => {
  const el = document.querySelector('[data-highlighted]');
  const anchor = location.hash ? document.getElementById(location.hash.slice(1)) : null;
  const box = anchor?.getBoundingClientRect();
  return {
    path: location.pathname + location.search,
    highlighted: document.querySelectorAll('[data-highlighted]').length,
    anchored: anchor === el,
    inBlock: !!el?.closest('section[aria-label="Linked comment"]'),
    block: document.querySelector('section[aria-label="Linked comment"]')?.innerText ?? null,
    visible: !!box && box.top >= 0 && box.bottom <= innerHeight,
    width: document.documentElement.scrollWidth,
  };
})()`;

type State = {
  path: string;
  highlighted: number;
  anchored: boolean;
  inBlock: boolean;
  block: string | null;
  visible: boolean;
  width: number;
};

describe.skipIf(!base || !chromePath)('a comment’s link', () => {
  let page: Page | undefined;
  afterEach(async () => {
    await page?.close();
    page = undefined;
  });

  async function open(path: string, width: number): Promise<State> {
    page = await openPage('about:blank');
    await page.send('Emulation.setDeviceMetricsOverride', {
      width,
      height: 800,
      deviceScaleFactor: 1,
      mobile: width < 720,
    });
    await page.send('Page.navigate', { url: `${base}${path}` });
    // Loaded and scrolled to the comment (the navigation's old page may answer first).
    for (let i = 0; i < 100; i++) {
      const ready = await page
        .evaluate<boolean>(`document.readyState === 'complete' && location.pathname.startsWith('/problems/')`)
        .catch(() => false);
      if (ready) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    await new Promise((r) => setTimeout(r, 800));
    return page.evaluate<State>(state);
  }

  for (const width of [390, 1280]) {
    it(`I37: a reply on the discussion's second page shows first, highlighted, with its thread (${width}px)`, async () => {
      const deep = (await feed()).find((c) => c.body === 'Only up to a constant.');
      expect(deep).toBeDefined();
      const s = await open(`/comments/${deep!.id}`, width);
      expect(s.path).toMatch(new RegExp(`^/problems/[^/?]+\\?comment=${deep!.id}$`));
      expect(s.highlighted).toBe(1);
      expect(s.anchored).toBe(true);
      expect(s.inBlock).toBe(true);
      // The comments it answers come with it, root first.
      expect(s.block).toMatch(/usual heuristic[\s\S]*independence[\s\S]*small n[\s\S]*Only up to a constant/);
      expect(s.visible).toBe(true);
      expect(s.width).toBeLessThanOrEqual(width);
    });
  }

  it('I37: a comment on the first page is highlighted where it is, without a block', async () => {
    const comments = await feed();
    const deep = comments.find((c) => c.body === 'Only up to a constant.')!;
    // The newest top-level comment on the same problem: on the first page.
    const newest = comments.find((c) => c.problem.id === deep.problem.id && c.parentId === null)!;
    const s = await open(`/comments/${newest.id}`, 1280);
    expect(s.highlighted).toBe(1);
    expect(s.anchored).toBe(true);
    expect(s.block).toBeNull();
    expect(s.visible).toBe(true);
  });
});

describe.skipIf(!base)('a comment’s link preview', () => {
  it('I37: the page it opens names the comment, its author and an image of it, which renders on Workers', async () => {
    const deep = (await feed()).find((c) => c.body === 'Only up to a constant.')!;
    const html = await (await fetch(`${base}/comments/${deep.id}`)).text();
    const meta = (key: string) =>
      new RegExp(`<meta (?:property|name)="${key}" content="([^"]*)"`).exec(html)?.[1].replace(/&amp;/g, '&');
    expect(meta('og:title')).toMatch(/ on P\d+: /);
    expect(meta('og:description')).toBe('Only up to a constant.');
    expect(meta('twitter:card')).toBe('summary_large_image');
    const image = meta('og:image')!;
    expect(new URL(image).pathname).toBe(`/comments/${deep.id}/image`);

    const res = await fetch(`${base}/comments/${deep.id}/image`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/png');
    const png = new Uint8Array(await res.arrayBuffer());
    expect([...png.slice(1, 4)].map((b) => String.fromCharCode(b)).join('')).toBe('PNG');
    // 1200 × 630, from the header.
    const view = new DataView(png.buffer);
    expect([view.getUint32(16), view.getUint32(20)]).toEqual([1200, 630]);

    expect((await fetch(`${base}/comments/00000000-0000-0000-0000-000000000000/image`)).status).toBe(404);
    expect((await fetch(`${base}/comments/nope/image`)).status).toBe(404);
  });
});
