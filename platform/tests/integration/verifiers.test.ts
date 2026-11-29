import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { openApiDocument } from '@/server/api/openapi';
import { api, personWithToken } from './api-client';
import { standIn } from '../../scripts/stand-in';
import { sql } from 'drizzle-orm';
import { closePool, db, resetDatabase } from './helpers';

/**
 * Verifiers over the API: what an admin registers once per verifier image (the
 * Lean verifier, F-004), and what everybody can read.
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
    folder: 'verifiers/lean',
    image:
      'ghcr.io/theproofnetwork/lean-verifier@sha256:678de89ef1d877071f5b01fc7744c9925061876be37d0fff6926f0c3a7a6f71d',
  },
  manifest: standIn,
};

describe('verifiers', () => {
  it('are registered by admins only, and read by everybody', async () => {
    const trader = await personWithToken('trader');
    const refused = await api('POST', '/verifiers', { token: trader.token, body: lean });
    expect(refused.status).toBe(403);

    const admin = await personWithToken('admin', ['read', 'trade', 'admin']);
    const created = await api('POST', '/verifiers', { token: admin.token, body: lean });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ slug: 'lean', locator: lean.locator, state: 'preparing' });

    const again = await api('POST', '/verifiers', { token: admin.token, body: { ...lean, slug: 'lean-2' } });
    expect(again.status).toBe(409);

    const list = await api('GET', '/verifiers');
    expect(list.status).toBe(200);
    expect(list.body.items.map((v: { slug: string }) => v.slug)).toEqual(['lean']);
    const one = await api('GET', '/verifiers/lean');
    expect(one.body.id).toBe(created.body.id);
    expect((await api('GET', '/verifiers/nope')).status).toBe(404);
  });

  it('I77-AC9: are official only when an admin says the platform checks and maintains them', async () => {
    const admin = await personWithToken('admin', ['read', 'trade', 'admin']);
    // Where it comes from doesn't make it official: this one is from the platform's own repository.
    const plain = await api('POST', '/verifiers', { token: admin.token, body: lean });
    expect(plain.body.official).toBe(false);
    const other = {
      ...lean,
      slug: 'lean-official',
      locator: { ...lean.locator, git: { ...lean.locator.git, commit: '2'.repeat(40) } },
      official: true,
    };
    const official = await api('POST', '/verifiers', { token: admin.token, body: other });
    expect(official.status).toBe(201);
    expect(official.body.official).toBe(true);
    expect((await api('GET', '/verifiers/lean-official')).body.official).toBe(true);

    // Anyone else may register verifiers only once VERIFIER_AUTHORS allows it, and never an official one.
    const before = process.env.VERIFIER_AUTHORS;
    process.env.VERIFIER_AUTHORS = 'everyone';
    try {
      const author = await personWithToken('author');
      const third = {
        ...lean,
        slug: 'lean-third',
        locator: { ...lean.locator, git: { ...lean.locator.git, commit: '3'.repeat(40) } },
      };
      const refused = await api('POST', '/verifiers', { token: author.token, body: { ...third, official: true } });
      expect(refused.status).toBe(403);
      const plainToo = await api('POST', '/verifiers', { token: author.token, body: third });
      expect(plainToo.status).toBe(201);
      expect(plainToo.body.official).toBe(false);
    } finally {
      if (before === undefined) delete process.env.VERIFIER_AUTHORS;
      else process.env.VERIFIER_AUTHORS = before;
    }
  });

  it('I77-AC9: an admin marks a verifier official afterwards; names can’t draw a tick', async () => {
    const admin = await personWithToken('admin', ['read', 'trade', 'admin']);
    const trader = await personWithToken('trader');
    const created = await api('POST', '/verifiers', { token: admin.token, body: lean });
    expect(created.body.official).toBe(false);
    const at = `/verifiers/${created.body.id}/official`;
    expect((await api('PUT', at, { token: trader.token, body: { official: true } })).status).toBe(403);
    const marked = await api('PUT', at, { token: admin.token, body: { official: true } });
    expect(marked.status).toBe(200);
    expect(marked.body.official).toBe(true);
    expect((await api('PUT', at, { token: admin.token, body: { official: false } })).body.official).toBe(false);
    // Each change is an event, by whom (#78's review).
    await new Promise((r) => setTimeout(r, 200));
    const logged = await db.execute<{ n: number }>(
      sql`select count(*)::int as n from events where kind = 'verifier.official' and account_id = ${admin.account.id}`,
    );
    expect(logged.rows[0].n).toBe(2);

    const ticked = await api('POST', '/verifiers', {
      token: admin.token,
      body: { ...lean, slug: 'ticked', name: 'Lean 4 ✔ + Mathlib' },
    });
    expect(ticked.status).toBe(400);
  });

  it('need a manifest', async () => {
    const admin = await personWithToken('admin', ['read', 'trade', 'admin']);
    const res = await api('POST', '/verifiers', { token: admin.token, body: { ...lean, manifest: undefined } });
    expect(res.status).toBe(400);
  });

  it('refuse an image pinned by tag', async () => {
    const admin = await personWithToken('admin', ['read', 'trade', 'admin']);
    const res = await api('POST', '/verifiers', {
      token: admin.token,
      body: { ...lean, locator: { ...lean.locator, image: 'ghcr.io/theproofnetwork/lean-verifier:latest' } },
    });
    expect(res.status).toBe(400);
  });

  it('are in the OpenAPI document', () => {
    const doc = openApiDocument();
    expect(doc.paths?.['/verifiers']?.get).toBeTruthy();
    expect(doc.paths?.['/verifiers']?.post).toBeTruthy();
    expect(doc.paths?.['/verifiers/{id}']?.get).toBeTruthy();
  });
});
