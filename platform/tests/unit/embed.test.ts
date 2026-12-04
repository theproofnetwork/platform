/** #220: the embeddable view of a problem, and the snippet that frames it. */
import { describe, expect, it } from 'vitest';
import {
  chosenMarket,
  DEFAULT_EMBED,
  DEFAULT_IMAGE,
  EMBED_POLICY,
  embedHtml,
  embedQuery,
  embedSize,
  embedSnippet,
  imageQuery,
  parseEmbedOptions,
  parseImageOptions,
  type EmbedMarket,
  type EmbedOptions,
} from '@/lib/embed';
import { withSecurityHeaders } from '@/server/security-headers';

const NOW = Date.parse('2027-01-10T12:00:00Z');
const DAY = 86_400_000;

const market = (over: Partial<EmbedMarket> = {}): EmbedMarket => ({
  label: 'by 31 Jan 2027',
  dueAt: '2027-01-31T00:00:00.000Z',
  status: 'open',
  resolvedOutcome: null,
  yes: 0.62,
  yesDayAgo: 0.58,
  history: [
    { at: new Date(NOW - 5 * DAY).toISOString(), yes: 0.5 },
    { at: new Date(NOW - 2 * DAY).toISOString(), yes: 0.58 },
  ],
  ...over,
});

const input = (options: Partial<EmbedOptions> = {}, markets: EmbedMarket[] = [market()]) => ({
  options: { ...DEFAULT_EMBED, ...options },
  id: 'P123',
  title: 'Is 2+2=4?',
  href: 'https://qedmarket.com/problems/123',
  markets,
  now: NOW,
});

describe('the embed’s options (#220)', () => {
  it('reads view, market and axes, and drops what isn’t one of them', () => {
    expect(parseEmbedOptions(new URLSearchParams('view=number&market=2027-06-30&axes=1'))).toEqual({
      view: 'number',
      market: '2027-06-30',
      axes: true,
    });
    expect(parseEmbedOptions(new URLSearchParams('view=gif&market=soon&axes=yes&theme=dark'))).toEqual(DEFAULT_EMBED);
    expect(parseEmbedOptions(new URLSearchParams(''))).toEqual(DEFAULT_EMBED);
  });

  it('writes the same query for the same options, leaving out the defaults, so the cache keeps few copies', () => {
    expect(embedQuery(DEFAULT_EMBED)).toBe('');
    expect(embedQuery({ view: 'number', market: null, axes: false })).toBe('?view=number');
    expect(embedQuery({ view: 'probability', market: '2027-06-30', axes: true })).toBe('?market=2027-06-30&axes=1');
    for (const query of ['?view=number&axes=1&market=2027-06-30', '?axes=1&view=timeline', '?view=bogus']) {
      const o = parseEmbedOptions(new URLSearchParams(query));
      expect(parseEmbedOptions(new URLSearchParams(embedQuery(o)))).toEqual(o);
    }
  });

  it('F-383-AC6: the problem’s image takes the view and the market only, in one canonical query', () => {
    expect(imageQuery(DEFAULT_IMAGE)).toBe('');
    expect(imageQuery({ view: 'number', market: '2027-06-30' })).toBe('?view=number&market=2027-06-30');
    // The axes are the embed's alone: asked of the image they are dropped, as is anything else.
    expect(parseImageOptions(new URLSearchParams('axes=1&view=timeline&theme=dark&market=soon'))).toEqual({
      view: 'timeline',
      market: null,
    });
    expect(parseImageOptions(new URLSearchParams('market=2027-06-30&view=number'))).toEqual({
      view: 'number',
      market: '2027-06-30',
    });
    // The same picture is asked for in one way, so the cache keeps one copy of it.
    for (const query of ['?market=2027-06-30&view=number', '?view=number&axes=1&market=2027-06-30&x=1']) {
      expect(imageQuery(parseImageOptions(new URLSearchParams(query)))).toBe('?view=number&market=2027-06-30');
    }
    expect(imageQuery(parseImageOptions(new URLSearchParams('?view=bogus&axes=1')))).toBe('');
  });

  it('gives an iframe that quotes everything it is given', () => {
    const snippet = embedSnippet(
      { view: 'number', market: null, axes: false },
      'https://qedmarket.com/embed/problems/123?view=number',
      'Is "x" < 2?',
    );
    expect(snippet).toBe(
      '<iframe src="https://qedmarket.com/embed/problems/123?view=number" title="Is &quot;x&quot; &lt; 2?" ' +
        'width="360" height="150" style="border:0;max-width:100%" loading="lazy"></iframe>',
    );
    expect(embedSize({ view: 'probability', market: null, axes: true }).height).toBeGreaterThan(
      embedSize(DEFAULT_EMBED).height,
    );
  });
});

describe('which market the embed shows (#220)', () => {
  const markets = [
    market({ dueAt: '2027-01-15T00:00:00.000Z', status: 'resolved', resolvedOutcome: 'no' }),
    market({ dueAt: '2027-03-31T00:00:00.000Z' }),
    market({ dueAt: '2027-06-30T00:00:00.000Z' }),
  ];
  it('is the one asked for by its due date, else the soonest open one, else the first', () => {
    expect(chosenMarket(markets, { ...DEFAULT_EMBED, market: '2027-06-30' })).toBe(2);
    expect(chosenMarket(markets, DEFAULT_EMBED)).toBe(1);
    expect(chosenMarket(markets, { ...DEFAULT_EMBED, market: '2030-01-01' })).toBe(1);
    expect(chosenMarket([markets[0]], DEFAULT_EMBED)).toBe(0);
    expect(chosenMarket([], DEFAULT_EMBED)).toBe(-1);
  });
});

describe('the embed page (#220)', () => {
  it('shows the price, the question, the chart and a link back, with no script or outside address', () => {
    const page = embedHtml(input());
    expect(page).toContain('62%');
    expect(page).toContain('Is 2+2=4?');
    expect(page).toContain('P123');
    expect(page).toContain('by 31 Jan 2027');
    expect(page).toContain('▲ 4 pts today');
    expect(page).toContain('<svg');
    expect(page).toContain('href="https://qedmarket.com/problems/123" target="_blank" rel="noopener"');
    expect(page).not.toMatch(/<script|<link|<img|<iframe|src=/i);
    expect(page).toContain('name="robots" content="noindex"');
  });

  it('draws the number alone, or the price by due date, or the history, as asked', () => {
    const two = [market(), market({ label: 'by 30 Jun 2027', dueAt: '2027-06-30T00:00:00.000Z', yes: 0.8 })];
    expect(embedHtml(input({ view: 'number' }, two))).not.toContain('<svg');
    const timeline = embedHtml(input({ view: 'timeline' }, two));
    expect(timeline).toContain('aria-label="Price by due date"');
    expect(timeline.match(/<circle/g)).toHaveLength(2);
    expect(embedHtml(input({ view: 'probability' }, two))).toContain('aria-label="Price over time"');
    // The market asked for is the one whose price is the headline.
    expect(embedHtml(input({ view: 'number', market: '2027-06-30' }, two))).toContain('80%');
  });

  it('labels the axes only when asked', () => {
    expect(embedHtml(input({ axes: false }))).not.toContain('>50%<');
    const page = embedHtml(input({ axes: true }));
    expect(page).toContain('>50%<');
    expect(page).toContain('>today<');
    expect(
      embedHtml(input({ view: 'timeline', axes: true }, [market(), market({ dueAt: '2027-06-30T00:00:00.000Z' })])),
    ).toContain('>2027-06<');
  });

  it('says YES or NO for a resolved market, and says so when there is no market', () => {
    const page = embedHtml(input({}, [market({ status: 'resolved', resolvedOutcome: 'yes', yes: 1 })]));
    expect(page).toContain('>YES<');
    expect(page).toContain('resolved');
    expect(page).not.toContain('pts today');
    expect(embedHtml(input({}, []))).toContain('No market yet');
    expect(embedHtml(input({ view: 'timeline' }, []))).not.toContain('<svg');
  });

  it('keeps a title with markup as text', () => {
    const page = embedHtml({ ...input(), title: '<img src=x onerror=alert(1)> & "q"' });
    expect(page).not.toContain('<img');
    expect(page).toContain('&lt;img src=x onerror=alert(1)&gt; &amp; &quot;q&quot;');
  });

  it('survives a market that never traded, and one whose history is a single point', () => {
    expect(() => embedHtml(input({}, [market({ history: [], yesDayAgo: null })]))).not.toThrow();
    const one = market({ history: [{ at: new Date(NOW - DAY).toISOString(), yes: 0.4 }], yes: 0.4, yesDayAgo: 0.4 });
    expect(embedHtml(input({}, [one]))).not.toContain('NaN');
    expect(embedHtml(input({ view: 'timeline' }, [one]))).not.toContain('NaN');
  });
});

describe('framing the embed (#220)', () => {
  it('lets any page frame it, and only it: no X-Frame-Options, and a policy that loads nothing', () => {
    const res = withSecurityHeaders(
      new Response('x', { headers: { 'content-security-policy': EMBED_POLICY } }),
      "default-src 'self'; frame-ancestors 'none'",
    );
    expect(res.headers.get('content-security-policy')).toBe(EMBED_POLICY);
    expect(res.headers.has('x-frame-options')).toBe(false);
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(EMBED_POLICY).toContain("default-src 'none'");
    expect(EMBED_POLICY).toContain('frame-ancestors *');
    expect(EMBED_POLICY).not.toMatch(/script-src|connect-src|img-src/);
  });

  it('still refuses to be framed by anything else: the site’s own policy, and a route that names no frame-ancestors', () => {
    const site = withSecurityHeaders(new Response('x'), "default-src 'self'; frame-ancestors 'none'");
    expect(site.headers.get('x-frame-options')).toBe('DENY');
    const docs = withSecurityHeaders(new Response('x', { headers: { 'content-security-policy': 'docs' } }), 'site');
    expect(docs.headers.get('x-frame-options')).toBe('DENY');
    const tricky = withSecurityHeaders(
      new Response('x', { headers: { 'content-security-policy': "default-src 'self'; img-src frame-ancestors *" } }),
      'site',
    );
    expect(tricky.headers.get('x-frame-options')).toBe('DENY');
  });
});
