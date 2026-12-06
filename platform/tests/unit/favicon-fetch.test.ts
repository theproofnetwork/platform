import { describe, expect, it } from 'vitest';
import { ICON_MAX_BYTES } from '@/lib/favicon';
import { DEFAULT_LOGO_USER_AGENT, LOGO_MAX_REDIRECTS } from '@/lib/institution-logo';
import { discoverIcon, FetchRefused, guardedGet, revalidateIcon, type FetchDeps } from '@/server/favicon-fetch';
import { bitmap, enc, fakeFetch, ico, page, png, redirectTo, SVG_OK, type Route } from '../fixtures/favicon-fixtures';

/** Asking an institution's website for its icon: what is requested, what is refused, what is kept. A fake site, no network. */

const DOMAIN = 'example.edu';
const html = (head: string): Route => ({ type: 'text/html; charset=utf-8', body: page(head) });
const image = (bytes: Uint8Array, type = 'image/png', headers: Record<string, string> = {}): Route => ({
  type,
  body: bytes,
  headers,
});
const depsFor = (impl: typeof fetch, over: Partial<FetchDeps> = {}): FetchDeps => ({
  fetch: impl,
  userAgent: DEFAULT_LOGO_USER_AGENT,
  ...over,
});

describe('finding the icon of a site', () => {
  it('I-icon-43: the home page is read, the best declared icon is fetched, and the request says who asks', async () => {
    const site = fakeFetch({
      'https://example.edu/': html(
        '<link rel="icon" href="/img/icon-32.png" sizes="32x32"><link rel="apple-touch-icon" href="/touch.png">',
      ),
      'https://example.edu/touch.png': image(png(200), 'image/png', {
        ETag: '"v1"',
        'Last-Modified': 'Wed, 01 Jan 2025 00:00:00 GMT',
      }),
    });
    const result = await discoverIcon(DOMAIN, depsFor(site.fetch));
    expect(result.ok && result.icon).toMatchObject({
      mime: 'image/png',
      sourceUrl: 'https://example.edu/touch.png',
      etag: '"v1"',
      lastModified: 'Wed, 01 Jan 2025 00:00:00 GMT',
    });
    expect(site.asked.map((a) => a.url)).toEqual(['https://example.edu/', 'https://example.edu/touch.png']);
    for (const a of site.asked) {
      expect(a.headers.get('user-agent')).toBe(DEFAULT_LOGO_USER_AGENT);
      expect(a.redirect).toBe('manual');
      expect([...a.headers.keys()].sort()).toEqual(['accept', 'user-agent']);
    }
    expect(site.asked[0].headers.get('accept')).toContain('text/html');
    expect(site.asked[1].headers.get('accept')).toBe('image/*');
  });

  it('I-icon-44: a home page that moves to www and has an SVG: relative links are read against where the page ended', async () => {
    const site = fakeFetch({
      'https://example.edu/': redirectTo('https://www.example.edu/en/'),
      'https://www.example.edu/en/': html(
        '<link rel="icon" href="../static/mark.svg" type="image/svg+xml"><link rel="icon" href="/f.png" sizes="64x64">',
      ),
      'https://www.example.edu/static/mark.svg': image(enc(SVG_OK), 'image/svg+xml'),
    });
    const result = await discoverIcon(DOMAIN, depsFor(site.fetch));
    expect(result.ok && result.icon).toMatchObject({
      mime: 'image/svg+xml',
      sourceUrl: 'https://www.example.edu/static/mark.svg',
    });
  });

  it('I-icon-45: no home page at all: /favicon.ico is tried, and an ICO becomes its PNG', async () => {
    const inside = png(300, 9);
    const site = fakeFetch({
      'https://example.edu/favicon.ico': image(
        ico([
          { size: 16, data: png(100) },
          { size: 32, data: inside },
        ]),
        'image/x-icon',
      ),
    });
    const result = await discoverIcon(DOMAIN, depsFor(site.fetch));
    expect(result.ok && result.icon.mime).toBe('image/png');
    expect(result.ok && Array.from(result.icon.bytes)).toEqual(Array.from(inside));
    expect(site.asked.map((a) => a.url)).toEqual([
      'https://example.edu/',
      'https://www.example.edu/',
      'https://example.edu/favicon.ico',
    ]);
  });

  it('I-icon-46: nothing that passes: the reason is given and no more than four icons are asked for', async () => {
    const links = Array.from(
      { length: 6 },
      (_, i) => `<link rel="icon" href="/i${i}.png" sizes="${64 + i}x${64 + i}">`,
    ).join('');
    const site = fakeFetch({
      'https://example.edu/': html(links),
      ...Object.fromEntries(
        Array.from({ length: 6 }, (_, i) => [`https://example.edu/i${i}.png`, { status: 404 } as Route]),
      ),
    });
    const result = await discoverIcon(DOMAIN, depsFor(site.fetch));
    expect(result).toEqual({ ok: false, reason: 'icon answered 404', transient: false });
    expect(site.asked).toHaveLength(1 + 4);
  });

  it('I-icon-47: a page that answers 200 for a missing file (HTML) is skipped for the next icon', async () => {
    const site = fakeFetch({
      'https://example.edu/': html(
        '<link rel="icon" href="/a.svg" type="image/svg+xml"><link rel="apple-touch-icon" href="/touch.png">',
      ),
      'https://example.edu/a.svg': { type: 'text/html', body: '<html>Not found, but 200</html>' },
      'https://example.edu/touch.png': image(png()),
    });
    const result = await discoverIcon(DOMAIN, depsFor(site.fetch));
    expect(result.ok && result.icon.sourceUrl).toBe('https://example.edu/touch.png');
    expect(site.asked.map((a) => a.url)).toEqual([
      'https://example.edu/',
      'https://example.edu/a.svg',
      'https://example.edu/touch.png',
    ]);
  });

  it('I-icon-48: an icon on another site (a CDN) is not requested; the site’s own /favicon.ico is', async () => {
    const site = fakeFetch({
      'https://example.edu/': html('<link rel="icon" href="https://cdn.other.org/i.png" sizes="128x128">'),
      'https://cdn.other.org/i.png': image(png()),
      'https://example.edu/favicon.ico': image(png(), 'image/png'),
    });
    const result = await discoverIcon(DOMAIN, depsFor(site.fetch));
    expect(result.ok && result.icon.sourceUrl).toBe('https://example.edu/favicon.ico');
    expect(site.asked.map((a) => a.url)).not.toContain('https://cdn.other.org/i.png');
  });

  it('I-icon-49: a file that is not what its type says, or is too large, is not kept', async () => {
    const wrongType = fakeFetch({ 'https://example.edu/favicon.ico': image(png(), 'text/html') });
    // No home page here (the fake site is down for it), so that is the first reason given.
    expect(await discoverIcon(DOMAIN, depsFor(wrongType.fetch))).toEqual({
      ok: false,
      reason: 'home page unreachable; content type does not match the file',
      transient: false,
    });

    const tooLarge = fakeFetch({ 'https://example.edu/favicon.ico': image(png(ICON_MAX_BYTES + 1)) });
    expect(await discoverIcon(DOMAIN, depsFor(tooLarge.fetch))).toEqual({
      ok: false,
      reason: 'home page unreachable; icon too large',
      transient: false,
    });

    const bitmapOnly = fakeFetch({
      'https://example.edu/favicon.ico': image(ico([{ size: 16, data: bitmap() }]), 'image/x-icon'),
    });
    expect(await discoverIcon(DOMAIN, depsFor(bitmapOnly.fetch))).toEqual({
      ok: false,
      reason: 'home page unreachable; ICO with no picture we can read',
      transient: false,
    });

    const unsafe = fakeFetch({
      'https://example.edu/favicon.ico': image(
        enc('<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>'),
        'image/svg+xml',
      ),
    });
    expect(await discoverIcon(DOMAIN, depsFor(unsafe.fetch))).toEqual({
      ok: false,
      reason: 'home page unreachable; unsafe SVG',
      transient: false,
    });
  });

  it('I-icon-50: a site that is down gives a reason and no exception', async () => {
    const result = await discoverIcon(DOMAIN, depsFor(fakeFetch({}).fetch));
    expect(result.ok).toBe(false);
    expect(!result.ok && result.reason).toBe('home page unreachable; icon unreachable');
    // Nothing answered: nothing was learned, so the job asks again on its next run.
    expect(!result.ok && result.transient).toBe(true);
  });

  it('I-icon-51: a site that never answers is given up on after the time allowed', async () => {
    const hang = (async (_url: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'TimeoutError')));
      })) as typeof fetch;
    const started = Date.now();
    const result = await discoverIcon(DOMAIN, depsFor(hang, { timeoutMs: 25 }));
    expect(result.ok).toBe(false);
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  it('I-icon-52: a pause is made before every request, redirects included', async () => {
    let paused = 0;
    const site = fakeFetch({
      'https://example.edu/': redirectTo('https://www.example.edu/'),
      'https://www.example.edu/': html('<link rel="icon" href="/i.png" sizes="64x64">'),
      'https://www.example.edu/i.png': image(png()),
    });
    await discoverIcon(DOMAIN, depsFor(site.fetch, { pace: async () => void paused++ }));
    expect(paused).toBe(site.asked.length);
    expect(paused).toBe(3);
  });

  it('I-icon-95: why a site has no icon names the declared icon that was refused, not only the blind /favicon.ico', async () => {
    // A declared ICO of bitmaps (the old format), then a 404 for /favicon.ico: both reasons, in order.
    const old = fakeFetch({
      'https://example.edu/': html('<link rel="icon" href="/theme/favicon.ico" type="image/vnd.microsoft.icon">'),
      'https://example.edu/theme/favicon.ico': image(ico([{ size: 16, data: bitmap() }]), 'image/vnd.microsoft.icon'),
      'https://example.edu/favicon.ico': { status: 404 },
    });
    expect(await discoverIcon(DOMAIN, depsFor(old.fetch))).toEqual({
      ok: false,
      reason: 'ICO with no picture we can read; icon answered 404',
      transient: false,
    });
    // A declared icon on another host (a CDN): refused, and not asked for.
    const cdn = fakeFetch({
      'https://example.edu/': html('<link rel="icon" href="https://cdn.other.org/f.ico">'),
      'https://example.edu/favicon.ico': { status: 404 },
    });
    expect(await discoverIcon(DOMAIN, depsFor(cdn.fetch))).toEqual({
      ok: false,
      reason: 'refused: another site; icon answered 404',
      transient: false,
    });
    expect(cdn.asked.map((a) => a.url)).not.toContain('https://cdn.other.org/f.ico');
    // A site that turns the job away from its home page and its icon: both are said, once each.
    const closed = fakeFetch({
      'https://example.edu/': { status: 403 },
      'https://www.example.edu/': { status: 403 },
      'https://example.edu/favicon.ico': { status: 403 },
    });
    expect(await discoverIcon(DOMAIN, depsFor(closed.fetch))).toEqual({
      ok: false,
      reason: 'home page answered 403; icon answered 403',
      transient: false,
    });
  });

  it('I-icon-110: a home page that redirects to another site is followed, and its icons there are fetched', async () => {
    // uw.edu sends every visitor to www.washington.edu, whose icon is on uw.edu again.
    const site = fakeFetch({
      'https://example.edu/': redirectTo('https://www.example-university.org/'),
      'https://www.example-university.org/': html(
        '<link rel="icon" href="https://static.example-university.org/i.png" sizes="64x64">' +
          '<link rel="apple-touch-icon" href="https://cdn.other.org/t.png">',
      ),
      'https://static.example-university.org/i.png': image(png()),
    });
    const result = await discoverIcon(DOMAIN, depsFor(site.fetch));
    expect(result.ok && result.icon.sourceUrl).toBe('https://static.example-university.org/i.png');
    // A third site is still refused.
    expect(site.asked.map((a) => a.url)).not.toContain('https://cdn.other.org/t.png');
  });

  it('I-icon-111: a home page may not redirect to a private or internal name', async () => {
    const site = fakeFetch({ 'https://example.edu/': redirectTo('https://localhost/') });
    const result = await discoverIcon(DOMAIN, depsFor(site.fetch));
    expect(result.ok).toBe(false);
    expect(site.asked.map((a) => a.url)).not.toContain('https://localhost/');
  });
});

describe('the rules for one request', () => {
  const get = (start: string, deps: FetchDeps, domain = DOMAIN) =>
    guardedGet(start, domain, deps, { accept: 'image/*', max: ICON_MAX_BYTES });

  it('I-icon-53: http, a port, credentials, an IP address, localhost and internal names are refused before any request', async () => {
    const site = fakeFetch({});
    for (const url of [
      'http://example.edu/favicon.ico',
      'https://example.edu:8443/favicon.ico',
      'https://user:pw@example.edu/favicon.ico',
      'https://127.0.0.1/favicon.ico',
      'https://169.254.169.254/latest/meta-data/',
      'https://[::1]/',
      'https://2130706433/',
      'https://localhost/',
      'https://intranet/',
      'https://printer.local/',
    ]) {
      await expect(get(url, depsFor(site.fetch)), url).rejects.toBeInstanceOf(FetchRefused);
    }
    expect(site.asked).toEqual([]);
  });

  it('I-icon-54: another site is refused, also one that only looks like a subdomain', async () => {
    const site = fakeFetch({});
    for (const url of ['https://other.edu/', 'https://notexample.edu/', 'https://example.edu.evil.org/']) {
      await expect(get(url, depsFor(site.fetch)), url).rejects.toThrow('another site');
    }
    expect(site.asked).toEqual([]);
  });

  it('I-icon-55: redirects inside the site are followed, at most three', async () => {
    const chain = (n: number) =>
      fakeFetch({
        'https://example.edu/r0': redirectTo('https://www.example.edu/r1', 301),
        'https://www.example.edu/r1': redirectTo('/r2', 302),
        'https://www.example.edu/r2': redirectTo('r3', 307),
        'https://www.example.edu/r3': n === 3 ? image(png()) : redirectTo('/r4', 308),
        'https://www.example.edu/r4': image(png()),
      });
    const three = chain(3);
    const got = await get('https://example.edu/r0', depsFor(three.fetch));
    expect(got.status).toBe(200);
    expect(got.url).toBe('https://www.example.edu/r3');
    expect(LOGO_MAX_REDIRECTS).toBe(3);

    const four = chain(4);
    await expect(get('https://example.edu/r0', depsFor(four.fetch))).rejects.toThrow('too many redirects');
    expect(four.asked.map((a) => a.url)).not.toContain('https://www.example.edu/r4');
  });

  it('I-icon-56: a redirect off the site, to http, to a port, to an IP address or to a lookalike is refused and not followed', async () => {
    for (const target of [
      'https://evil.org/x.png',
      'http://example.edu/x.png',
      'https://example.edu:8443/x.png',
      'https://169.254.169.254/latest/meta-data/',
      'https://127.0.0.1/',
      'https://notexample.edu/x.png',
      '//evil.org/x.png',
    ]) {
      const site = fakeFetch({ 'https://example.edu/start': redirectTo(target) });
      await expect(get('https://example.edu/start', depsFor(site.fetch)), target).rejects.toBeInstanceOf(FetchRefused);
      expect(
        site.asked.map((a) => a.url),
        target,
      ).toEqual(['https://example.edu/start']);
    }
  });

  it('I-icon-57: a redirect with no address is a failure of the site, not a refusal', async () => {
    const site = fakeFetch({ 'https://example.edu/start': { status: 302 } });
    const failure = await get('https://example.edu/start', depsFor(site.fetch)).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(FetchRefused);
  });

  it('I-icon-58: where a name can be looked up, one that resolves to a private address is refused, also behind a redirect', async () => {
    const answers: Record<string, string[]> = {
      'example.edu': ['93.184.216.34'],
      'www.example.edu': ['10.0.0.7'],
      'mixed.example.edu': ['93.184.216.34', '127.0.0.1'],
      'v6.example.edu': ['2606:4700:4700::1111'],
      'mapped.example.edu': ['::ffff:169.254.169.254'],
      'nothing.example.edu': [],
    };
    const looked: string[] = [];
    const resolve = async (host: string) => {
      looked.push(host);
      return answers[host] ?? [];
    };
    const site = fakeFetch({
      'https://example.edu/ok': image(png()),
      'https://example.edu/to-private': redirectTo('https://www.example.edu/x'),
      'https://www.example.edu/x': image(png()),
      'https://mixed.example.edu/x': image(png()),
      'https://v6.example.edu/x': image(png()),
      'https://mapped.example.edu/x': image(png()),
      'https://nothing.example.edu/x': image(png()),
    });
    const deps = depsFor(site.fetch, { resolve });
    expect((await get('https://example.edu/ok', deps)).status).toBe(200);
    expect((await get('https://v6.example.edu/x', deps)).status).toBe(200);
    for (const url of [
      'https://example.edu/to-private',
      'https://www.example.edu/x',
      'https://mixed.example.edu/x',
      'https://mapped.example.edu/x',
      'https://nothing.example.edu/x',
    ]) {
      await expect(get(url, deps), url).rejects.toThrow('not a public address');
    }
    const requested = site.asked.map((a) => a.url);
    expect(requested).not.toContain('https://www.example.edu/x');
    expect(requested).not.toContain('https://mixed.example.edu/x');
    expect(requested).not.toContain('https://mapped.example.edu/x');
    expect(looked).toContain('www.example.edu');
  });

  it('I-icon-59: a name rule that needs no lookup holds when the runtime cannot look names up', async () => {
    const site = fakeFetch({ 'https://example.edu/ok': image(png()) });
    const deps = depsFor(site.fetch);
    expect(deps.resolve).toBeUndefined();
    expect((await get('https://example.edu/ok', deps)).status).toBe(200);
    await expect(get('https://127.0.0.1/', deps)).rejects.toBeInstanceOf(FetchRefused);
  });

  it('I-icon-60: no more than the size limit is read, and reading stops there', async () => {
    let pulled = 0;
    const endless = (): Response =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            pulled++;
            controller.enqueue(new Uint8Array(1_000).fill(5));
          },
        }),
        { status: 200, headers: { 'Content-Type': 'image/png' } },
      );
    const site = fakeFetch({ 'https://example.edu/big': () => endless() });
    const got = await guardedGet('https://example.edu/big', DOMAIN, depsFor(site.fetch), {
      accept: 'image/*',
      max: 2_500,
    });
    expect(got.truncated).toBe(true);
    expect(got.bytes.length).toBe(2_500);
    expect(pulled).toBeLessThan(10);

    const exact = fakeFetch({ 'https://example.edu/exact': image(new Uint8Array(2_500)) });
    const whole = await guardedGet('https://example.edu/exact', DOMAIN, depsFor(exact.fetch), {
      accept: 'image/*',
      max: 2_500,
    });
    expect(whole.truncated).toBe(false);
    expect(whole.bytes.length).toBe(2_500);
  });

  it('I-icon-61: the answer reports its type, validators and final address; conditional headers are sent only when given', async () => {
    const site = fakeFetch({ 'https://example.edu/i.png': { status: 304, headers: { ETag: '"abc2"' } } });
    const got = await guardedGet('https://example.edu/i.png', DOMAIN, depsFor(site.fetch), {
      accept: 'image/*',
      max: 100,
      ifNoneMatch: '"abc"',
      ifModifiedSince: 'Wed, 01 Jan 2025 00:00:00 GMT',
    });
    expect(got).toMatchObject({
      status: 304,
      url: 'https://example.edu/i.png',
      etag: '"abc2"',
      contentType: null,
      truncated: false,
    });
    expect(site.asked[0].headers.get('if-none-match')).toBe('"abc"');
    expect(site.asked[0].headers.get('if-modified-since')).toBe('Wed, 01 Jan 2025 00:00:00 GMT');
  });
});

describe('asking again for a kept icon', () => {
  const URL_ = 'https://example.edu/touch.png';
  const stored = { etag: '"v1"', lastModified: 'Wed, 01 Jan 2025 00:00:00 GMT' };

  it('I-icon-62: a 304 leaves it as it is; the ETag is sent, and the date only when there is no ETag', async () => {
    const site = fakeFetch({ [URL_]: { status: 304 } });
    expect(await revalidateIcon(URL_, DOMAIN, stored, depsFor(site.fetch))).toEqual({ kind: 'unchanged' });
    expect(site.asked[0].headers.get('if-none-match')).toBe('"v1"');
    expect(site.asked[0].headers.get('if-modified-since')).toBeNull();

    const dated = fakeFetch({ [URL_]: { status: 304 } });
    await revalidateIcon(URL_, DOMAIN, { etag: null, lastModified: stored.lastModified }, depsFor(dated.fetch));
    expect(dated.asked[0].headers.get('if-none-match')).toBeNull();
    expect(dated.asked[0].headers.get('if-modified-since')).toBe(stored.lastModified);

    const bare = fakeFetch({ [URL_]: { status: 304 } });
    await revalidateIcon(URL_, DOMAIN, { etag: null, lastModified: null }, depsFor(bare.fetch));
    expect([...bare.asked[0].headers.keys()].sort()).toEqual(['accept', 'user-agent']);
  });

  it('I-icon-63: a new file is vetted and replaces it', async () => {
    const site = fakeFetch({ [URL_]: image(png(222), 'image/png', { ETag: '"v2"' }) });
    const result = await revalidateIcon(URL_, DOMAIN, stored, depsFor(site.fetch));
    expect(result).toMatchObject({
      kind: 'changed',
      icon: { mime: 'image/png', sourceUrl: URL_, etag: '"v2"', lastModified: null },
    });
    expect(result.kind === 'changed' && result.icon.bytes.length).toBe(222);
  });

  it('I-icon-64: gone, or no longer acceptable, means it must not be served any more', async () => {
    for (const [route, reason] of [
      [{ status: 404 }, 'icon answered 404'],
      [{ status: 410 }, 'icon answered 410'],
      [image(enc('<html>hello</html>'), 'text/html'), 'not a picture we serve'],
      [image(png(ICON_MAX_BYTES + 1)), 'icon too large'],
      [image(enc('<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>'), 'image/svg+xml'), 'unsafe SVG'],
      [redirectTo('https://evil.org/i.png'), 'refused: another site'],
    ] as [Route, string][]) {
      const site = fakeFetch({ [URL_]: route });
      expect(await revalidateIcon(URL_, DOMAIN, stored, depsFor(site.fetch)), reason).toEqual({ kind: 'gone', reason });
    }
  });

  it('I-icon-65: a site that cannot be asked, or fails for the moment, leaves the stored icon alone', async () => {
    expect(await revalidateIcon(URL_, DOMAIN, stored, depsFor(fakeFetch({}).fetch))).toEqual({
      kind: 'failed',
      reason: 'unreachable',
    });
    for (const status of [500, 502, 503, 429, 403]) {
      const site = fakeFetch({ [URL_]: { status } });
      expect(await revalidateIcon(URL_, DOMAIN, stored, depsFor(site.fetch)), String(status)).toEqual({
        kind: 'failed',
        reason: `icon answered ${status}`,
      });
    }
  });
});
