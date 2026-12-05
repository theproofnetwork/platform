import { readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { getDb } from '@/db';
import { markets } from '@/db/schema';
import { openApiDocument } from '@/server/api/openapi';
import { copySubmission } from '@/server/submissions';
import { api, personWithToken, ROUTE_FILES } from './api-client';
import { closePool, makeChallenge, makeVerifier, resetDatabase } from './helpers';

beforeEach(async () => {
  await resetDatabase();
}, 60_000);

afterAll(async () => {
  await closePool();
});

const hex = (char: string, length: number) => char.repeat(length);
const IN_30_DAYS = () => new Date(Date.now() + 30 * 86_400_000).toISOString();

describe('the API, as an agent uses it', () => {
  it('opens a market, quotes, trades, sells, submits, and reports positions and orders', async () => {
    const alice = await personWithToken('alice');
    const bob = await personWithToken('bob');
    await makeVerifier('lean');
    const challenge = await makeChallenge('two-plus-two');

    const created = await api('POST', '/markets', {
      token: alice.token,
      body: { challenge: challenge.slug, verifier: 'lean', dueAt: IN_30_DAYS() },
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ status: 'open', gifted: true });
    const id = created.body.id;

    const market = await api('GET', `/markets/${created.body.slug}`);
    expect(market.status).toBe(200);
    expect(market.body.outcomes.map((o: { price: number }) => o.price)).toEqual([0.5, 0.5]);

    const quote = await api('POST', `/markets/${id}/quote`, { body: { outcome: 'yes', sharesMicro: '20000000' } });
    expect(quote.status).toBe(200);
    expect(BigInt(quote.body.costMicro)).toBeGreaterThan(0n);

    const order = { outcome: 'yes', sharesMicro: '20000000', maxCostMicro: quote.body.costMicro, idempotencyKey: 'o1' };
    const fill = await api('POST', `/markets/${id}/orders`, { token: bob.token, body: order });
    expect(fill.status).toBe(201);
    expect(fill.body.costMicro).toBe(quote.body.costMicro);
    expect(fill.headers.get('x-ratelimit-limit')).toBeTruthy();

    const retry = await api('POST', `/markets/${id}/orders`, { token: bob.token, body: order });
    expect(retry.status).toBe(200);
    expect(retry.body.replayed).toBe(true);

    const positions = await api('GET', '/me/positions', { token: bob.token });
    expect(positions.body.items).toHaveLength(1);
    const [p] = positions.body.items;
    expect(p.sharesMicro).toBe('20000000');
    expect(BigInt(p.saleValueMicro)).toBeLessThanOrEqual(BigInt(p.markMicro) + 1n);

    const sell = await api('POST', `/markets/${id}/orders`, {
      token: bob.token,
      body: { outcome: 'yes', sharesMicro: '-30000000', maxCostMicro: '0' },
    });
    expect(sell.status).toBe(409);
    expect(sell.body.error.code).toBe('insufficient_shares');

    expect((await api('GET', '/me/orders', { token: bob.token })).body.items).toHaveLength(1);
    expect((await api('GET', `/markets/${id}/orders`)).body.items).toHaveLength(1);

    // No hash from the user: the platform snapshots the repository and computes it.
    const locator = {
      git: { repoUrl: 'https://github.com/example/solution', commit: hex('b', 40) },
      params: { module: 'Solution' },
    };
    const withHash = { ...locator, git: { ...locator.git, sha256: hex('2', 64) } };
    expect(
      (await api('POST', `/markets/${id}/submissions`, { token: bob.token, body: { locator: withHash } })).status,
    ).toBe(400);
    const sub = await api('POST', `/markets/${id}/submissions`, { token: bob.token, body: { locator } });
    expect(sub.status).toBe(201);
    // Always stored being copied (issue #144); the minute's `finishSnapshots` copies it.
    expect([sub.body.status, sub.body.snapshot]).toEqual(['snapshotting', null]);
    await copySubmission(sub.body.id);
    const copied = await api('GET', `/submissions/${sub.body.id}`, { token: bob.token });
    expect(copied.body.snapshot).toMatchObject({ commit: hex('b', 40) });
    expect(copied.body.status).toBe('queued');
    expect(sub.body.submitter).toBe('bob');
    expect((await api('GET', `/submissions/${sub.body.id}`, { token: bob.token })).body.locator).toEqual(locator);
    expect((await api('GET', '/me/submissions', { token: bob.token })).body.items).toHaveLength(1);
    // I48: a market lists its submissions, also to anyone not signed in (it was a 405); but one
    // not passed only to its submitter (issue #144).
    const listed = await api('GET', `/markets/${id}/submissions`, { token: bob.token });
    expect(listed.status).toBe(200);
    expect(listed.body.items.map((s: { id: string }) => s.id)).toEqual([sub.body.id]);
    expect((await api('GET', `/markets/${id}/submissions`)).body.items).toEqual([]);
    expect((await api('GET', `/markets/${id}/submissions?status=passed`)).body.items).toEqual([]);
    expect((await api('GET', '/markets/nope/submissions')).status).toBe(404);
    expect((await api('GET', `/submissions/${sub.body.id}/evidence`)).status).toBe(404);

    const me = await api('GET', '/me', { token: alice.token });
    expect(me.body.handle).toBe('alice');
    expect(me.body.balanceMicro).toBe(alice.account.balanceMicro.toString());
    expect(me.body.freeMarketCreations).toBe(0);
  });

  it('answers errors in the one shape', async () => {
    const anon = await api('POST', '/markets', { body: { challenge: 'x', verifier: 'lean', dueAt: IN_30_DAYS() } });
    expect(anon.status).toBe(401);
    expect(anon.body.error.code).toBe('unauthorized');

    const bad = await api('GET', '/me', { token: 'px_live_nope' });
    expect(bad.status).toBe(401);

    const reader = await personWithToken('reader', ['read']);
    const forbidden = await api('POST', '/markets', {
      token: reader.token,
      body: { challenge: 'x', verifier: 'lean', dueAt: IN_30_DAYS() },
    });
    expect(forbidden.status).toBe(403);

    const minting = await api('POST', '/me/tokens', { token: reader.token, body: { name: 'x' } });
    expect(minting.status).toBe(403);
    expect(minting.body.error.code).toBe('session_required');

    const missing = await api('GET', '/markets/nope');
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe('not_found');

    const invalid = await api('POST', '/markets/nope/quote', { body: { outcome: 'maybe', sharesMicro: '1' } });
    expect([400, 404]).toContain(invalid.status);
  });
});

describe('orders and quotes', () => {
  const open = async () => {
    const person = await personWithToken('alice');
    await makeVerifier('lean');
    const challenge = await makeChallenge('two-plus-two');
    const body = { challenge: challenge.slug, verifier: 'lean', dueAt: IN_30_DAYS() };
    return { token: person.token, id: (await api('POST', '/markets', { token: person.token, body })).body.id };
  };

  it('take the key of a retry from the header too', async () => {
    const { token, id } = await open();
    const body = { outcome: 'yes', sharesMicro: '1000000', maxCostMicro: '10000000' };
    const order = (key: string) =>
      api('POST', `/markets/${id}/orders`, { token, body, headers: { 'idempotency-key': key } });
    expect((await order('a')).status).toBe(201);
    expect((await order('a')).body.replayed).toBe(true);
    expect((await order('b')).status).toBe(201);
    const another = { ...body, sharesMicro: '2000000', idempotencyKey: 'a' };
    const mixed = await api('POST', `/markets/${id}/orders`, { token, body: another });
    expect([mixed.status, mixed.body.error.code]).toEqual([422, 'idempotency_conflict']);
    expect((await order('x'.repeat(201))).status).toBe(400);
    const withNul = { ...body, idempotencyKey: 'a\u0000' };
    expect((await api('POST', `/markets/${id}/orders`, { token, body: withNul })).status).toBe(400);
  });

  it('I48: refuse sizes past 2^53 with 400, not 500', async () => {
    const { token, id } = await open();
    for (const sharesMicro of ['9007199254740992', '-9223372036854775807', '9223372036854775807']) {
      const quote = await api('POST', `/markets/${id}/quote`, { body: { outcome: 'yes', sharesMicro } });
      expect([quote.status, quote.body.error.code]).toEqual([400, 'validation_error']);
      const order = await api('POST', `/markets/${id}/orders`, {
        token,
        body: { outcome: 'yes', sharesMicro, maxCostMicro: '1' },
      });
      expect([order.status, order.body.error.code]).toEqual([400, 'validation_error']);
    }
  });

  it('I48: refuse dust that would cost 0 credits, and quote no sell of shares not held', async () => {
    const { token, id } = await open();
    // A buy is rounded up to at least 1 micro-credit; a sale of 1 micro-share would pay nothing.
    const dust = await api('POST', `/markets/${id}/quote`, { body: { outcome: 'yes', sharesMicro: '-1' } });
    expect([dust.status, dust.body.error.code]).toEqual([400, 'invalid_size']);
    const order = await api('POST', `/markets/${id}/orders`, {
      token,
      body: { outcome: 'yes', sharesMicro: '-1', maxCostMicro: '0' },
    });
    expect([order.status, order.body.error.code]).toEqual([400, 'invalid_size']);

    const sell = { outcome: 'yes', sharesMicro: '-1000000' };
    expect((await api('POST', `/markets/${id}/quote`, { body: sell })).status).toBe(200);
    const unheld = await api('POST', `/markets/${id}/quote`, { token, body: sell });
    expect([unheld.status, unheld.body.error.code]).toEqual([409, 'insufficient_shares']);
    const buy = { outcome: 'yes', sharesMicro: '1000000', maxCostMicro: '10000000' };
    expect((await api('POST', `/markets/${id}/orders`, { token, body: buy })).status).toBe(201);
    expect((await api('POST', `/markets/${id}/quote`, { token, body: sell })).status).toBe(200);
  });

  it('I48: refuse an empty Idempotency-Key, or one that differs from the body’s', async () => {
    const { token, id } = await open();
    const body = { outcome: 'yes', sharesMicro: '1000000', maxCostMicro: '10000000' };
    const empty = await api('POST', `/markets/${id}/orders`, { token, body, headers: { 'idempotency-key': '' } });
    expect([empty.status, empty.body.error.code]).toEqual([400, 'validation_error']);
    const differ = await api('POST', `/markets/${id}/orders`, {
      token,
      body: { ...body, idempotencyKey: 'a' },
      headers: { 'idempotency-key': 'b' },
    });
    expect([differ.status, differ.body.error.code]).toEqual([400, 'validation_error']);
    const same = await api('POST', `/markets/${id}/orders`, {
      token,
      body: { ...body, idempotencyKey: 'a' },
      headers: { 'idempotency-key': 'a' },
    });
    expect(same.status).toBe(201);
  });

  it('end at the due date', async () => {
    const { id } = await open();
    await getDb()
      .update(markets)
      .set({ dueAt: new Date(Date.now() - 1000) });
    const quote = await api('POST', `/markets/${id}/quote`, { body: { outcome: 'yes', sharesMicro: '1' } });
    expect([quote.status, quote.body.error.code]).toEqual([409, 'market_closed']);
  });
});

describe('the OpenAPI document', () => {
  it('has an operation for every route file, and every method it serves', () => {
    const root = join(process.cwd(), 'src/app/api/v1');
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        if (statSync(full).isDirectory()) walk(full);
        else if (name === 'route.ts') files.push(relative(root, dir));
      }
    };
    walk(root);
    const routes = files.filter((f) => !f.startsWith('[...rest]')).sort();
    expect(routes).toEqual([...ROUTE_FILES].sort());

    const doc = openApiDocument();
    for (const route of routes) {
      const path = '/' + route.replace(/\[(\w+)\]/g, '{$1}');
      expect(doc.paths?.[path], path).toBeTruthy();
    }
  });
});
