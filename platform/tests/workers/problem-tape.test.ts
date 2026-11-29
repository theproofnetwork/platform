import { afterEach, describe, expect, it } from 'vitest';
import { chromePath, openPage, type Page } from './chrome';

/**
 * A problem's trades with no market picked (since #77, Activity, beside the discussion since #171) (asked for in the review
 * of #37/#38/#47): every market's fills, newest first, each naming its market,
 * instead of no tape at all. Against the seeded database (`scripts/seed.ts`).
 */
const base = process.env.WORKERS_URL;

/** A seeded problem with more than one market that has traded. */
async function severalMarkets(): Promise<{ number: number; labels: string[] }> {
  const list = await (await fetch(`${base}/api/v1/markets?grouped=true&limit=50`)).json();
  for (const item of list.items as { problem: { number: number } }[]) {
    const p = await (await fetch(`${base}/api/v1/problems/${item.problem.number}`)).json();
    const traded = (p.markets as { label: string; orderCount: number }[]).filter((m) => m.orderCount > 0);
    if (p.markets.length > 1 && traded.length > 0) {
      return { number: p.number, labels: p.markets.map((m: { label: string }) => m.label) };
    }
  }
  throw new Error('the seed has no problem with several traded markets');
}

describe.skipIf(!base || !chromePath)('a problem’s tape', () => {
  let page: Page | undefined;
  afterEach(async () => {
    await page?.close();
    page = undefined;
  });

  for (const width of [390, 1280]) {
    it(`shows every market's trades, each with its market, when none is picked (${width}px)`, async () => {
      const p = await severalMarkets();
      page = await openPage('about:blank');
      await page.send('Emulation.setDeviceMetricsOverride', {
        width,
        height: 900,
        deviceScaleFactor: 1,
        mobile: width < 720,
      });
      await page.send('Page.navigate', { url: `${base}/problems/${p.number}` });
      for (let i = 0; i < 100; i++) {
        const ready = await page
          .evaluate<boolean>(
            `document.readyState === 'complete' && !!document.querySelector('[role=tab]') && ([...document.querySelectorAll('[role=tab]')].find((t) => t.textContent === 'Activity')?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 })), !!document.querySelector('[role=tabpanel] table'))`,
          )
          .catch(() => false);
        if (ready) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      const s = await page.evaluate<{ heading: string; rows: string[]; fits: boolean; width: number }>(`(() => {
        const table = document.querySelector('[role=tabpanel] table');
        return {
          heading: table?.getAttribute('aria-label') ?? '',
          rows: [...(table?.querySelectorAll('tbody tr') ?? [])].map((tr) => tr.innerText),
          fits: !!table && table.scrollWidth <= table.parentElement.clientWidth,
          width: document.documentElement.scrollWidth,
        };
      })()`);
      expect(s.heading).toBe('Trades, newest first');
      expect(s.rows.length).toBeGreaterThan(0);
      for (const row of s.rows) expect(p.labels.some((l) => row.includes(l))).toBe(true);
      expect(s.fits).toBe(true);
      expect(s.width).toBeLessThanOrEqual(width);
    });
  }
});
