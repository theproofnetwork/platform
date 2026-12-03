import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromePath, openPage, type Page } from './chrome';

/**
 * Issue #58: on a narrow screen the home page's sort, status filter and search
 * syntax fold into one funnel menu beside Search. In a browser, since it is all
 * media queries; `npm run test:workers` points `WORKERS_URL` at a build.
 */
const base = process.env.WORKERS_URL;

const FUNNEL = `document.querySelector('[title="Filters and search syntax"]')`;
/** The filter bar (#336): wide screens only, the funnel has the same choices on a phone. */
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

  it('I58: on a phone, sort and status are in a funnel menu instead of the row', async () => {
    await width(390);
    expect(await page.evaluate(shown(FUNNEL))).toBe(true);
    expect(await page.evaluate(shown(`document.querySelector('nav[aria-label="Status"]')`))).toBe(false);
    expect(await page.evaluate(shown(BAR))).toBe(false);
    expect(await page.evaluate(shown(`document.querySelector('[aria-label="Search syntax"]')`))).toBe(false);
    // A status other than the default: the funnel says so.
    expect(await page.evaluate<string>(`${FUNNEL}.getAttribute('aria-label')`)).toContain('filtered');
    expect(await page.evaluate<number>('document.documentElement.scrollWidth')).toBeLessThanOrEqual(390);

    const menu = await page.evaluate<{ text: string; current: string[]; links: string[] }>(`(async () => {
      ${FUNNEL}.click();
      await new Promise((r) => setTimeout(r, 300));
      const dialog = document.querySelector('[role="dialog"]');
      return {
        text: dialog?.innerText ?? '',
        current: [...dialog.querySelectorAll('a[aria-current]')].map((a) => a.textContent),
        links: [...dialog.querySelectorAll('a')].map((a) => a.getAttribute('href')),
      };
    })()`);
    expect(menu.text).toMatch(/Sort[\s\S]*Newest[\s\S]*Status[\s\S]*open[\s\S]*Search syntax/i);
    expect(menu.current).toEqual(['Newest', 'resolved']);
    // Plain links that keep the other choice: no JavaScript needed to follow them.
    expect(menu.links).toContain('/markets');
    expect(menu.links).toContain('/markets?status=resolved&sort=ending');
  });

  it('I58: on a wide screen the row stays, and there is no funnel', async () => {
    await page.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await width(1000);
    expect(await page.evaluate(shown(FUNNEL))).toBe(false);
    expect(await page.evaluate(shown(`document.querySelector('nav[aria-label="Status"]')`))).toBe(true);
    expect(await page.evaluate(shown(BAR))).toBe(true);
    expect(await page.evaluate(shown(`document.querySelector('[aria-label="Search syntax"]')`))).toBe(true);
  });
});
