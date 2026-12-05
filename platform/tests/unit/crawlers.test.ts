import { describe, expect, it } from 'vitest';
import nextConfig from '../../next.config';
import { agentAlternates, llmsTxt, robotsTxt, SITEMAP_PAGES, sitemapXml } from '@/lib/crawlers';
import { renewsOn } from '@/server/session-cache';

const ORIGIN = 'https://qedmarket.com';

describe('what the site tells crawlers (#450)', () => {
  it('robots.txt lets every crawler in, keeps one person’s pages and the API out, and names the sitemap', () => {
    const robots = robotsTxt(ORIGIN);
    expect(robots).toMatch(/^User-agent: \*$/m);
    expect(robots).toContain('Allow: /api/v1/openapi.json');
    expect(robots).toContain('Disallow: /api/');
    expect(robots).toContain('Disallow: /account');
    expect(robots).toContain(`Sitemap: ${ORIGIN}/sitemap.xml`);
    // No rule closes a problem's page or the home page.
    expect(robots).not.toMatch(/^Disallow: \/(problems)?$/m);
  });

  it('the sitemap lists the public pages and each problem at its canonical URL, never ?market=', () => {
    const xml = sitemapXml(ORIGIN, [
      { number: 100, slug: 'p-np', updatedAt: new Date('2026-12-05T10:00:00Z') },
      { number: 101, slug: 'a-&-b', updatedAt: new Date('2026-12-01T00:00:00Z') },
    ]);
    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
    expect(xml).toContain(`<loc>${ORIGIN}/</loc>`);
    expect(xml).toContain(`<url><loc>${ORIGIN}/problems/100</loc><lastmod>2026-12-05T10:00:00.000Z</lastmod></url>`);
    expect(xml).toContain(`<loc>${ORIGIN}/problems/101</loc>`);
    expect(xml).not.toContain('?market=');
    expect(xml.match(/<url>/g)).toHaveLength(SITEMAP_PAGES.length + 2);
  });

  it('llms.txt is llmstxt.org’s shape and points at the API spec and the agent guide', () => {
    const text = llmsTxt(ORIGIN);
    expect(text).toMatch(/^# qedmarket\n\n> /);
    expect(text).toContain(`(${ORIGIN}/api/v1/openapi.json)`);
    expect(text).toContain(`(${ORIGIN}/agent.md)`);
    expect(text).not.toMatch(/credits/i);
  });

  it('a page’s canonical URL keeps the link to the API spec beside it', () => {
    expect(agentAlternates()).toEqual({ types: { 'application/json': '/api/v1/openapi.json' } });
    expect(agentAlternates(`${ORIGIN}/problems/100`)).toEqual({
      canonical: `${ORIGIN}/problems/100`,
      types: { 'application/json': '/api/v1/openapi.json' },
    });
  });

  it('the three files never renew a session cookie, so they may be cached in public', () => {
    for (const path of ['/robots.txt', '/sitemap.xml', '/llms.txt']) expect(renewsOn(path)).toBe(false);
  });

  it('search and AI crawlers get the metadata in <head>; browsers get it streamed', () => {
    const bots = nextConfig.htmlLimitedBots as RegExp;
    for (const ua of [
      'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
      'Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)',
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ClaudeBot/1.0; +claudebot@anthropic.com)',
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; OAI-SearchBot/1.0; +https://openai.com/searchbot',
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)',
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; PerplexityBot/1.0; +https://perplexity.ai/perplexitybot)',
      'facebookexternalhit/1.1',
      'Mastodon/4.3.0 (http.rb/5.2.0; +https://mastodon.social/) Bot',
      'Synapse (bot; +https://github.com/matrix-org/synapse)',
      'Mozilla/5.0 (compatible; Bluesky Cardyb/1.1; +mailto:support@bsky.app)',
    ])
      expect(bots.test(ua), ua).toBe(true);
    for (const ua of [
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
    ])
      expect(bots.test(ua), ua).toBe(false);
  });
});
