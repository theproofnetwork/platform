import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LIVE_VISITORS_TTL_MS,
  liveVisitors,
  parseLiveVisitors,
  readLiveVisitors,
  resetLiveVisitorsCache,
} from '@/server/live-visitors';

/** #372: people on the site now, from Umami: a bonus that is `null` whenever it cannot be had, never an error. */

const source = { url: 'https://umami.example/', websiteId: 'site-1', token: 'secret-token' };
const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

/** The settings the process has, saved and put back, so a test can set them as the platform would. */
const KEYS = ['UMAMI_URL', 'UMAMI_WEBSITE_ID', 'UMAMI_API_TOKEN'] as const;
const saved: Partial<Record<(typeof KEYS)[number], string | undefined>> = {};
beforeEach(() => {
  for (const k of KEYS) saved[k] = process.env[k];
  resetLiveVisitorsCache();
});
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  vi.useRealTimers();
});

describe('the number Umami answers with (#372)', () => {
  it('I372-AC19: reads the answer of Umami 2 and of the older Umami, and nothing else', () => {
    expect(parseLiveVisitors({ visitors: 7 })).toBe(7);
    expect(parseLiveVisitors({ visitors: 0 })).toBe(0);
    expect(parseLiveVisitors([{ x: 5 }])).toBe(5);
    for (const bad of [
      null,
      undefined,
      4,
      'x',
      [],
      [{}],
      {},
      { visitors: -1 },
      { visitors: 1.5 },
      { visitors: '3' },
      [{ x: NaN }],
    ]) {
      expect(parseLiveVisitors(bad)).toBeNull();
    }
  });
});

describe('reading it (#372)', () => {
  it('I372-AC19: asks Umami for the website’s active visitors with the token, and gives the number', async () => {
    const fetcher = vi.fn(async () => answer({ visitors: 12 }));
    expect(await readLiveVisitors({ ...source, fetcher })).toBe(12);
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    // The trailing slash of the address is not doubled; the website's id is one path segment.
    expect(url).toBe('https://umami.example/api/websites/site-1/active');
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer secret-token');
  });

  it('I372-AC19: the address and the website come from the same settings analytics use, the token from its own', async () => {
    process.env.UMAMI_URL = ' https://umami.example ';
    process.env.UMAMI_WEBSITE_ID = 'abc/def';
    process.env.UMAMI_API_TOKEN = ' t ';
    const fetcher = vi.fn(async () => answer({ visitors: 1 }));
    expect(await readLiveVisitors({ fetcher })).toBe(1);
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://umami.example/api/websites/abc%2Fdef/active');
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer t');
  });

  it('I372-AC19: without the address, the website or the token it is null, and Umami is not asked', async () => {
    const fetcher = vi.fn(async () => answer({ visitors: 5 }));
    for (const missing of ['url', 'websiteId', 'token'] as const) {
      expect(await readLiveVisitors({ ...source, [missing]: '  ', fetcher })).toBeNull();
    }
    for (const k of KEYS) delete process.env[k];
    expect(await readLiveVisitors({ fetcher })).toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('I372-AC19: a token Umami refuses (401), another error status or a failed request is null, not an error', async () => {
    expect(
      await readLiveVisitors({ ...source, fetcher: async () => answer({ error: 'Unauthorized' }, 401) }),
    ).toBeNull();
    expect(await readLiveVisitors({ ...source, fetcher: async () => answer({}, 500) })).toBeNull();
    expect(
      await readLiveVisitors({
        ...source,
        fetcher: async () => {
          throw new TypeError('fetch failed');
        },
      }),
    ).toBeNull();
  });

  it('I372-AC19: an answer that is not JSON, or not a number, is null', async () => {
    expect(
      await readLiveVisitors({ ...source, fetcher: async () => new Response('<html>', { status: 200 }) }),
    ).toBeNull();
    expect(await readLiveVisitors({ ...source, fetcher: async () => answer({ visitors: 'many' }) })).toBeNull();
    expect(await readLiveVisitors({ ...source, fetcher: async () => answer(null) })).toBeNull();
  });

  it('I372-AC19: a slow Umami is given its time and then left: null, even when the fetch ignores its signal', async () => {
    const started = Date.now();
    const never = () => new Promise<Response>(() => {});
    expect(await readLiveVisitors({ ...source, fetcher: never, timeoutMs: 30 })).toBeNull();
    expect(Date.now() - started).toBeLessThan(1_000);
    // One that honours the signal is stopped by it.
    let aborted = false;
    const honours = (_url: string, init?: RequestInit) =>
      new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener('abort', () => {
          aborted = true;
          reject(new DOMException('aborted', 'AbortError'));
        });
      });
    expect(await readLiveVisitors({ ...source, fetcher: honours as typeof fetch, timeoutMs: 30 })).toBeNull();
    expect(aborted).toBe(true);
  });
});

describe('keeping it (#372)', () => {
  it('I372-AC20: one read serves half a minute, then it is read again', async () => {
    let n = 0;
    const fetcher = vi.fn(async () => answer({ visitors: ++n }));
    const t0 = 1_000_000;
    expect(await liveVisitors(t0, { ...source, fetcher })).toBe(1);
    expect(await liveVisitors(t0 + LIVE_VISITORS_TTL_MS - 1, { ...source, fetcher })).toBe(1);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(await liveVisitors(t0 + LIVE_VISITORS_TTL_MS, { ...source, fetcher })).toBe(2);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('I372-AC20: a failure is kept as long as an answer, so a down Umami is not asked on every page view', async () => {
    const fetcher = vi.fn(async () => answer({}, 503));
    const t0 = 5_000_000;
    expect(await liveVisitors(t0, { ...source, fetcher })).toBeNull();
    expect(await liveVisitors(t0 + 1_000, { ...source, fetcher })).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('I372-AC20: requests that arrive while it is being read share the one read', async () => {
    let release!: (r: Response) => void;
    const fetcher = vi.fn(() => new Promise<Response>((resolve) => (release = resolve)));
    const a = liveVisitors(9_000_000, { ...source, fetcher });
    const b = liveVisitors(9_000_005, { ...source, fetcher });
    release(answer({ visitors: 4 }));
    expect(await Promise.all([a, b])).toEqual([4, 4]);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
