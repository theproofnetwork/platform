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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Opens `path` in the phone-sized page: the frame is in, and so is what streams in behind it (`main` is there). */
async function open(page: Page, path: string, width: number): Promise<void> {
  await page.send('Emulation.setDeviceMetricsOverride', { width, height: 800, deviceScaleFactor: 1, mobile: true });
  await page.send('Page.navigate', { url: `${base}${path}` });
  for (let i = 0; i < 300; i++) {
    const ready = await page
      .evaluate<boolean>(`document.readyState === 'complete' && !!document.querySelector('main')`)
      .catch(() => false);
    if (ready) break;
    await sleep(100);
  }
  await sleep(1200);
}

/** The pages in `paths` at `width`, the ones that are too wide with what widens them. */
async function tooWide(page: Page, paths: string[], width: number): Promise<string[]> {
  const failures: string[] = [];
  for (const path of paths) {
    await open(page, path, width);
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

  it(
    'I333: the ranking, the institutions and the site numbers are stacked rows: no figure is off screen',
    { timeout: 300_000 },
    async () => {
      const page = await openPage('about:blank');
      pages.push(page);
      const off: string[] = [];
      for (const path of ['/ranking', '/institutions', '/stats']) {
        await open(page, path, 375);
        // A table scrolls inside its box, so a figure past the edge would not widen the page: every cell is looked at.
        const cells = await page.evaluate<{ count: number; off: string[] }>(`(() => {
        const all = [...document.querySelectorAll('main td')].filter((td) => td.getBoundingClientRect().width > 0);
        const past = all.filter((td) => { const r = td.getBoundingClientRect(); return r.right > 375.5 || r.left < -0.5; });
        return { count: all.length, off: past.slice(0, 5).map((td) => (td.textContent || '').trim().slice(0, 30)) };
      })()`);
        expect(cells.count, `${path} has rows to look at`).toBeGreaterThan(5);
        if (cells.off.length) off.push(`${path}: ${cells.off.join('; ')}`);
      }
      expect(off).toEqual([]);
    },
  );

  it(
    'I333: the trade box is a sheet that a bar at the bottom opens on a phone, and in the page elsewhere',
    { timeout: 120_000 },
    async () => {
      const page = await openPage('about:blank');
      pages.push(page);
      const { problem } = await seeded();
      const box = `(() => {
      const section = document.querySelector('section[aria-label="Trade"]');
      const opener = [...document.querySelectorAll('button')].find((b) => b.getAttribute('aria-controls') === section.parentElement.id);
      const s = section.getBoundingClientRect();
      const o = opener.getBoundingClientRect();
      return { shown: s.height > 0, bottom: s.bottom, bar: o.height > 0, expanded: opener.getAttribute('aria-expanded') };
    })()`;
      await open(page, `/problems/${problem}`, 375);
      expect(await page.evaluate(box)).toMatchObject({ shown: false, bar: true, expanded: 'false' });
      await page.evaluate(
        `[...document.querySelectorAll('button')].find((b) => b.getAttribute('aria-controls') === document.querySelector('section[aria-label="Trade"]').parentElement.id).click()`,
      );
      await sleep(300);
      const opened = await page.evaluate<{ shown: boolean; bottom: number }>(box);
      expect(opened.shown).toBe(true);
      // On the screen, not under its foot.
      expect(opened.bottom).toBeLessThanOrEqual(800.5);
      await page.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`);
      await sleep(300);
      expect(await page.evaluate(box)).toMatchObject({ shown: false, bar: true, expanded: 'false' });
      // A wider screen has the box in the page and no bar.
      await open(page, `/problems/${problem}`, 1100);
      expect(await page.evaluate(box)).toMatchObject({ shown: true, bar: false });
    },
  );

  it(
    'I333: a book market on a phone: the sheet bar has the Yes/No price, the ticket and the book are 44 px targets, no sideways scroll',
    { timeout: 120_000 },
    async () => {
      const page = await openPage('about:blank');
      pages.push(page);
      await signIn(page);
      // The seed's book market (#219): twin-primes-2027-09-30 of problem 101.
      await open(page, '/problems/101?market=twin-primes-2027-09-30', 360);
      // The page hydrates as the server drew it: a mismatch is the dev server's error dialog, which covers the page.
      expect(page.messages.filter((m) => /hydrat/i.test(m))).toEqual([]);
      expect(await page.evaluate<number>('document.documentElement.scrollWidth')).toBeLessThanOrEqual(360);
      // The order on a phone: who solved it above the book.
      const tops = await page.evaluate<{ solved: number; book: number }>(`(() => {
        const shown = (e) => e.getBoundingClientRect().width > 0;
        const solved = [...document.querySelectorAll('h2')].filter(shown).find((h) => /Solved by/.test(h.textContent));
        const book = document.querySelector('section[aria-label="The book"]');
        return { solved: solved.getBoundingClientRect().top, book: book.getBoundingClientRect().top };
      })()`);
      expect(tops.solved).toBeLessThan(tops.book);
      const opener = `[...document.querySelectorAll('button[aria-expanded][aria-controls]')].pop()`;
      // A book market shows its reference price, Yes and No, in the bar.
      expect(await page.evaluate<string>(`${opener}.parentElement.textContent`)).toMatch(
        /Yes \d+(\.\d+)?% · No \d+(\.\d+)?%/,
      );
      await page.evaluate(`${opener}.click()`);
      await sleep(400);
      // Every control of the ticket and of the book is 44 px tall (a text link may be narrower, not shorter).
      const small = await page.evaluate<string[]>(`(() => {
        const roots = [document.querySelector('section[aria-label="Trade"]'), document.querySelector('section[aria-label="The book"]')];
        const out = [];
        for (const root of roots.filter(Boolean)) {
          for (const el of root.querySelectorAll('button, [role=tab], select, input:not([type=hidden])')) {
            const r = el.getBoundingClientRect();
            if (r.width > 0 && r.height < 43.5) out.push(el.tagName.toLowerCase() + ' ' + (el.textContent || el.getAttribute('aria-label') || '').trim().slice(0, 30) + ' ' + Math.round(r.height));
          }
        }
        return out;
      })()`);
      expect(small).toEqual([]);
      expect(page.messages.filter((m) => /hydrat/i.test(m))).toEqual([]);
      expect(await page.evaluate<number>('document.documentElement.scrollWidth')).toBeLessThanOrEqual(360);
    },
  );

  it('I333: a tap opens a tooltip on a phone', { timeout: 120_000 }, async () => {
    const page = await openPage('about:blank');
    pages.push(page);
    // Before the page is opened: a page opened without touch ignores a touch sent to it.
    await page.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    await open(page, '/ranking', 375);
    // The net worth of the first row says what it earned, on hover or focus, and now on a tap.
    const at = await page.evaluate<{ x: number; y: number }>(`(() => {
      const r = document.querySelector('[data-earned]').getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    await page.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [at] });
    await page.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await sleep(500);
    const tips = `[...document.querySelectorAll('[role=tooltip]')].map((e) => e.textContent).join('|')`;
    expect(await page.evaluate<string>(tips)).toContain('Earned');
    // A tap anywhere else closes it.
    await page.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 5, y: 5 }] });
    await page.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await sleep(500);
    expect(await page.evaluate<string>(tips)).toBe('');
  });
});
