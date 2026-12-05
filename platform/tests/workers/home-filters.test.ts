import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromePath, openPage, type Page } from './chrome';

/**
 * The home page's filters (#58, #336, #333): the filter bar (status and tag as chips, "Order by") at every width.
 * It once folded into a funnel menu on a phone; that was the older filters, gone now. In a browser, since it is all
 * media queries; `npm run test:workers` points `WORKERS_URL` at a build.
 */
const base = process.env.WORKERS_URL;

const FUNNEL = `document.querySelector('[title="Filters and search syntax"]')`;
const BAR = `document.querySelector('[role="group"][aria-label="Filter and order the markets"]')?.parentElement`;
const shown = (selector: string) =>
  `(() => { const el = ${selector}; return !!el && getComputedStyle(el).display !== 'none'; })()`;

describe.skipIf(!base || !chromePath)('the home page’s filters', () => {
  let page: Page;
  const width = async (w: number) => {
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: w,
      height: 900,
      deviceScaleFactor: 1,
      mobile: w < 720,
    });
    await page.evaluate('new Promise((r) => requestAnimationFrame(() => r(1)))');
  };
  beforeAll(async () => {
    page = await openPage(`${base}/markets?status=resolved`);
  }, 30_000);
  afterAll(async () => page?.close());

  for (const w of [390, 1000]) {
    it(`I333: at ${w} px the filter bar is there, with the order and the search syntax, and no funnel`, async () => {
      await width(w);
      expect(await page.evaluate(shown(BAR))).toBe(true);
      expect(await page.evaluate(shown(FUNNEL))).toBe(false);
      expect(await page.evaluate(shown(`document.querySelector('nav[aria-label="Tags"]')`))).toBe(false);
      expect(await page.evaluate(shown(`document.querySelector('[aria-label="Search syntax"]')`))).toBe(true);
      expect(await page.evaluate<string>(`${BAR}.innerText`)).toMatch(/Order by/);
      // A status other than the default is a chip.
      expect(await page.evaluate<string>(`${BAR}.innerText`)).toMatch(/resolved/i);
      expect(await page.evaluate<number>('document.documentElement.scrollWidth')).toBeLessThanOrEqual(w);
    });
  }
});
