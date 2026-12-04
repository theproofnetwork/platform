import { afterAll, describe, expect, it } from 'vitest';
import { chromePath, openPage, type Page } from './chrome';

/**
 * Issue #333: no page scrolls sideways on a phone. Every main page is opened at 375 px (and at 360, the small end of
 * Android) in a mobile browser, signed out and signed in, and its width must not be more than the screen's: a table
 * or a note wider than a phone belongs in a `ScrollArea`, not in the page. Against the seeded database
 * (`scripts/seed.ts`).
 *
 * Run by `npm run test:workers` (which builds and serves the Workers build), or against any running server:
 * `WORKERS_URL=http://localhost:3000 npx vitest run tests/workers/phone-width.test.ts`. A page that scrolls sideways
 * fails with the elements that made it wider.
 */
const base = process.env.WORKERS_URL;
const local = !!base && ['localhost', '127.0.0.1'].includes(new URL(base).hostname);
const WIDTHS = [375, 360] as const;

/** Pages anyone sees; `{problem}` and `{institution}` are filled in from the seeded data. */
const OPEN_PAGES = [
  '/',
  '/problems/{problem}',
  '/ranking',
  '/institutions',
  '/institutions/{institution}',
  '/institutions/compare',
  '/stats',
  '/create',
  '/sign-in',
  '/sign-up',
  '/about',
  '/submit',
  '/u/dev',
  '/verifiers/lean',
  '/markets',
];
/** Pages that need an account; the seed's `dev@proofexchange.test`. */
const SIGNED_IN_PAGES = ['/', '/portfolio', '/account', '/problems/{problem}', '/create', '/u/dev'];

async function seeded(): Promise<{ problem: number; institution: string }> {
  const list = await (await fetch(`${base}/api/v1/markets?grouped=true&limit=1`)).json();
  // The seed's first institution (`SEED_INSTITUTIONS` in scripts/seed.ts).
  return { problem: list.items[0].problem.number, institution: 'Example University' };
}

/** What makes the page wider than `width`, as short lines: hiding each element that reaches past it, one at a time. */
const WIDENERS = (width: number) => `(() => {
  const root = document.documentElement;
  const before = root.scrollWidth;
  const found = [];
  for (const el of document.querySelectorAll('body *')) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.right <= ${width} + 0.5) continue;
    const shown = el.style.display;
    el.style.display = 'none';
    if (root.scrollWidth < before) found.push(el.tagName.toLowerCase() + '.' + String(el.className).slice(0, 60) + ' ' + (el.textContent || '').trim().slice(0, 40));
    el.style.display = shown;
  }
  return found.slice(0, 5);
})()`;

async function signIn(page: Page): Promise<void> {
  const res = await fetch(`${base}/api/auth/sign-in/email`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: new URL(base!).origin },
    body: JSON.stringify({ email: 'dev@proofexchange.test', password: process.env.SEED_DEV_PASSWORD ?? '1234' }),
  });
  expect(res.status).toBe(200);
  for (const cookie of res.headers.getSetCookie()) {
    const [pair] = cookie.split(';');
    const at = pair.indexOf('=');
    await page.send('Network.setCookie', { url: base, name: pair.slice(0, at), value: pair.slice(at + 1) });
  }
}

/** The pages in `paths` at `width`, the ones that are too wide with what widens them. */
async function tooWide(page: Page, paths: string[], width: number): Promise<string[]> {
  await page.send('Emulation.setDeviceMetricsOverride', { width, height: 800, deviceScaleFactor: 1, mobile: true });
  const failures: string[] = [];
  for (const path of paths) {
    await page.send('Page.navigate', { url: `${base}${path}` });
    // The frame is in, and so is what streams in behind it (`main` is there once the page has rendered).
    for (let i = 0; i < 300; i++) {
      const ready = await page
        .evaluate<boolean>(`document.readyState === 'complete' && !!document.querySelector('main')`)
        .catch(() => false);
      if (ready) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    await new Promise((r) => setTimeout(r, 1200));
    const scrollWidth = await page.evaluate<number>('document.documentElement.scrollWidth');
    if (scrollWidth > width) {
      const widening = await page.evaluate<string[]>(WIDENERS(width));
      failures.push(`${path} at ${width}px is ${scrollWidth}px wide: ${widening.join('; ') || '(unknown)'}`);
    }
  }
  return failures;
}

describe.skipIf(!local || !chromePath)('phones (#333)', () => {
  const pages: Page[] = [];
  afterAll(async () => {
    for (const p of pages) await p.close();
  });
  const fill = (paths: string[], s: { problem: number; institution: string }) =>
    paths.map((p) =>
      p.replace('{problem}', String(s.problem)).replace('{institution}', encodeURIComponent(s.institution)),
    );

  for (const width of WIDTHS) {
    it(`I333: no page scrolls sideways at ${width} px, signed out`, { timeout: 300_000 }, async () => {
      const page = await openPage('about:blank');
      pages.push(page);
      expect(await tooWide(page, fill(OPEN_PAGES, await seeded()), width)).toEqual([]);
    });

    it(`I333: no page scrolls sideways at ${width} px, signed in`, { timeout: 300_000 }, async () => {
      const page = await openPage('about:blank');
      pages.push(page);
      await signIn(page);
      expect(await tooWide(page, fill(SIGNED_IN_PAGES, await seeded()), width)).toEqual([]);
    });
  }
});
