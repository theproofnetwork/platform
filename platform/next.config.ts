import type { NextConfig } from 'next';
import { HTML_LIMITED_BOT_UA_RE_STRING } from 'next/dist/shared/lib/router/utils/is-bot.js';

const nextConfig: NextConfig = {
  // No `X-Powered-By: Next.js`: it tells a scanner which advisories to try.
  poweredByHeader: false,
  // Title, description and canonical URL in <head> for crawlers (#450), not streamed into the body after it: Next.js
  // does that only for the bots it lists (Bingbot, the link previews), and the AI crawlers run no JavaScript to move
  // them. Googlebot runs it, but is sent them in <head> too. A browser still gets the page before its metadata.
  htmlLimitedBots: new RegExp(
    [
      // Next.js's own list, which this replaces.
      HTML_LIMITED_BOT_UA_RE_STRING,
      'Googlebot',
      // AI search and agents: OpenAI, Anthropic, Perplexity, Common Crawl, Amazon, DuckDuckGo's assistant.
      'GPTBot|OAI-SearchBot|ChatGPT-User|ClaudeBot|Claude-User|Claude-SearchBot|PerplexityBot|Perplexity-User|CCBot|Amazonbot|DuckAssistBot',
      // Link previews Next.js doesn't list: Mastodon, Matrix (Synapse), Bluesky, and the embed services many apps use.
      'Mastodon|Synapse|Cardyb|Iframely|Embedly',
    ].join('|'),
    'i',
  ),
  // `import text from './CHANGELOG.md?raw'` gives the file's text, as Vite (the Workers build) does by itself (#221):
  // a rule for Turbopack (`next dev`, `next build`) and the same for webpack (`next dev --webpack`).
  turbopack: { rules: { '*.md': { condition: { query: '?raw' }, type: 'text' } } },
  webpack(config) {
    config.module.rules.push({ test: /\.md$/, resourceQuery: /raw/, type: 'asset/source' });
    return config;
  },
  // Only for the old Docker image, until the cutover removes it: vinext refuses it.
  ...(process.env.DOCKER_BUILD ? { output: 'standalone' as const } : {}),
  // The build checks the app only; `npm run typecheck` covers tests and scripts too.
  typescript: { tsconfigPath: 'tsconfig.build.json' },
  async headers() {
    return [
      {
        // Where a person lets an agent act as them: another site must not frame it and steer the click on Approve.
        source: '/agent/connect/:id',
        headers: [
          { key: 'Content-Security-Policy', value: "frame-ancestors 'none'" },
          { key: 'X-Frame-Options', value: 'DENY' },
        ],
      },
    ];
  },
};

export default nextConfig;
