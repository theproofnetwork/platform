import { afterEach, describe, expect, it } from 'vitest';
import { SHOW_VERIFIER } from '@/components/cards/Cards';
import { chromePath, openPage, type Page } from './chrome';

/**
 * Issue #77 in a browser, against the seeded database: what scrolls shows a
 * shade where more lies, and the market picked is shaded in Activity.
 */
const base = process.env.WORKERS_URL;

async function load(page: Page, path: string, width: number, ready: string) {
  await page.send('Emulation.setDeviceMetricsOverride', {
    width,
    height: 900,
    deviceScaleFactor: 1,
    mobile: width < 720,
  });
  await page.send('Page.navigate', { url: `${base}${path}` });
  for (let i = 0; i < 100; i++) {
    const ok = await page.evaluate<boolean>(`document.readyState === 'complete' && !!(${ready})`).catch(() => false);
    if (ok) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`${path} did not get ready`);
}

const shades = `(() => {
  const area = document.querySelector('main table')?.closest('div.relative');
  const op = (e) => (area?.querySelector('[data-scroll-shade="' + e + '"]') ? getComputedStyle(area.querySelector('[data-scroll-shade="' + e + '"]')).opacity : null);
  return { start: op('start'), end: op('end') };
})()`;

describe.skipIf(!base || !chromePath)('issue #77', () => {
  let page: Page | undefined;
  afterEach(async () => {
    await page?.close();
    page = undefined;
  });

  it('I77-AC11: a table wider than a phone shades the edge it scrolls on, and the other once scrolled', async () => {
    page = await openPage('about:blank');
    await load(page, '/ranking', 390, `document.querySelector('main table')`);
    await new Promise((r) => setTimeout(r, 400));
    expect(await page.evaluate(shades)).toEqual({ start: '0', end: '1' });
    await page.evaluate(`document.querySelector('main table').parentElement.scrollLeft = 99999`);
    await new Promise((r) => setTimeout(r, 400));
    expect(await page.evaluate(shades)).toEqual({ start: '1', end: '0' });
  });

  it('I77-AC12: the market picked in Solved by …? is shaded in Activity', async () => {
    // A seeded problem with several traded markets.
    const list = await (await fetch(`${base}/api/v1/markets?grouped=true&limit=50`)).json();
    let number: number | null = null;
    for (const item of list.items as { problem: { number: number } }[]) {
      const p = await (await fetch(`${base}/api/v1/problems/${item.problem.number}`)).json();
      if ((p.markets as { orderCount: number }[]).filter((m) => m.orderCount > 0).length > 1) {
        number = p.number;
        break;
      }
    }
    expect(number).not.toBeNull();
    page = await openPage('about:blank');
    // Hydrated: a click on server-rendered markup before then does nothing.
    await load(
      page,
      `/problems/${number}`,
      1280,
      `Object.keys(document.querySelector('[aria-pressed]') ?? {}).some((k) => k.startsWith('__reactProps'))`,
    );
    const picked = await page.evaluate<string>(`(() => {
      const b = [...document.querySelectorAll('button[aria-pressed]')].find((x) => /\\d\\d\\.\\d\\d\\.\\d\\d/.test(x.textContent));
      b.click();
      return b.querySelector('span.text-ink').textContent;
    })()`);
    await page.evaluate(
      `[...document.querySelectorAll('[role=tab]')].find((t) => t.textContent === 'Activity').dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))`,
    );
    await new Promise((r) => setTimeout(r, 400));
    const rows = await page.evaluate<{ shaded: boolean; text: string }[]>(
      `[...document.querySelectorAll('[role=tabpanel] tbody tr')].map((tr) => ({ shaded: tr.hasAttribute('data-highlighted'), text: tr.innerText }))`,
    );
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.some((r) => r.shaded)).toBe(true);
    // Shaded rows are the picked market's; its date in the table reads "by 5 Dec 2026", in the list "05.12.26".
    const [dd, mm] = picked.split('.');
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const label = `by ${Number(dd)} ${months[Number(mm) - 1]}`;
    for (const r of rows) expect(r.shaded).toBe(r.text.includes(label));
  });

  // A card's verifier mark on the home page: a hover card with a link to the verifier's page.
  const mark = `[...document.querySelectorAll('main article button')].find((b) => b.offsetParent && /Lean/.test(b.textContent))`;
  const inCard = `!!document.activeElement?.closest('[data-radix-popper-content-wrapper]')`;
  const cardOpen = `!!document.querySelector('[data-radix-popper-content-wrapper]')`;
  // The mark once React has hydrated it: before then it is inert markup.
  const hydrated = `(() => { const b = ${mark}; return !!b && Object.keys(b).some((k) => k.startsWith('__reactProps')); })()`;
  const press = async (p: Page, key: string, code: string, keyCode: number, text: string) => {
    await p.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode: keyCode, text });
    await p.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: keyCode });
    await new Promise((r) => setTimeout(r, 300));
  };

  // Cards show no verifier mark since #171 (`SHOW_VERIFIER`): these run again once it is back.
  it.skipIf(!SHOW_VERIFIER)(
    'I78: a hover card opened from the keyboard takes the focus, so Tab reaches its links',
    async () => {
      page = await openPage('about:blank');
      await load(page, '/', 1280, hydrated);
      await page.evaluate(`${mark}.focus()`);
      await press(page, 'Enter', 'Enter', 13, '\r');
      expect(await page.evaluate<boolean>(cardOpen)).toBe(true);
      // Radix focuses the card itself (it skips links on opening); Tab goes on to the card's link.
      expect(await page.evaluate<boolean>(inCard)).toBe(true);
      await press(page, 'Tab', 'Tab', 9, '\t');
      expect(await page.evaluate<boolean>(inCard)).toBe(true);
      expect(await page.evaluate<string>(`document.activeElement.getAttribute('href')`)).toMatch(/^\/verifiers\//);
    },
  );

  // Cards show no verifier mark since #171 (`SHOW_VERIFIER`): these run again once it is back.
  it.skipIf(!SHOW_VERIFIER)(
    'I78: a hover card opened by the mouse leaves the focus, and a click keeps it open',
    async () => {
      page = await openPage('about:blank');
      await load(page, '/', 1280, hydrated);
      const [x, y] = await page.evaluate<[number, number]>(
        `(() => { const r = ${mark}.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`,
      );
      await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x - 30, y: y - 30 });
      await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await new Promise((r) => setTimeout(r, 300));
      expect(await page.evaluate<boolean>(cardOpen)).toBe(true);
      expect(await page.evaluate<boolean>(inCard)).toBe(false);
      await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
      await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
      await new Promise((r) => setTimeout(r, 300));
      expect(await page.evaluate<boolean>(cardOpen)).toBe(true);
    },
  );

  it('I78: a ranking address with a sort the page lacks goes to the order shown', async () => {
    page = await openPage('about:blank');
    await load(page, '/ranking?sort=trades&order=asc', 1280, `document.querySelector('main table')`);
    expect(await page.evaluate<string>(`location.pathname + location.search`)).toBe('/ranking?order=asc');
    expect(await page.evaluate<string>(`document.querySelector('th[aria-sort]')?.textContent ?? ''`)).toContain(
      'Profit',
    );
  });
});
