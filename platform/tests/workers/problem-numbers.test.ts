import { afterEach, describe, expect, it } from 'vitest';
import { chromePath, openPage, type Page } from './chrome';

/**
 * Issue #38: a problem's canonical page is `/problems/<number>`; `/p/<number>`,
 * `/p/<slug>` (the share link) and the old `/problems/<slug>` redirect there,
 * keeping the query. Against the seeded database (`scripts/seed.ts`).
 */
const base = process.env.WORKERS_URL;

async function aProblem(): Promise<{ number: number; slug: string; market: string }> {
  const list = await (await fetch(`${base}/api/v1/markets?grouped=true&limit=1`)).json();
  const m = list.items[0];
  return { number: m.problem.number, slug: m.problem.slug, market: m.slug };
}

async function location(path: string): Promise<string | null> {
  const res = await fetch(`${base}${path}`, { redirect: 'manual' });
  const to = res.headers.get('location');
  return to && new URL(to, base).pathname + new URL(to, base).search;
}

describe.skipIf(!base)('problem numbers', () => {
  it('I38: /p/<number>, /p/<slug> and /problems/<slug> redirect to /problems/<number>, with the query', async () => {
    const p = await aProblem();
    expect(await location(`/p/${p.number}`)).toBe(`/problems/${p.number}`);
    expect(await location(`/p/P${p.number}`)).toBe(`/problems/${p.number}`);
    expect(await location(`/p/${p.slug}`)).toBe(`/problems/${p.number}`);
    expect(await location(`/problems/${p.slug}?market=${p.market}`)).toBe(`/problems/${p.number}?market=${p.market}`);
    expect(await location(`/markets/${p.market}`)).toBe(`/problems/${p.number}?market=${p.market}`);
    const page = await fetch(`${base}/problems/${p.number}`, { redirect: 'manual' });
    expect(page.status).toBe(200);
    expect((await fetch(`${base}/p/no-such-problem`, { redirect: 'manual' })).status).toBe(404);
  });
});

describe.skipIf(!base || !chromePath)('a problem’s page', () => {
  let page: Page | undefined;
  afterEach(async () => {
    await page?.close();
    page = undefined;
  });

  for (const width of [390, 1280]) {
    it(`I38: shows its short id, and P<number> in a comment links to that problem (${width}px)`, async () => {
      // The seed's comment naming Goldbach by its number, on the twin primes problem.
      const feed = await (await fetch(`${base}/api/v1/comments?limit=100`)).json();
      const c = feed.items.find((x: { body: string }) => /\bP\d{3,}\b/.test(x.body));
      expect(c).toBeDefined();
      const named = /\bP(\d{3,})\b/.exec(c.body)![1];
      page = await openPage('about:blank');
      await page.send('Emulation.setDeviceMetricsOverride', {
        width,
        height: 800,
        deviceScaleFactor: 1,
        mobile: width < 720,
      });
      await page.send('Page.navigate', { url: `${base}/problems/${c.problem.number}` });
      for (let i = 0; i < 100; i++) {
        const ready = await page
          .evaluate<boolean>(`document.readyState === 'complete' && !!document.querySelector('#discussion')`)
          .catch(() => false);
        if (ready) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      const s = await page.evaluate<{ head: string; links: string[]; width: number }>(`({
        head: document.querySelector('main')?.innerText.slice(0, 200) ?? '',
        links: [...document.querySelectorAll('#discussion a[href^="/problems/"]')].map((a) => a.getAttribute('href') + ' ' + a.textContent),
        width: document.documentElement.scrollWidth,
      })`);
      expect(s.head).toContain(`P${c.problem.number}`);
      expect(s.links).toContain(`/problems/${named} P${named}`);
      expect(s.width).toBeLessThanOrEqual(width);
    });
  }
});

describe.skipIf(!base || !chromePath)('the home page', () => {
  let page: Page | undefined;
  afterEach(async () => {
    await page?.close();
    page = undefined;
  });

  for (const width of [390, 1280]) {
    // Since #77 each row is a card; its title still starts with the short id.
    it(`I38: each row starts with its problem's short id, level with the title (${width}px)`, async () => {
      page = await openPage('about:blank');
      await page.send('Emulation.setDeviceMetricsOverride', {
        width,
        height: 800,
        deviceScaleFactor: 1,
        mobile: width < 720,
      });
      await page.send('Page.navigate', { url: `${base}/` });
      for (let i = 0; i < 100; i++) {
        const ready = await page
          .evaluate<boolean>(
            `document.readyState === 'complete' && !!document.querySelector('main li a[href^="/problems/"]')`,
          )
          .catch(() => false);
        if (ready) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      const rows = await page.evaluate<{ id: string; href: string; drop: number }[]>(`
        [...document.querySelectorAll('main li')].filter((li) => li.querySelector('[data-short-id]')).map((li) => {
          const id = li.querySelector('[data-short-id]');
          const a = id.parentElement.querySelector('a[href^="/problems/"]');
          return { id: id.textContent, href: a.getAttribute('href'), drop: Math.abs(id.getBoundingClientRect().bottom - a.getBoundingClientRect().bottom) };
        })`);
      expect(rows.length).toBeGreaterThan(0);
      for (const r of rows) {
        expect(r.id).toMatch(/^P\d{3,}$/);
        expect(r.href.startsWith(`/problems/${r.id.slice(1)}`)).toBe(true);
        // On one line with the title: its baseline, give or take the fonts' descents.
        expect(r.drop).toBeLessThan(8);
      }
      expect(await page.evaluate<number>('document.documentElement.scrollWidth')).toBeLessThanOrEqual(width);
    });
  }
});
