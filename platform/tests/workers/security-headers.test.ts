import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromePath, openPage, type Page } from './chrome';

/**
 * Issue #40, against the Workers build, not `next dev` (whose server never runs
 * `src/worker.ts`). Run `npm run test:workers`, which builds, starts
 * `vite preview` and points `WORKERS_URL` at it.
 */
const base = process.env.WORKERS_URL;

describe.skipIf(!base)('security headers on the Workers build', () => {
  it('I40: every page sends the policy with a fresh nonce, and the other headers', async () => {
    const nonces = new Set<string>();
    for (const path of ['/', '/about', '/sign-in', '/does-not-exist', '/api/v1/version']) {
      const res = await fetch(`${base}${path}`);
      const csp = res.headers.get('content-security-policy') ?? '';
      expect(csp, path).toMatch(/script-src 'self' 'nonce-[A-Za-z0-9+/=]+'/);
      expect(csp, path).toContain("frame-ancestors 'none'");
      expect(res.headers.get('x-content-type-options'), path).toBe('nosniff');
      expect(res.headers.get('referrer-policy'), path).toBe('strict-origin-when-cross-origin');
      expect(res.headers.get('strict-transport-security'), path).toContain('max-age=');
      expect(res.headers.get('x-frame-options'), path).toBe('DENY');
      const nonce = /'nonce-([^']+)'/.exec(csp)![1];
      nonces.add(nonce);
      if ((res.headers.get('content-type') ?? '').startsWith('text/html')) {
        const html = await res.text();
        // Every script the page itself sends carries this response's nonce.
        const scripts = html.match(/<script\b[^>]*>/g) ?? [];
        expect(scripts.length, path).toBeGreaterThan(0);
        for (const tag of scripts) expect(tag, path).toContain(`nonce="${nonce}"`);
      }
    }
    expect(nonces.size).toBe(5);
  });

  it('I40: a client can’t choose the nonce', async () => {
    const res = await fetch(`${base}/`, { headers: { 'content-security-policy': "script-src 'nonce-chosen'" } });
    expect(res.headers.get('content-security-policy')).not.toContain('chosen');
    expect(await res.text()).not.toContain('nonce="chosen"');
  });

  it('I40: /docs keeps its own policy, and loads Scalar with an integrity hash', async () => {
    const res = await fetch(`${base}/docs`);
    expect(res.headers.get('content-security-policy')).toContain('https://cdn.jsdelivr.net');
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(await res.text()).toMatch(/<script src="https:\/\/cdn\.jsdelivr\.net\/[^"]+" integrity="sha384-/);
  });

  describe.skipIf(!chromePath)('in a browser', () => {
    let page: Page;
    beforeAll(async () => {
      page = await openPage(`${base}/about`);
    }, 30_000);
    afterAll(async () => page?.close());

    it('I40: the page’s own scripts run, and an inline script without the nonce doesn’t', async () => {
      // The page's own scripts ran: nothing was refused while it loaded, and React hydrated it.
      expect(page.messages.filter((m) => /Content Security Policy/i.test(m))).toEqual([]);
      const nonce = await page.evaluate<string>("document.querySelector('script[nonce]').nonce");
      expect(nonce).toBeTruthy();

      const ran = await page.evaluate<{ without: boolean; withNonce: boolean }>(`(async () => {
        window.__without = false; window.__withNonce = false;
        const bad = document.createElement('script');
        bad.textContent = 'window.__without = true';
        document.body.appendChild(bad);
        const good = document.createElement('script');
        good.nonce = ${JSON.stringify(nonce)};
        good.textContent = 'window.__withNonce = true';
        document.body.appendChild(good);
        await new Promise((r) => setTimeout(r, 200));
        return { without: window.__without, withNonce: window.__withNonce };
      })()`);
      expect(ran).toEqual({ without: false, withNonce: true });
      expect(page.messages.some((m) => /Content Security Policy/i.test(m))).toBe(true);
    });

    it('I40: no other site may frame a page', async () => {
      const framed = await page.evaluate<string>(`(async () => {
        const frame = document.createElement('iframe');
        frame.src = location.origin + '/about';
        document.body.appendChild(frame);
        await new Promise((r) => setTimeout(r, 1500));
        try { return frame.contentDocument?.body?.innerText?.length ? 'loaded' : 'blocked'; } catch { return 'blocked'; }
      })()`);
      expect(framed).toBe('blocked');
    });
  });
});
