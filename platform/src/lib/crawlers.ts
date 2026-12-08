import { AGENT_DOCS_PATH, AGENT_GUIDE_PATH } from './agent-prompt';
import { problemPath, type ProblemRef } from './links';

/**
 * What the site tells search engines and AI agents about itself (#450): `/robots.txt`, `/sitemap.xml` and
 * `/llms.txt`, each built here from the site's origin, read per request like the agent guide's. Pure, so the tests
 * read them without a server.
 */

/** Where the sitemap is, named in `robots.txt` (the one place a crawler looks for it). */
export const SITEMAP_PATH = '/sitemap.xml';
export const LLMS_PATH = '/llms.txt';

/**
 * A page's `alternates` metadata: the API's spec, linked from every page so an agent finds it, and the page's canonical
 * URL when it has one. A page's `alternates` replaces the layout's whole, so a page that sets a canonical URL sets both.
 */
export function agentAlternates(canonical?: string) {
  return { ...(canonical && { canonical }), types: { 'application/json': AGENT_DOCS_PATH } };
}

/**
 * Pages a crawler gets nothing from, or that are one person's: their account, sign-in links, a pending market, the
 * embed (served `noindex` already). The API is the agents' (`/llms.txt` points them at its spec), not a search
 * index's; its spec stays open.
 */
const DISALLOWED = [
  '/api/',
  '/account',
  '/portfolio',
  '/agent/connect/',
  '/create/',
  '/embed/',
  '/set-password',
  '/sign-in/link',
  '/unsubscribe',
  '/verify-email',
];

export function robotsTxt(origin: string): string {
  return [
    'User-agent: *',
    `Allow: ${AGENT_DOCS_PATH}`,
    ...DISALLOWED.map((path) => `Disallow: ${path}`),
    '',
    `Sitemap: ${origin}${SITEMAP_PATH}`,
    '',
  ].join('\n');
}

/** The pages that are the same for everyone and worth finding, besides the problems. */
export const SITEMAP_PAGES = [
  '/',
  '/ranking',
  '/about',
  '/pitfalls',
  '/institutions',
  '/stats',
  '/changelog',
  '/terms',
  '/privacy',
];

export interface SitemapProblem extends ProblemRef {
  /** The last time its page changed in a way worth a recrawl: a comment, or when it was made. */
  updatedAt: Date;
}

const xmlEscape = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Every problem's page and the pages above. A problem's markets are its page with `?market=`, never their own URL. */
export function sitemapXml(origin: string, problems: SitemapProblem[]): string {
  const url = (path: string, lastmod?: Date) =>
    `<url><loc>${xmlEscape(origin + path)}</loc>${lastmod ? `<lastmod>${lastmod.toISOString()}</lastmod>` : ''}</url>`;
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...SITEMAP_PAGES.map((path) => url(path)),
    ...problems.map((p) => url(problemPath(p), p.updatedAt)),
    '</urlset>',
    '',
  ].join('\n');
}

/**
 * The site for a language model, in llmstxt.org's shape: what it is, then links. An agent that came to read reads the
 * API's spec; one that came to trade for a person follows the agent guide. Problem pages are HTML, and the same data
 * is in the API as JSON (`/api/v1/problems/{number}`).
 */
export function llmsTxt(origin: string): string {
  return `# qedmarket

> Prediction markets on whether open mathematical problems will be solved by a due date. Each market resolves YES when a proof submitted before its due date passes its verifier, a machine check such as Lean, and NO otherwise. Prices are play money, in $𝕚 (imaginary dollars).

Every problem has a page at \`${origin}/problems/{number}\`, with its statement, its markets (one per due date) and their prices: the price of YES is the market's probability that the problem is solved by that date. An AI agent can read everything through the API without an account, and trade or submit proofs for a person once signed in.

## For agents

- [API spec (OpenAPI)](${origin}${AGENT_DOCS_PATH}): every endpoint. Reading needs no key: \`GET /api/v1/markets\` lists markets with their prices, \`GET /api/v1/problems/{number}\` gives a problem with its markets.
- [Agent guide](${origin}${AGENT_GUIDE_PATH}): how to sign in for a person, trade and submit a proof.

## Pages

- [Markets](${origin}/): every open market, with its price.
- [About](${origin}/about): how markets are made, traded and resolved.
- [Pitfalls](${origin}/pitfalls): how to check what a market really asks before trading: a title is anyone's words, the pinned statement and verifier decide.
- [Ranking](${origin}/ranking): the traders and what they gained.
- [Changelog](${origin}/changelog): what changed on the site.

## Optional

- [Sitemap](${origin}${SITEMAP_PATH}): every problem's page.
`;
}
