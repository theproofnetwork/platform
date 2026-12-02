/**
 * #148: a challenge's page and its file explorer render fully with GitHub unreachable, and nothing is requested
 * from GitHub (github.com, raw.githubusercontent.com) while they are viewed: they show the platform's copy.
 */
import { eq } from 'drizzle-orm';
import { renderToStaticMarkup } from 'react-dom/server';
import { prerender } from 'react-dom/static';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push() {}, replace() {}, refresh() {}, prefetch() {} }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
  notFound: () => {
    throw new Error('not found');
  },
  redirect: (to: string) => {
    throw new Error(`redirect ${to}`);
  },
}));
vi.mock('next/headers', () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined }),
}));

import ProblemPage from '@/app/problems/[slug]/page';
import ProblemSourcePage from '@/app/problems/[slug]/source/[[...path]]/page';
import { challenges, markets, problems } from '@/db/schema';
import { closePool, db, makeMarket, makeTrader, resetDatabase } from './helpers';

const MODULE = 'namespace Challenges\n\n/-- Collatz. -/\ntheorem collatz : True := trivial\n\nend Challenges\n';

let requested: string[] = [];
beforeEach(async () => {
  requested = [];
  await resetDatabase();
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    requested.push(url);
    if (/github\.com|githubusercontent\.com/.test(url)) throw new TypeError('fetch failed: GitHub is unreachable');
    throw new TypeError(`fetch failed: ${url}`);
  });
}, 60_000);
afterEach(() => vi.unstubAllGlobals());
afterAll(closePool);

describe('#148: with GitHub unreachable', () => {
  it('I148: the problem page shows the statement from our copy and links our explorer, fetching nothing from GitHub', async () => {
    const creator = await makeTrader('creator');
    const m = await makeMarket(creator.id, 'collatz');
    await db.update(challenges).set({ source: MODULE, statement: null }).where(eq(challenges.id, m.challenge.id));
    const [market] = await db.select().from(markets).where(eq(markets.challengeId, m.challenge.id));
    const [problem] = await db.select().from(problems).where(eq(problems.id, market.problemId));
    const slug = String(problem.number);

    // The page streams its content in after a placeholder (#289): read it all, as a browser ends up with it.
    const { prelude } = await prerender(
      await ProblemPage({ params: Promise.resolve({ slug }), searchParams: Promise.resolve({}) }),
    );
    const page = await new Response(prelude).text();
    expect(page).toContain('theorem');
    expect(page).toContain('collatz');
    expect(page).toContain(`href="/problems/${slug}/source/Challenges.lean#L3"`);
    expect(page).toContain('→ view full source');

    const explorer = renderToStaticMarkup(
      await ProblemSourcePage({
        params: Promise.resolve({ slug, path: ['Challenges.lean'] }),
        searchParams: Promise.resolve({}),
      }),
    );
    expect(explorer).toContain('theorem collatz : True := trivial');
    expect(explorer).toContain('Only the module file is stored for this copy so far.');

    expect(requested.filter((u) => /github\.com|githubusercontent\.com/.test(u))).toEqual([]);
    expect(requested).toEqual([]);
  });
});
