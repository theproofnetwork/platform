import { afterEach, describe, expect, it, vi } from 'vitest';
import { cachedPreviewServes, chartPaths, isCrawler, unfurler } from '@/lib/link-preview';
import { cachedPreview, trackUnfurl } from '@/server/og';

describe('link previews: the price chart', () => {
  const box = { width: 100, height: 100 };

  it('draws a price as a step that holds until the next one, out to now', () => {
    const [p] = chartPaths(
      [
        {
          points: [
            { at: 0, yes: 0.5 },
            { at: 50, yes: 0.8 },
          ],
          yes: 0.8,
        },
      ],
      box,
      100,
    );
    expect(p.line).toBe('M0,50 H50 V20 H100');
    expect(p.end).toEqual({ x: 100, y: 20 });
    expect(p.area).toBe('M0,50 H50 V20 H100 V100 H0 Z');
  });

  it('steps to the price now when the last point is older, and draws a market never traded flat', () => {
    const [traded, flat] = chartPaths(
      [
        { points: [{ at: 0, yes: 0.5 }], yes: 0.25 },
        { points: [], yes: 0.4 },
      ],
      box,
      100,
    );
    expect(traded.line).toBe('M0,50 H100 V75');
    expect(flat.line).toBe('M0,60 H100');
  });

  it('draws markets that never traded flat across the whole box', () => {
    const [a, b] = chartPaths(
      [
        { points: [], yes: 0.5 },
        { points: [], yes: 0.25 },
      ],
      box,
      1_000,
    );
    expect(a.line).toBe('M0,50 H100');
    expect(b.line).toBe('M0,75 H100');
  });

  it('keeps the padding free and clamps prices to 0–100%', () => {
    const [p] = chartPaths([{ points: [{ at: 0, yes: 1.2 }], yes: -0.1 }], { width: 100, height: 100, pad: 10 }, 10);
    expect(p.line).toBe('M0,10 H100 V90');
  });
});

describe('link previews: who fetched one', () => {
  it('names the service a link was posted on', () => {
    expect(unfurler('Twitterbot/1.0')).toBe('x');
    expect(unfurler('Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)')).toBe('slack');
    expect(unfurler('Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)')).toBe('discord');
    expect(unfurler('WhatsApp/2.23.20.0')).toBe('whatsapp');
    expect(unfurler('TelegramBot (like TwitterBot)')).toBe('telegram');
    expect(unfurler('LinkedInBot/1.0 (compatible; Mozilla/5.0)')).toBe('linkedin');
    expect(unfurler('Mozilla/5.0 (compatible; Bluesky Cardyb/1.1; +mailto:support@bsky.app)')).toBe('bluesky');
    expect(unfurler('facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)')).toBe('facebook');
    expect(unfurler('Mozilla/5.0 (Macintosh) facebookexternalhit/1.1 Facebot Twitterbot/1.0')).toBe('imessage');
    expect(unfurler('SomeNewChatApp-LinkPreview/3')).toBe('other');
  });

  it('counts no person and no search engine', () => {
    expect(unfurler('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0')).toBeNull();
    expect(unfurler('Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)')).toBeNull();
    expect(unfurler('')).toBeNull();
    expect(unfurler(null)).toBeNull();
  });
});

describe('link previews: counted in Umami', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  const fetchedBy = (ua: string) =>
    new Request('https://qedmarket.test/problems/7/image', { headers: { 'user-agent': ua } });

  it('sends a link_unfurled event with the service and the page, as a client Umami counts', async () => {
    vi.stubEnv('UMAMI_URL', 'https://analytics.test/');
    vi.stubEnv('UMAMI_WEBSITE_ID', 'site-1');
    vi.stubEnv('BETTER_AUTH_URL', 'https://qedmarket.test');
    const fetch = vi.fn(async () => new Response('{}'));
    vi.stubGlobal('fetch', fetch);
    trackUnfurl(fetchedBy('Twitterbot/1.0'), 'problem', '/problems/7');
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://analytics.test/api/send');
    expect((init.headers as Record<string, string>)['User-Agent']).not.toMatch(/bot/i);
    expect(JSON.parse(init.body as string)).toMatchObject({
      type: 'event',
      payload: {
        website: 'site-1',
        hostname: 'qedmarket.test',
        url: '/problems/7',
        name: 'link_unfurled',
        data: { target: 'x', page: 'problem' },
      },
    });
  });

  it('sends nothing for a person, or with analytics off', async () => {
    const fetch = vi.fn(async () => new Response('{}'));
    vi.stubGlobal('fetch', fetch);
    vi.stubEnv('UMAMI_URL', 'https://analytics.test');
    vi.stubEnv('UMAMI_WEBSITE_ID', 'site-1');
    vi.stubEnv('BETTER_AUTH_URL', 'https://qedmarket.test');
    trackUnfurl(fetchedBy('Mozilla/5.0 (Macintosh) Chrome/131.0'), 'home', '/');
    vi.stubEnv('UMAMI_URL', '');
    trackUnfurl(fetchedBy('Twitterbot/1.0'), 'home', '/');
    await new Promise((r) => setTimeout(r, 10));
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('link previews: cached, and never redrawn for a crawler', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('tells crawlers from services showing a link and from people', () => {
    expect(isCrawler('Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)')).toBe(true);
    expect(isCrawler('python-requests/2.31')).toBe(true);
    expect(isCrawler('')).toBe(true);
    expect(isCrawler('Twitterbot/1.0')).toBe(false);
    expect(isCrawler('Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/131.0 Safari/537.36')).toBe(false);
  });

  it('serves a crawler any copy kept, anyone else one at most an hour old', () => {
    expect(cachedPreviewServes(3599, false)).toBe(true);
    expect(cachedPreviewServes(3600, false)).toBe(false);
    expect(cachedPreviewServes(80_000, true)).toBe(true);
    expect(cachedPreviewServes(86_400, true)).toBe(false);
  });

  /** A Workers cache in memory. */
  function fakeCache() {
    const store = new Map<string, Response>();
    const cache = {
      match: vi.fn(async (k: Request) => store.get(k.url)?.clone()),
      put: vi.fn(async (k: Request, r: Response) => void store.set(k.url, r)),
    };
    vi.stubGlobal('caches', { default: cache });
    return { store, cache };
  }
  const png = () => new Response(new Uint8Array([1, 2, 3]), { headers: { 'Content-Type': 'image/png' } });
  const by = (ua: string) =>
    new Request('https://qedmarket.test/problems/7/image?x=1', { headers: { 'user-agent': ua } });

  it('draws once, then serves the cached copy; an old copy is redrawn for a service but not for a crawler', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(0);
    const { store, cache } = fakeCache();
    const draw = vi.fn(async () => png());

    const first = await cachedPreview(by('Twitterbot/1.0'), '/problems/7', draw);
    expect(first.status).toBe(200);
    expect(first.headers.get('Cache-Control')).toBe('public, max-age=3600');
    expect([...new Uint8Array(await first.arrayBuffer())]).toEqual([1, 2, 3]);
    await vi.waitFor(() => expect(cache.put).toHaveBeenCalledOnce());
    expect([...store.keys()]).toEqual([expect.stringMatching(/\/__preview\/v\d+\/problems\/7$/)]);

    await cachedPreview(by('Slackbot-LinkExpanding 1.0'), '/problems/7', draw);
    expect(draw).toHaveBeenCalledOnce();

    // Two hours on: stale for a link shown, still good for a crawler.
    vi.setSystemTime(2 * 3600 * 1000);
    await cachedPreview(by('Mozilla/5.0 (compatible; Googlebot/2.1)'), '/problems/7', draw);
    expect(draw).toHaveBeenCalledOnce();
    await cachedPreview(by('Twitterbot/1.0'), '/problems/7', draw);
    expect(draw).toHaveBeenCalledTimes(2);
  });

  it('caches nothing that failed', async () => {
    const { cache } = fakeCache();
    const res = await cachedPreview(
      by('Twitterbot/1.0'),
      '/problems/0',
      async () => new Response('Not found', { status: 404 }),
    );
    expect(res.status).toBe(404);
    await new Promise((r) => setTimeout(r, 10));
    expect(cache.put).not.toHaveBeenCalled();
  });
});
