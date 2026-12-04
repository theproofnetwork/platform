/**
 * Issue #361: the link previews of the rankings and of an institution, drawn over real reads against Postgres. The
 * drawing itself, and its addresses, are in `tests/unit/ranking-images.test.ts` and `tests/unit/institution-share.test.ts`.
 */
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

// No network for the fonts: the renderer's own are drawn.
vi.mock('@/server/og', async (original) => ({
  ...(await original<typeof import('@/server/og')>()),
  previewFonts: async () => undefined,
}));

import { GET as institutionImage } from '@/app/institutions/[name]/image/route';
import { GET as institutionsImage } from '@/app/institutions/image/route';
import { GET as rankingImage } from '@/app/ranking/image/route';
import { accounts } from '@/db/schema';
import { resolve } from '@/server/engine';
import { api, personWithToken } from './api-client';
import { closePool, db, makeMarket, resetDatabase } from './helpers';

beforeEach(async () => {
  await resetDatabase();
}, 60_000);

afterAll(closePool);

type Person = Awaited<ReturnType<typeof personWithToken>>;

async function at(p: Person, institution: string) {
  await db.update(accounts).set({ institution }).where(eq(accounts.id, p.account.id));
}

async function buy(p: Person, marketId: string, outcome: 'yes' | 'no', sharesMicro: string) {
  const res = await api('POST', `/markets/${marketId}/orders`, {
    token: p.token,
    body: { outcome, sharesMicro, maxCostMicro: '1000000000' },
  });
  expect(res.status).toBe(201);
}

/** Two institutions with two traders each, who traded on a market that resolved NO. */
async function field() {
  const people = [
    ['ada', 'ETH Zurich'],
    ['bob', 'ETH Zurich'],
    ['eve', 'Example University'],
    ['fay', 'Example University'],
  ] as const;
  const made: Record<string, Person> = {};
  for (const [handle, institution] of people) {
    made[handle] = await personWithToken(handle);
    await at(made[handle], institution);
  }
  const m = await makeMarket(made.fay.account.id, 'won', 'Won one');
  await buy(made.ada, m.marketId, 'no', '9000000');
  await buy(made.bob, m.marketId, 'yes', '5000000');
  await buy(made.eve, m.marketId, 'no', '2000000');
  await resolve(m.marketId, 'no', null, db);
}

const get = (path: string) => new Request(`http://test.local${path}`);

/** A PNG of 1200 by 630, from its header. */
async function expectPng(res: Response) {
  expect(res.status).toBe(200);
  expect(res.headers.get('content-type')).toBe('image/png');
  const png = new Uint8Array(await res.arrayBuffer());
  expect([...png.slice(1, 4)].map((b) => String.fromCharCode(b)).join('')).toBe('PNG');
  const view = new DataView(png.buffer);
  expect([view.getUint32(16), view.getUint32(20)]).toEqual([1200, 630]);
}

describe('the previews of the rankings (#361)', () => {
  it('F-361-AC4: the traders’ ranking is drawn for each order and for one board, and a board that is not shown is a 404', async () => {
    await field();
    for (const q of ['', '?sort=realised', '?sort=proofs&order=asc', '?institution=ETH%20Zurich']) {
      await expectPng(await rankingImage(get(`/ranking/image${q}`)));
    }
    expect((await rankingImage(get('/ranking/image?institution=Nowhere'))).status).toBe(404);
  });

  it('F-361-AC4: the institutions’ ranking is drawn for each order, and with nothing to rank yet', async () => {
    for (const q of ['', '?sort=total', '?sort=proofs&order=asc']) {
      await expectPng(await institutionsImage(get(`/institutions/image${q}`)));
    }
    await field();
    for (const q of ['', '?sort=total', '?sort=proofs&order=asc']) {
      await expectPng(await institutionsImage(get(`/institutions/image${q}`)));
    }
  });

  it('F-361-AC3: an institution’s image is drawn; one the ranking does not show is a 404, as an unknown one', async () => {
    await field();
    const ctx = (name: string) => ({ params: Promise.resolve({ name }) });
    for (const name of ['ETH%20Zurich', 'Example%20University']) {
      await expectPng(await institutionImage(get(`/institutions/${name}/image`), ctx(name)));
    }
    const lone = await personWithToken('lone');
    await at(lone, 'Secret Lab');
    await db.update(accounts).set({ showInstitution: false }).where(eq(accounts.id, lone.account.id));
    const hidden = await institutionImage(get('/institutions/Secret%20Lab/image'), ctx('Secret%20Lab'));
    const unknown = await institutionImage(get('/institutions/Nowhere/image'), ctx('Nowhere'));
    expect(hidden.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(await hidden.text()).toBe(await unknown.text());
  });
});
