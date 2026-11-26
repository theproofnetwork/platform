import { afterEach, describe, expect, it } from 'vitest';
import { chromePath, openPage, type Page } from './chrome';

/**
 * Issue #47: a profile shows the trader's positions, grouped by problem, and
 * the resolved ones with won or lost, on a phone too. Against the seeded
 * database, on the profile of someone who commented.
 */
const base = process.env.WORKERS_URL;

describe.skipIf(!base || !chromePath)('a profile’s positions', () => {
  let page: Page | undefined;
  afterEach(async () => {
    await page?.close();
    page = undefined;
  });

  for (const width of [390, 1280]) {
    it(`I47: show the positions by problem and the resolved ones apart (${width}px)`, async () => {
      const feed = await (await fetch(`${base}/api/v1/comments?limit=100`)).json();
      const handles: string[] = [
        ...new Set<string>(feed.items.map((c: { author: { handle: string } }) => c.author.handle)),
      ];
      let handle: string | undefined;
      for (const h of handles) {
        const p = await (await fetch(`${base}/api/v1/accounts/${h}/positions`)).json();
        if (p.open.length > 0 && p.resolved.length > 0) {
          handle = h;
          break;
        }
      }
      expect(handle).toBeDefined();
      page = await openPage('about:blank');
      await page.send('Emulation.setDeviceMetricsOverride', {
        width,
        height: 800,
        deviceScaleFactor: 1,
        mobile: width < 720,
      });
      await page.send('Page.navigate', { url: `${base}/u/${handle}` });
      for (let i = 0; i < 100; i++) {
        const ready = await page
          .evaluate<boolean>(`document.readyState === 'complete' && location.pathname.startsWith('/u/')`)
          .catch(() => false);
        if (ready) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      const s = await page.evaluate<{ open: string; resolved: string; width: number }>(`({
        open: document.querySelector('section[aria-labelledby="positions"]')?.innerText ?? '',
        resolved: document.querySelector('section[aria-labelledby="resolved"]')?.innerText ?? '',
        width: document.documentElement.scrollWidth,
      })`);
      expect(s.open).toMatch(/\d+(\.\d+)? (YES|NO) @ by /);
      expect(s.resolved).toMatch(/\b(won|lost)\b/);
      expect(s.width).toBeLessThanOrEqual(width);
    });
  }
});
