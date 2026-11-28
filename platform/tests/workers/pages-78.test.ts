import { afterEach, describe, expect, it } from 'vitest';
import { chromePath, openPage, type Page } from './chrome';

/**
 * #78's page edits in a browser, against the seeded database: the dashboard's onboarding block, the Open-market
 * page, the Submit page, the settings and the verifier page.
 */
const base = process.env.WORKERS_URL;

/** Hydrated: React has attached its handlers to the element `selector` names. */
const hydrated = (selector: string) =>
  `Object.keys(document.querySelector(${JSON.stringify(selector)}) ?? {}).some((k) => k.startsWith('__reactProps'))`;

async function load(page: Page, path: string, ready: string, width = 1280) {
  await page.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false });
  await page.send('Page.navigate', { url: `${base}${path}` });
  for (let i = 0; i < 100; i++) {
    const ok = await page.evaluate<boolean>(`document.readyState === 'complete' && !!(${ready})`).catch(() => false);
    if (ok) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`${path} did not get ready`);
}

describe.skipIf(!base || !chromePath)('#78’s pages', () => {
  let page: Page | undefined;
  afterEach(async () => {
    await page?.close();
    page = undefined;
  });

  it('I78: the dashboard’s onboarding block folds away, and stays folded after a reload', async () => {
    page = await openPage('about:blank');
    const block = '#how-it-works';
    const open = `document.querySelector('${block}').open`;
    await load(page, '/', hydrated(block));
    expect(await page.evaluate(open)).toBe(true);
    await page.evaluate(`document.querySelector('${block} > summary').click()`);
    await new Promise((r) => setTimeout(r, 200));
    expect(await page.evaluate(open)).toBe(false);

    await load(page, '/', hydrated(block));
    expect(await page.evaluate(open)).toBe(false);
    await page.evaluate(`document.querySelector('${block} > summary').click()`);
    await new Promise((r) => setTimeout(r, 200));

    await load(page, '/', hydrated(block));
    expect(await page.evaluate(open)).toBe(true);
  });
});
