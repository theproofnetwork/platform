/**
 * #289: pages show their frame at once and stream their content in. What React sends before any boundary resolves
 * (`renderToStaticMarkup`, which never waits on one) is the frame with its placeholders; `prerender` waits for every
 * boundary, as a browser ends up with the page.
 */
import { eq } from 'drizzle-orm';
import { renderToStaticMarkup } from 'react-dom/server';
import { prerender } from 'react-dom/static';
import type { ReactNode } from 'react';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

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
// Onboarding imports its stylesheet, which the tests can't load; it plays no part here.
vi.mock('@/components/GettingStarted', () => ({ GettingStarted: () => null, OnboardingStrip: () => null }));
// The viewer, as a test sets it: signed out unless it says otherwise.
const viewer = vi.hoisted(() => ({ current: null as unknown }));
vi.mock('@/server/auth', async (original) => ({
  ...(await original<typeof import('@/server/auth')>()),
  viewerFromHeaders: async () => viewer.current,
}));

import Dashboard from '@/app/page';
import ProblemPage from '@/app/problems/[slug]/page';
import { Navbar } from '@/components/Navbar';
import { accounts, problems } from '@/db/schema';
import { closePool, db, makeMarket, makeTrader, resetDatabase } from './helpers';

const LOADING = 'aria-label="Loading"';

/** Everything the page streams, once every boundary has resolved. */
async function streamed(node: ReactNode): Promise<string> {
  const { prelude } = await prerender(node);
  return new Response(prelude).text();
}

beforeEach(async () => {
  viewer.current = null;
  await resetDatabase();
}, 60_000);
afterAll(closePool);

async function aProblem() {
  const creator = await makeTrader('creator');
  const market = await makeMarket(creator.id, 'collatz-streaming', 'Collatz, streamed');
  const [problem] = await db.select().from(problems).where(eq(problems.id, market.problemId));
  return problem;
}

describe('#289: the page shows at once and fills in as it loads', () => {
  it('I289-AC1: the home page and the problem page send the header and a placeholder before their reads finish', async () => {
    const problem = await aProblem();
    const home = renderToStaticMarkup(await Dashboard({ searchParams: Promise.resolve({}) }));
    expect(home).toContain(LOADING);
    expect(home).not.toContain(problem.title);

    const page = renderToStaticMarkup(
      await ProblemPage({
        params: Promise.resolve({ slug: String(problem.number) }),
        searchParams: Promise.resolve({}),
      }),
    );
    expect(page).toContain(LOADING);
    expect(page).not.toContain('Submit proof');

    // The header is in the frame: the wordmark, with room for the rest.
    const header = renderToStaticMarkup(Navbar());
    expect(header).toContain('aria-label="qedmarket home"');
  });

  it('I289-AC2: once loaded, the pages render their content in place of the placeholders', async () => {
    const problem = await aProblem();
    const home = await streamed(await Dashboard({ searchParams: Promise.resolve({}) }));
    expect(home).toContain(problem.title);
    expect(home).toContain('Search markets');

    const page = await streamed(
      await ProblemPage({
        params: Promise.resolve({ slug: String(problem.number) }),
        searchParams: Promise.resolve({}),
      }),
    );
    expect(page).toContain(problem.title);
    expect(page).toContain('Submit proof');
  });

  it("I289-AC3: a signed-in viewer's net worth and handle arrive in the header beside the wordmark already shown", async () => {
    const trader = await makeTrader('streamer');
    const [account] = await db.select().from(accounts).where(eq(accounts.id, trader.id));
    viewer.current = { account, email: 'streamer@example.test', isAdmin: false, needsName: false };

    // Before the viewer is read: the wordmark and a spacer of the bar's height, nothing of the viewer's.
    const frame = renderToStaticMarkup(Navbar());
    expect(frame).toContain('aria-label="qedmarket home"');
    expect(frame).toContain('h-[30px]');
    expect(frame).not.toContain('streamer');

    // Then their handle and net worth, and the wordmark is still the one from the frame, not drawn again.
    // Without React's markers between adjacent texts (`@<!-- -->streamer`).
    const loaded = (await streamed(Navbar())).replaceAll('<!-- -->', '');
    expect(loaded).toContain('@streamer');
    expect(loaded).toContain('Your net worth');
    expect(loaded.split('aria-label="qedmarket home"')).toHaveLength(2);
  });
});
