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
    // Folded by the "Hide distractions" button below it (the heading is hidden while open); the fold slides for 250ms.
    expect(await page.evaluate(`document.querySelector('${block} [data-dismiss]').textContent`)).toBe(
      'Hide distractions',
    );
    await page.evaluate(`document.querySelector('${block} [data-dismiss]').click()`);
    await new Promise((r) => setTimeout(r, 400));
    expect(await page.evaluate(open)).toBe(false);

    await load(page, '/', hydrated(block));
    expect(await page.evaluate(open)).toBe(false);
    await page.evaluate(`document.querySelector('${block} > summary').click()`);
    await new Promise((r) => setTimeout(r, 200));

    await load(page, '/', hydrated(block));
    expect(await page.evaluate(open)).toBe(true);
  });

  it('I78: the verifier page shows when and by whom it was released, its markets, its other versions and a link to its markets', async () => {
    page = await openPage('about:blank');
    await load(page, '/verifiers/lean', `document.querySelector('main h1')`);
    const facts = await page.evaluate<string>(
      `document.querySelector('dl[aria-label="About this verifier"]').innerText`,
    );
    expect(facts).toMatch(/Released/);
    expect(facts).toMatch(/by/);
    expect(facts).toMatch(/Markets\s*\d+/);
    expect(facts).toMatch(/Volume/);
    // The parameters challenges and submissions give, from its manifest.
    const box = await page.evaluate<string>(`document.querySelector('main .border-frame').innerText`);
    expect(box).toContain('A challenge gives');
    expect(box).toContain('A submission gives');
    expect(box).toContain('Lean module name');
    // The seed's earlier version of the Lean verifier, from the same folder.
    const versions = await page.evaluate<string[]>(
      `[...document.querySelectorAll('section[aria-labelledby="versions"] li a')].map((a) => a.getAttribute('href'))`,
    );
    expect(versions).toContain('/verifiers/lean-v4-21');
    const all = await page.evaluate<string>(
      `[...document.querySelectorAll('section[aria-labelledby="markets"] a')].find((a) => a.textContent.startsWith('All its markets')).getAttribute('href')`,
    );
    expect(new URL(all, base).searchParams.get('q')).toMatch(/^verifier:"/);
  });

  it('I78: the Submit page has the problem’s title and its statement box', async () => {
    const list = await (await fetch(`${base}/api/v1/markets?status=open&grouped=true&limit=1`)).json();
    const { number, title } = list.items[0].problem as { number: number; title: string };
    page = await openPage('about:blank');
    await load(page, `/problems/${number}/submit`, `document.querySelector('main h1')`);
    expect(await page.evaluate<string>(`document.querySelector('main h1').textContent`)).toBe(title);
    expect(await page.evaluate<boolean>(`!!document.querySelector('main figure pre code')`)).toBe(true);
  });
});
