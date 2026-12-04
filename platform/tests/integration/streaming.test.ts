/**
 * #289: pages show their frame at once and stream their content in. What React sends before any boundary resolves
 * (`renderToStaticMarkup`, which never waits on one) is the frame with its placeholders; `prerender` waits for every
 * boundary, as a browser ends up with the page.
 */
import { eq } from 'drizzle-orm';
import { renderToStaticMarkup } from 'react-dom/server';
import { prerender } from 'react-dom/static';
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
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
// The cookies the request carries, as a test sets them: none unless it says otherwise.
const jar = vi.hoisted(() => ({ values: {} as Record<string, string> }));
vi.mock('next/headers', () => ({
  headers: async () => new Headers(),
  cookies: async () => ({
    get: (name: string) => (name in jar.values ? { name, value: jar.values[name] } : undefined),
    getAll: () => [],
  }),
}));
// The root layout waits for the request before it renders; there is none here.
vi.mock('next/server', async (original) => ({
  ...(await original<typeof import('next/server')>()),
  connection: async () => {},
}));
// The root layout imports the site's stylesheets, which the tests can't load and need not.
vi.mock('@/app/globals.css', () => ({}));
vi.mock('katex/dist/katex.min.css', () => ({}));
// Onboarding imports its stylesheet, which the tests can't load; it plays no part here.
vi.mock('@/components/GettingStarted', () => ({ GettingStarted: () => null, OnboardingStrip: () => null }));
// The viewer, as a test sets it: signed out unless it says otherwise.
const viewer = vi.hoisted(() => ({ current: null as unknown }));
vi.mock('@/server/auth', async (original) => ({
  ...(await original<typeof import('@/server/auth')>()),
  viewerFromHeaders: async () => viewer.current,
}));

import RootLayout from '@/app/layout';
import Dashboard from '@/app/page';
import AccountPage from '@/app/account/page';
import CreatePage from '@/app/create/page';
import { GET as moreMarkets } from '@/app/markets/more/route';
import RankingPage from '@/app/ranking/page';
import SubmitPicker from '@/app/submit/page';
import ProfilePage from '@/app/u/[handle]/page';
import { homeQuery, mainListFilter, PAGE } from '@/server/home-list';
import { listMarkets } from '@/server/views';
import ProblemPage from '@/app/problems/[slug]/page';
import { Navbar } from '@/components/Navbar';
import { accounts, problems } from '@/db/schema';
import { closedCookieValue, STATS_BANNER_COOKIE } from '@/lib/stats-banner';
import { resetSiteStatsCache } from '@/server/site-stats';
import { closePool, db, makeMarket, makeTrader, resetDatabase, STARTING_MICRO } from './helpers';

const LOADING = 'aria-label="Loading"';

/**
 * What goes out before any read finishes. A page that is itself async (it awaits only its parameters and cookies) is
 * resolved first; inside it, every async component suspends and shows its boundary's placeholder.
 */
async function frame(node: ReactNode): Promise<string> {
  while (isValidElement(node) && typeof node.type === 'function' && node.type.constructor.name === 'AsyncFunction') {
    const el = node as ReactElement<object>;
    node = await (el.type as (props: object) => Promise<ReactNode>)(el.props);
  }
  return renderToStaticMarkup(node);
}

/** Everything the page streams, once every boundary has resolved. */
async function streamed(node: ReactNode): Promise<string> {
  const { prelude } = await prerender(node);
  return new Response(prelude).text();
}

beforeEach(async () => {
  viewer.current = null;
  jar.values = {};
  resetSiteStatsCache();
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
    const home = await frame(await Dashboard({ searchParams: Promise.resolve({}) }));
    expect(home).toContain(LOADING);
    // What needs no read is there at once: the headline and the search. The filter bar reads the tags, so it comes
    // in behind a placeholder of its size (#336).
    expect(home).toContain('Search markets');
    expect(home).not.toContain(problem.title);
    expect(home).not.toContain('Filter by');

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
    // The filter bar, with the order the list starts with.
    expect(home).toContain('Filter by');
    expect(home).toContain('Order by');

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

  it('I289-AC4: every page that reads the database sends what needs no read before its reads finish', async () => {
    const problem = await aProblem();
    const none = Promise.resolve({});

    // The header's tabs: each page's heading (and on Submit, its search) with a placeholder for the rest.
    const ranking = await frame(await RankingPage({ searchParams: none }));
    expect(ranking).toContain('Ranking');
    expect(ranking).toContain(LOADING);
    expect(ranking).not.toContain('@creator');

    const submit = await frame(await SubmitPicker({ searchParams: none }));
    expect(submit).toContain('Submit a proof');
    expect(submit).toContain('Search problems');
    expect(submit).toContain(LOADING);
    expect(submit).not.toContain(problem.title);

    const create = await frame(await CreatePage({ searchParams: none }));
    expect(create).toContain('Open a market');
    expect(create).toContain(LOADING);

    // A profile: who it is once found (that lookup decides a 404), then its positions and comments stream in.
    const profile = await frame(
      await ProfilePage({ params: Promise.resolve({ handle: 'creator' }), searchParams: none }),
    );
    expect(profile).toContain('@creator');
    expect(profile).toContain('Comments');
    expect(profile).toContain(LOADING);

    // A page for the signed in, without a session cookie: to sign in at once, a real redirect with no read.
    await expect(AccountPage()).rejects.toThrow('redirect /sign-in?next=%2Faccount');
  });

  it('I289-AC5: scrolling the home page fetches only the next page of the list, not the rows already shown', async () => {
    const creator = await makeTrader('scroller', STARTING_MICRO * 100n);
    for (let i = 0; i < PAGE + 3; i++) await makeMarket(creator.id, `scroll-${i}`, `Scroll problem ${i}`);
    const { filter } = await mainListFilter(homeQuery({}), undefined, true, new Headers());
    const first = await listMarkets({ ...filter, summary: true, limit: PAGE });
    expect(first.nextCursor).toBeTruthy();

    const res = await moreMarkets(
      new Request(`http://test/markets/more?${new URLSearchParams({ cursor: first.nextCursor! })}`),
    );
    expect(res.headers.get('cache-control')).toBe('no-store');
    const page = (await res.json()) as { items: { id: string; card: unknown }[]; nextCursor: string | null };
    expect(page.items).toHaveLength(3);
    const shown = new Set(first.items.map((m) => m.id));
    expect(page.items.every((r) => !shown.has(r.id) && r.card)).toBe(true);
    expect(page.nextCursor).toBeNull();

    // Without a cursor there is no next page to send.
    const empty = await (await moreMarkets(new Request('http://test/markets/more'))).json();
    expect(empty).toEqual({ items: [], nextCursor: null });
  });
});

describe('#372: the bar with the site numbers follows the frame', () => {
  const BAR = 'aria-label="The site in numbers"';

  /** Enough accounts for the total to reach its floor (25), so there is something to say. */
  async function aSiteWorthShowing() {
    for (let i = 0; i < 25; i++) await makeTrader(`member-${i}`);
  }

  const page = async () => RootLayout({ children: createElement('main', null, 'The page') });
  const plain = (html: string) => html.replaceAll('<!-- -->', '');

  it('I372-AC1: the frame goes out without the bar and without room for it; the bar follows, above the header', async () => {
    await aSiteWorthShowing();
    const layout = await page();
    const first = renderToStaticMarkup(layout);
    expect(first).toContain('The page');
    expect(first).toContain('aria-label="qedmarket home"');
    expect(first).not.toContain(BAR);
    expect(first).not.toContain('accounts in total');

    const loaded = plain(await streamed(layout));
    expect(loaded).toContain(BAR);
    expect(loaded).toContain('25 accounts in total');
    // At the very top, before the header, with a way to close it.
    expect(loaded.indexOf(BAR)).toBeLessThan(loaded.indexOf('aria-label="qedmarket home"'));
    expect(loaded).toContain('aria-label="Close this bar for a week"');
    // Counts of nothing are not said.
    expect(loaded).not.toMatch(/(^|[^0-9,])0 (new accounts|traders|proofs|problems)/);
  });

  it('I372-AC2: no bar at all when no number reaches a floor', async () => {
    await makeTrader('lonely');
    const loaded = plain(await streamed(await page()));
    expect(loaded).toContain('The page');
    expect(loaded).not.toContain(BAR);
  });

  it('I372-AC3: a bar closed within the week is not rendered, and the numbers are not even counted', async () => {
    await aSiteWorthShowing();
    jar.values[STATS_BANNER_COOKIE] = '1';
    const loaded = plain(await streamed(await page()));
    expect(loaded).toContain('The page');
    expect(loaded).not.toContain(BAR);
    expect(loaded).not.toContain('accounts in total');
  });

  it('I372-AC21: the bar links to all the numbers; a bar closed a week ago stays closed for the same facts, not for new ones', async () => {
    await aSiteWorthShowing();
    const loaded = plain(await streamed(await page()));
    expect(loaded).toContain('href="/stats"');

    const week = 7 * 86_400_000;
    // Closed 8 days ago while showing what it shows now (25 new accounts in a week, 25 in total): nothing is new.
    const shown = ['newAccounts-7d', 'accounts-all'];
    jar.values[STATS_BANNER_COOKIE] = closedCookieValue(Date.now() - week - 86_400_000, shown);
    expect(plain(await streamed(await page()))).not.toContain(BAR);
    // Closed 8 days ago while showing something else: what it shows now is new, so it returns.
    jar.values[STATS_BANNER_COOKIE] = closedCookieValue(Date.now() - week - 86_400_000, ['volume-7d']);
    expect(plain(await streamed(await page()))).toContain(BAR);
    // Closed a day ago, whatever it showed: closed.
    jar.values[STATS_BANNER_COOKIE] = closedCookieValue(Date.now() - 86_400_000, ['volume-7d']);
    expect(plain(await streamed(await page()))).not.toContain(BAR);
    // Closed 31 days ago: forgotten.
    jar.values[STATS_BANNER_COOKIE] = closedCookieValue(Date.now() - 31 * 86_400_000, shown);
    expect(plain(await streamed(await page()))).toContain(BAR);
  });
});
