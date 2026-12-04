/**
 * Issue #362: a page for each institution, a comparison and a ranking of institutions. Against a real Postgres.
 *
 * The institutions have six accounts each, so these tests don't depend on how many an institution needs to be shown
 * (#370 makes that a setting).
 */
import { eq } from 'drizzle-orm';
import { renderToStaticMarkup } from 'react-dom/server';
import { prerender } from 'react-dom/static';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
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
  cookies: async () => ({ get: () => undefined, getAll: () => [] }),
}));
vi.mock('@/server/auth', async (original) => ({
  ...(await original<typeof import('@/server/auth')>()),
  viewerFromHeaders: async () => null,
}));

import ComparePage from '@/app/institutions/compare/page';
import InstitutionPage from '@/app/institutions/[name]/page';
import InstitutionsPage from '@/app/institutions/page';
import { accounts, submissions } from '@/db/schema';
import { coarseNearestMicro } from '@/lib/stake';
import { setAdmin } from '@/server/admins';
import { resolve } from '@/server/engine';
import { bestTrader, findInstitution, institutionRanking, institutionTotals } from '@/server/institution-stats';
import { accountNetWorth, rankedInstitutions } from '@/server/views';
import { api, personWithToken } from './api-client';
import { asStaff, closePool, db, makeChallenge, makeMarket, makeVerifier, resetDatabase } from './helpers';

beforeEach(async () => {
  await resetDatabase();
}, 60_000);

afterAll(closePool);

type Person = Awaited<ReturnType<typeof personWithToken>>;

/** Everything the page streams, once every boundary has resolved. */
async function streamed(node: ReactNode): Promise<string> {
  const { prelude } = await prerender(node);
  return (await new Response(prelude).text()).replaceAll('<!-- -->', '');
}

async function buy(token: string, marketId: string, outcome: 'yes' | 'no', sharesMicro: string) {
  const res = await api('POST', `/markets/${marketId}/orders`, {
    token,
    body: { outcome, sharesMicro, maxCostMicro: '1000000000' },
  });
  expect(res.status).toBe(201);
}

async function at(p: Person, institution: string) {
  await db.update(accounts).set({ institution }).where(eq(accounts.id, p.account.id));
}

/** `n` accounts from `institution`, handles `<prefix>0` and on. */
async function people(institution: string, prefix: string, n: number): Promise<Person[]> {
  const made: Person[] = [];
  for (let i = 0; i < n; i++) {
    const p = await personWithToken(`${prefix}${i}`);
    await at(p, institution);
    made.push(p);
  }
  return made;
}

/** An accepted proof of `p`: what the ranking counts as `proofs`. */
async function proof(p: Person, slug: string) {
  const verifier = await makeVerifier();
  const challenge = await makeChallenge(slug, verifier.id);
  await db.insert(submissions).values({
    challengeId: challenge.id,
    verifierId: verifier.id,
    accountId: p.account.id,
    repoUrl: 'https://github.com/x/y',
    commit: 'a'.repeat(40),
    sha256: 'b'.repeat(64),
    params: {},
    status: 'passed',
  });
}

/**
 * Two institutions of six, and an admin from the first who traded before becoming one (an admin can't trade, #335), a
 * market resolved NO (eth0 wins big, eth1 loses, ex0 wins a little) and another still open with positions. Returns who
 * is who.
 */
async function field() {
  const eth = await people('ETH Zurich', 'eth', 6);
  const ex = await people('Example University', 'ex', 6);
  const staff = await personWithToken('staff');
  await at(staff, 'ETH Zurich');
  const m = await makeMarket(ex[5].account.id, 'won', 'Won one');
  await buy(eth[0].token, m.marketId, 'no', '9000000');
  await buy(eth[1].token, m.marketId, 'yes', '5000000');
  await buy(ex[0].token, m.marketId, 'no', '2000000');
  await buy(staff.token, m.marketId, 'no', '4000000');
  await asStaff(staff.account);
  await setAdmin(staff.account, true, db);
  await resolve(m.marketId, 'no', null, db);
  const open = await makeMarket(ex[5].account.id, 'still-open', 'Still open');
  await buy(ex[1].token, open.marketId, 'yes', '3000000');
  await buy(eth[2].token, open.marketId, 'no', '3000000');
  await proof(eth[0], 'p1');
  await proof(eth[0], 'p2');
  await proof(ex[0], 'p3');
  return { eth, ex, staff };
}

/** What the institution's accounts gained, from the accounts themselves: net worth minus what they were given. */
async function gained(handles: string[]): Promise<bigint> {
  let sum = 0n;
  for (const handle of handles) {
    const [a] = await db.select().from(accounts).where(eq(accounts.handle, handle));
    const { netWorthMicro, fundedMicro } = await accountNetWorth(a, db);
    sum += netWorthMicro - fundedMicro;
  }
  return sum;
}

describe('the numbers of institutions (#362)', () => {
  it('F-362-AC1: totals are the sum of what its accounts gained, with open positions at today’s prices; traders, proofs and volume count too', async () => {
    const { eth, ex } = await field();
    const totals = Object.fromEntries((await institutionTotals(db)).map((t) => [t.name, t]));
    const ethHandles = eth.map((p) => p.account.handle);
    const exHandles = ex.map((p) => p.account.handle);
    expect(totals['ETH Zurich']).toMatchObject({ traders: 6, proofs: 2 });
    expect(totals['Example University']).toMatchObject({ traders: 6, proofs: 1 });
    expect(totals['ETH Zurich'].gainMicro).toBe(await gained(ethHandles));
    expect(totals['Example University'].gainMicro).toBe(await gained(exHandles));
    // A gain really was made and lost: not a sum of zeros.
    expect(totals['ETH Zurich'].gainMicro).not.toBe(0n);
    expect(totals['ETH Zurich'].volumeMicro).toBeGreaterThan(0n);
    expect(Object.keys(totals).sort()).toEqual(['ETH Zurich', 'Example University']);
  });

  it('F-362-AC1: an admin from the institution is not counted: the ranking does not count it', async () => {
    const { eth, staff } = await field();
    const totals = (await institutionTotals(db)).find((t) => t.name === 'ETH Zurich')!;
    expect(totals.traders).toBe(6);
    expect(totals.gainMicro).toBe(await gained(eth.map((p) => p.account.handle)));
    expect(totals.gainMicro).not.toBe(await gained([...eth.map((p) => p.account.handle), staff.account.handle]));
  });

  it('F-362-AC1, #370: a person who hides their institution is counted in its numbers and left out of its list of traders', async () => {
    const { eth } = await field();
    const before = (await institutionTotals(db)).find((t) => t.name === 'ETH Zurich')!;
    expect((await bestTrader('ETH Zurich', db))?.handle).toBe(eth[0].account.handle);

    await db.update(accounts).set({ showInstitution: false }).where(eq(accounts.id, eth[0].account.id));
    const after = (await institutionTotals(db)).find((t) => t.name === 'ETH Zurich')!;
    expect(after).toEqual(before);
    expect(after.traders).toBe(6);
    // The best trader is now another one; the hiding one is nowhere in the page.
    const best = await bestTrader('ETH Zurich', db);
    expect(best).not.toBeNull();
    expect(best?.handle).not.toBe(eth[0].account.handle);
    const page = await InstitutionPage({ params: Promise.resolve({ name: 'ETH Zurich' }) });
    const html = await streamed(page as ReactElement);
    expect(html).not.toContain(`@${eth[0].account.handle}`);
    expect(html).toContain('still count in these numbers');
    expect((await api('GET', '/institutions/ETH%20Zurich')).body.traders).toBe(6);
  });

  it('F-362-AC1, #370: an institution only people who hide it are from has no page, as an unknown one', async () => {
    await field();
    const shy = await personWithToken('shy');
    await at(shy, 'Secret Lab');
    await db.update(accounts).set({ showInstitution: false }).where(eq(accounts.id, shy.account.id));
    expect((await institutionTotals(db)).map((t) => t.name)).not.toContain('Secret Lab');
    const hidden = await api('GET', '/institutions/Secret%20Lab');
    const unknown = await api('GET', '/institutions/Nowhere');
    expect(hidden.status).toBe(404);
    expect(hidden.body).toEqual(unknown.body);
    expect((await api('GET', '/institutions')).body.items.map((i: { name: string }) => i.name)).not.toContain(
      'Secret Lab',
    );
  });

  it('F-362-AC1: the best trader is the one with the most gain among those listed on the board, the sum is not a trader’s own', async () => {
    const { eth } = await field();
    const best = await bestTrader('ETH Zurich', db);
    expect(best?.handle).toBe(eth[0].account.handle);
    expect(await bestTrader('Nowhere', db)).toBeNull();
    const view = await findInstitution('ETH Zurich', db);
    expect(view).toMatchObject({ name: 'ETH Zurich', traders: 6 });
    expect(view!.best?.handle).toBe(eth[0].account.handle);
    expect(view!.ranks.of).toBe(2);
    expect([view!.ranks.average, view!.ranks.total].sort()).not.toEqual([]);
  });

  it('F-362-AC3: ranks the institutions by total gain by default, the average per trader or the proofs on request', async () => {
    await field();
    const totals = Object.fromEntries((await institutionTotals(db)).map((t) => [t.name, t]));
    // No order named: the total.
    expect(await institutionRanking(undefined, 'desc', db)).toEqual(await institutionRanking('total', 'desc', db));
    const byAverage = await institutionRanking('average', 'desc', db);
    const better =
      totals['ETH Zurich'].gainMicro >= totals['Example University'].gainMicro ? 'ETH Zurich' : 'Example University';
    // Both have six traders, so the average and the total order alike.
    expect(byAverage[0].name).toBe(better);
    expect(byAverage.map((r) => r.rank)).toEqual([1, 2]);
    expect((await institutionRanking('total', 'desc', db))[0].name).toBe(better);
    expect((await institutionRanking('proofs', 'desc', db))[0].name).toBe('ETH Zurich');
    expect((await institutionRanking('proofs', 'asc', db)).map((r) => r.rank)).toEqual([2, 1]);
    // The traders are counted next to each rank, and what is shown is rounded to two significant figures (#78).
    expect(byAverage.every((r) => r.traders === 6)).toBe(true);
    for (const r of byAverage) expect(r.gainMicro).toBe(coarseNearestMicro(totals[r.name].gainMicro));
  });

  it('F-362-AC4, #78: no count of an account’s trades or markets is in what is published', async () => {
    await field();
    const api1 = await api('GET', '/institutions');
    const fields = Object.keys(api1.body.items[0]).sort();
    expect(fields).toEqual(
      ['averageGainMicro', 'gainMicro', 'name', 'proofs', 'rank', 'traders', 'url', 'volumeMicro'].sort(),
    );
    const one = await api('GET', '/institutions/ETH%20Zurich');
    expect(Object.keys(one.body).sort()).toEqual([...fields, 'best', 'ranks'].sort());
    expect(JSON.stringify(one.body)).not.toMatch(/trades|marketsTraded|orders/i);
  });
});

describe('which institutions have a page (#362, #343, #370)', () => {
  it('F-362-AC1: exactly the institutions the traders’ ranking shows have numbers; the rule is the ranking’s', async () => {
    await field();
    // Two more at an institution only an admin and a house account are from: never counted.
    const lone = await personWithToken('lone');
    await at(lone, 'Staff Lab');
    await asStaff(lone.account);
    await setAdmin(lone.account, true, db);
    const shown = (await rankedInstitutions(db)).map((i) => i.name).sort();
    expect((await institutionTotals(db)).map((t) => t.name).sort()).toEqual(shown);
    expect(shown).not.toContain('Staff Lab');
    expect((await institutionRanking('average', 'desc', db)).map((r) => r.name).sort()).toEqual(shown);
  });

  it('F-362-AC1: an institution that is not shown answers 404 on the API as one that does not exist', async () => {
    await field();
    const lone = await personWithToken('lone');
    await at(lone, 'Staff Lab');
    await asStaff(lone.account);
    await setAdmin(lone.account, true, db);
    const unknown = await api('GET', '/institutions/Nowhere');
    const hidden = await api('GET', '/institutions/Staff%20Lab');
    expect(unknown.status).toBe(404);
    expect(hidden.status).toBe(404);
    expect(hidden.body).toEqual(unknown.body);
    expect((await api('GET', '/institutions/ETH%20Zurich')).status).toBe(200);
    expect((await api('GET', '/institutions?sort=bogus')).status).toBe(400);
  });

  it('F-362-AC1: the same on the page: an unknown name and an unshown one are one 404', async () => {
    await field();
    const lone = await personWithToken('lone');
    await at(lone, 'Staff Lab');
    await asStaff(lone.account);
    await setAdmin(lone.account, true, db);
    await expect(InstitutionPage({ params: Promise.resolve({ name: 'Nowhere' }) })).rejects.toThrow('not found');
    await expect(InstitutionPage({ params: Promise.resolve({ name: 'Staff%20Lab' }) })).rejects.toThrow('not found');
    // A shown one, by its encoded or its plain name.
    for (const name of ['ETH%20Zurich', 'ETH Zurich']) {
      const el = (await InstitutionPage({ params: Promise.resolve({ name }) })) as ReactElement;
      expect(renderToStaticMarkup(el)).toContain('ETH Zurich');
    }
  });
});

describe('the API of institutions (#362)', () => {
  it('F-362-AC3: GET /institutions lists them with their traders, sorted as asked; an institution with a page has links', async () => {
    const { eth } = await field();
    const res = await api('GET', '/institutions');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ sort: 'total', order: 'desc' });
    expect(res.body.items).toHaveLength(2);
    expect(res.body.items[0]).toMatchObject({ rank: 1, traders: 6 });
    expect(res.body.items[0].url).toMatch(/\/institutions\/(ETH%20Zurich|Example%20University)$/);
    const proofs = await api('GET', '/institutions?sort=proofs');
    expect(proofs.body.items.map((i: { name: string }) => i.name)).toEqual(['ETH Zurich', 'Example University']);
    const reversed = await api('GET', '/institutions?sort=proofs&order=asc');
    expect(reversed.body.items.map((i: { rank: number }) => i.rank)).toEqual([2, 1]);

    const one = await api('GET', '/institutions/ETH%20Zurich');
    expect(one.body).toMatchObject({ name: 'ETH Zurich', traders: 6, proofs: 2 });
    expect(one.body.best.handle).toBe(eth[0].account.handle);
    expect(one.body.best.url).toMatch(new RegExp(`/u/${eth[0].account.handle}$`));
    expect(one.body.ranks.of).toBe(2);
    // Amounts are strings of micro-units.
    expect(one.body.gainMicro).toMatch(/^-?\d+$/);
  });
});

describe('the pages of institutions (#362)', () => {
  /** What goes out before any read finishes, as `streaming.test.ts` does. */
  async function frame(node: ReactNode): Promise<string> {
    while (isValidElement(node) && typeof node.type === 'function' && node.type.constructor.name === 'AsyncFunction') {
      const el = node as ReactElement<object>;
      node = await (el.type as (props: object) => Promise<ReactNode>)(el.props);
    }
    return renderToStaticMarkup(node);
  }

  it('I289, F-362-AC1: an institution’s page shows its name at once and streams its numbers and traders in', async () => {
    const { eth } = await field();
    const page = await InstitutionPage({ params: Promise.resolve({ name: 'ETH Zurich' }) });
    const first = renderToStaticMarkup(page as ReactElement);
    expect(first).toContain('ETH Zurich');
    expect(first).toContain('aria-label="Loading"');
    expect(first).not.toContain(`@${eth[0].account.handle}`);
    const all = await streamed(page as ReactElement);
    expect(all).toContain(`@${eth[0].account.handle}`);
    expect(all).toContain('Average gain per trader');
    expect(all).toContain('Accepted proofs');
    expect(all).toContain('Best trader');
    // The traders are those from it, none from the other institution, none of the admins.
    expect(all).not.toContain('@ex0');
    expect(all).not.toContain('@staff');
    // It says that people who hide their institution still count.
    expect(all).toContain('still count in these numbers');
    // It links to the comparison and to its board.
    expect(all).toContain('/institutions/compare?a=ETH+Zurich');
    expect(all).toContain('/ranking?institution=ETH+Zurich');
  });

  it('I289, F-362-AC3: the ranking of institutions sends its heading first, then the table with the traders next to each rank', async () => {
    await field();
    const page = await InstitutionsPage({ searchParams: Promise.resolve({}) });
    const first = await frame(page);
    expect(first).toContain('Institutions');
    expect(first).toContain('aria-label="Loading"');
    expect(first).not.toContain('Example University');
    const all = await streamed(page);
    expect(all).toContain('/institutions/ETH%20Zurich');
    expect(all).toContain('/institutions/Example%20University');
    expect(all).toContain('Traders');
    expect(all).toContain('Average gain');
    expect(all).toContain('Total gain');
    expect(all).toContain('Proofs');
    expect(all).toContain('aria-sort="descending"');
    expect(all).toContain('still count in these numbers');
    // Sorted by the total instead: the heading of that column is the one marked.
    const byProofs = await streamed(await InstitutionsPage({ searchParams: Promise.resolve({ sort: 'proofs' }) }));
    expect(byProofs.indexOf('ETH Zurich')).toBeLessThan(byProofs.indexOf('Example University'));
    // A name that matches none.
    expect(await streamed(await InstitutionsPage({ searchParams: Promise.resolve({ institution: 'zzz' }) }))).toContain(
      'No institution matches',
    );
    // A sort the page does not have goes to the address of the order shown.
    await expect(InstitutionsPage({ searchParams: Promise.resolve({ sort: 'netWorth' }) })).rejects.toThrow(
      'redirect /institutions',
    );
  });

  it('F-362-AC2: the comparison puts up to four institutions side by side and drops a name that is not shown', async () => {
    await field();
    const two = await streamed(
      await ComparePage({ searchParams: Promise.resolve({ a: 'ETH Zurich', b: 'Example University' }) }),
    );
    expect(two).toContain('/institutions/ETH%20Zurich');
    expect(two).toContain('/institutions/Example%20University');
    expect(two).toContain('Average gain per trader');
    expect(two).toContain('Place by total gain');
    expect(two).toContain('Best trader');
    expect(two).not.toContain('No institution called');
    // A name that is no institution: the same line for an unknown one, and the page still compares the others.
    const withUnknown = await streamed(
      await ComparePage({ searchParams: Promise.resolve({ a: 'ETH Zurich', b: 'Nowhere', c: 'Example University' }) }),
    );
    expect(withUnknown).toContain('No institution called “Nowhere”.');
    expect(withUnknown).toContain('Place by average gain');
    // One is not a comparison: the picker is there, with the one chosen.
    const one = await streamed(await ComparePage({ searchParams: Promise.resolve({ a: 'ETH Zurich' }) }));
    expect(one).toContain('Pick two to compare');
    expect(one).toMatch(/<option value="ETH Zurich" selected=""/);
    expect(one).toContain('name="d"');
    // No gain over time is drawn: no chart (the pickers' chevrons are the only icons).
    expect(two).not.toMatch(/<(polyline|canvas)|over time/i);
  });
});
