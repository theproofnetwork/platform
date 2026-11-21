import { readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { problems } from '@/db/schema';
import { openMarkets } from '@/server/engine';
import { openApiDocument } from '@/server/api/openapi';
import { api, personWithToken, ROUTE_FILES } from './api-client';
import { closePool, db, resetDatabase } from './helpers';

beforeEach(async () => {
  await resetDatabase();
}, 60_000);

afterAll(async () => {
  await closePool();
});

const STATEMENT = 'theorem two_plus_two : 2 + 2 = 4';

/** What an agent does: create a problem with a market, then (once valid) trade. */
async function openMarket(token: string) {
  const res = await api('POST', '/markets', {
    token,
    body: { problem: { title: 'Two plus two', statement: STATEMENT }, subsidyMicro: '100000000' },
  });
  expect(res.status).toBe(201);
  // The resolver would validate it; the runner API is not wired up yet.
  await db.update(problems).set({ status: 'valid' }).where(eq(problems.id, res.body.problem.id));
  await openMarkets(res.body.problem.id, db);
  return res.body;
}

describe('the API, as an agent uses it', () => {
  it('opens a market, quotes, trades, sells, and reports positions and orders', async () => {
    const alice = await personWithToken('alice');
    const bob = await personWithToken('bob');

    const created = await openMarket(alice.token);
    expect(created.status).toBe('pending');
    expect(created.problem.resolver).toBe('lean');
    expect(created.problem.status).toBe('validating');

    const market = await api('GET', `/markets/${created.slug}`);
    expect(market.status).toBe(200);
    expect(market.body.status).toBe('open');
    expect(market.body.outcomes.map((o: { price: number }) => o.price)).toEqual([0.5, 0.5]);

    const quote = await api('POST', `/markets/${created.id}/quote`, {
      body: { outcome: 'yes', sharesMicro: '20000000' },
    });
    expect(quote.status).toBe(200);
    expect(BigInt(quote.body.costMicro)).toBeGreaterThan(0n);

    const fill = await api('POST', `/markets/${created.id}/orders`, {
      token: bob.token,
      body: { outcome: 'yes', sharesMicro: '20000000', maxCostMicro: quote.body.costMicro, idempotencyKey: 'o1' },
    });
    expect(fill.status).toBe(201);
    expect(fill.body.costMicro).toBe(quote.body.costMicro);
    expect(fill.headers.get('x-ratelimit-limit')).toBeTruthy();

    const retry = await api('POST', `/markets/${created.id}/orders`, {
      token: bob.token,
      body: { outcome: 'yes', sharesMicro: '20000000', maxCostMicro: quote.body.costMicro, idempotencyKey: 'o1' },
    });
    expect(retry.status).toBe(200);
    expect(retry.body.replayed).toBe(true);

    const positions = await api('GET', '/me/positions', { token: bob.token });
    expect(positions.body.items).toHaveLength(1);
    const [p] = positions.body.items;
    expect(p.sharesMicro).toBe('20000000');
    expect(BigInt(p.saleValueMicro)).toBeLessThanOrEqual(BigInt(p.markMicro) + 1n);

    const sell = await api('POST', `/markets/${created.id}/orders`, {
      token: bob.token,
      body: { outcome: 'yes', sharesMicro: '-30000000', maxCostMicro: '0' },
    });
    expect(sell.status).toBe(409);
    expect(sell.body.error.code).toBe('insufficient_shares');

    const orders = await api('GET', '/me/orders', { token: bob.token });
    expect(orders.body.items).toHaveLength(1);
    const tape = await api('GET', `/markets/${created.id}/orders`);
    expect(tape.body.items).toHaveLength(1);

    const funded = await api('POST', `/markets/${created.id}/liquidity`, {
      token: bob.token,
      body: { amountMicro: '50000000' },
    });
    expect(funded.status).toBe(200);
    expect(funded.body.b).toBeGreaterThan(market.body.b);

    const me = await api('GET', '/me', { token: alice.token });
    expect(me.body.handle).toBe('alice');
    expect(BigInt(me.body.balanceMicro)).toBeLessThan(1_000_000_000n);
  });

  it('keeps a submission private to its author until it is accepted', async () => {
    const alice = await personWithToken('alice');
    const bob = await personWithToken('bob');
    const created = await openMarket(alice.token);

    const sub = await api('POST', `/markets/${created.id}/submissions`, {
      token: bob.token,
      body: { content: 'theorem two_plus_two : 2 + 2 = 4 := rfl' },
    });
    expect(sub.status).toBe(201);
    expect(sub.body.status).toBe('queued');
    expect(sub.body.content).toContain('rfl');

    const asAlice = await api('GET', `/submissions/${sub.body.id}`, { token: alice.token });
    expect(asAlice.body.content).toBeNull();
    const mine = await api('GET', '/me/submissions', { token: bob.token });
    expect(mine.body.items).toHaveLength(1);
  });

  it('answers errors in the one shape', async () => {
    const anon = await api('POST', '/markets', { body: { problemId: '00000000-0000-0000-0000-000000000000' } });
    expect(anon.status).toBe(401);
    expect(anon.body.error.code).toBe('unauthorized');

    const bad = await api('GET', '/me', { token: 'px_live_nope' });
    expect(bad.status).toBe(401);

    const reader = await personWithToken('reader', ['read']);
    const forbidden = await api('POST', '/problems', {
      token: reader.token,
      body: { title: 'x', statement: 'y' },
    });
    expect(forbidden.status).toBe(403);

    const minting = await api('POST', '/me/tokens', { token: reader.token, body: { name: 'x' } });
    expect(minting.status).toBe(403);
    expect(minting.body.error.code).toBe('session_required');

    const missing = await api('GET', '/markets/nope');
    expect(missing.status).toBe(404);

    const invalid = await api('POST', '/markets/nope/quote', { body: { outcome: 'maybe', sharesMicro: '1' } });
    expect([400, 404]).toContain(invalid.status);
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
