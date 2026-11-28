import { renderToStaticMarkup } from 'react-dom/server';
import { sql } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import VerifierPage from '@/app/verifiers/[slug]/page';
import { verifiers } from '@/db/schema';
import { api, personWithToken } from './api-client';
import { standIn } from '../../scripts/stand-in';
import { closePool, db, makeMarket, makeTrader, resetDatabase } from './helpers';

/**
 * Issue #79: a verifier declares what it checks with (e.g. its Lean version)
 * when it is registered; the platform stores it with the verifier, never
 * changes it, returns it from the API and shows it on its page and card.
 */

beforeEach(async () => {
  await resetDatabase();
}, 60_000);

afterAll(closePool);

const lean = {
  name: 'Lean 4 + Mathlib',
  slug: 'lean',
  locator: {
    git: {
      repoUrl: 'https://github.com/theproofnetwork/proofexchange.org',
      commit: '1d7c3a8ac6b86e9a43fc929b56896e341f0515ee',
      sha256: 'f0d0ccfab26adb41b428143bc792673c81861907dbc7d6986ed14506d1e2ad69',
    },
    folder: 'verifiers/lean-v2',
    image:
      'ghcr.io/theproofnetwork/lean-verifier@sha256:678de89ef1d877071f5b01fc7744c9925061876be37d0fff6926f0c3a7a6f71d',
  },
  manifest: standIn,
};

const admin = () => personWithToken('admin', ['read', 'trade', 'admin']);

describe('I79: verifiers declare their versions at registration', () => {
  it('stores them with the verifier and returns them from GET /verifiers and GET /verifiers/{id}', async () => {
    const { token } = await admin();
    const versions = { lean: 'v4.34.0-rc2', comparator: '2312244' };
    const created = await api('POST', '/verifiers', { token, body: { ...lean, versions } });
    expect(created.status).toBe(201);
    expect(created.body.versions).toEqual(versions);

    const [row] = await db
      .select({ versions: verifiers.versions })
      .from(verifiers)
      .where(sql`${verifiers.id} = ${created.body.id}`);
    expect(row.versions).toEqual(versions);

    expect((await api('GET', '/verifiers/lean')).body.versions).toEqual(versions);
    expect((await api('GET', `/verifiers/${created.body.id}`)).body.versions).toEqual(versions);
    const list = await api('GET', '/verifiers');
    expect(list.body.items[0].versions).toEqual(versions);
  });

  it('are empty when none is declared, whatever the folder: nothing is made up for a Lean folder', async () => {
    const { token } = await admin();
    const created = await api('POST', '/verifiers', { token, body: { ...lean, official: true } });
    expect(created.status).toBe(201);
    expect(created.body.versions).toEqual({});
  });

  it('refuse anything but a few plain version strings', async () => {
    const { token } = await admin();
    const hostile: unknown[] = [
      { lean: '<script>alert(1)</script>' },
      { lean: 'v4.34.0 rc2' },
      { lean: 'v4.34.0\nOfficial: yes' },
      { lean: 'v4.34.0-rс2' }, // a Cyrillic с
      { lean: '' },
      { lean: 'v'.repeat(41) },
      { lean: 4 },
      { lean: { version: 'v4' } },
      { Lean: 'v4.34.0' },
      { '<b>lean</b>': 'v4.34.0' },
      { 'lean version': 'v4.34.0' },
      { ['l'.repeat(25)]: 'v4' },
      { a: '1', b: '1', c: '1', d: '1', e: '1', f: '1' },
      ['v4.34.0'],
      'v4.34.0',
      null,
    ];
    for (const versions of hostile) {
      const res = await api('POST', '/verifiers', { token, body: { ...lean, versions } });
      expect(res.status, JSON.stringify(versions)).toBe(400);
    }
    expect((await api('GET', '/verifiers')).body.items).toEqual([]);

    // `__proto__` is never a key: Zod drops it, so nothing is stored.
    const proto = JSON.parse('{"__proto__": {"lean": "v4.34.0"}}');
    const res = await api('POST', '/verifiers', { token, body: { ...lean, versions: proto } });
    expect(res.status).toBe(201);
    expect(res.body.versions).toEqual({});
    expect(({} as Record<string, unknown>).lean).toBeUndefined();
  });

  it('come with the verifier of every market, for its card', async () => {
    const trader = await makeTrader('maker');
    const market = await makeMarket(trader.id);
    await db
      .update(verifiers)
      .set({ versions: { lean: 'v4.21.0' } })
      .where(sql`${verifiers.id} = ${market.verifier.id}`);
    const res = await api('GET', `/markets/${market.marketId}`);
    expect(res.status).toBe(200);
    expect(res.body.verifier.versions).toEqual({ lean: 'v4.21.0' });
  });

  it('are shown on /verifiers/<slug>, and text that isn’t a plain version never is', async () => {
    const { token } = await admin();
    const created = await api('POST', '/verifiers', { token, body: { ...lean, versions: { lean: 'v4.34.0-rc2' } } });
    const page = async () =>
      renderToStaticMarkup(await VerifierPage({ params: Promise.resolve({ slug: created.body.slug }) }));
    const html = await page();
    expect(html).toContain('>Lean<');
    expect(html).toContain('>v4.34.0-rc2<');

    // A row written around the API (an old script, by hand) still shows only plain versions.
    await db
      .update(verifiers)
      .set({ versions: { lean: '<img src=x onerror=alert(1)>', mathlib: 'v4.21.0' } })
      .where(sql`${verifiers.id} = ${created.body.id}`);
    const after = await page();
    expect(after).not.toContain('onerror');
    expect(after).not.toContain('>Lean<');
    expect(after).toContain('>Mathlib<');
    expect((await api('GET', `/verifiers/${created.body.id}`)).body.versions).toEqual({ mathlib: 'v4.21.0' });
  });
});
