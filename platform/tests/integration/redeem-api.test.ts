import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openApiDocument } from '@/server/api/openapi';
import { api, personWithToken } from './api-client';
import { closePool, makeMarket, resetDatabase } from './helpers';

beforeAll(async () => {
  await resetDatabase();
}, 60_000);

afterAll(async () => {
  await closePool();
});

/**
 * Issue #218, the API's side: a quote asked for with credentials, and the fill of an order, say what the order closes.
 * The engine's side is `tests/integration/redeem.test.ts`.
 */
describe('the quote and the fill say what is redeemed (issue #218)', () => {
  it('F-218-api: the quote of a signed-in account, and the fill, give the pairs closed and what they pay', async () => {
    const alice = await personWithToken('alice');
    const market = await makeMarket((await personWithToken('maker')).account.id, 'redeem-api');
    const id = market.marketId;
    const token = alice.token;

    const first = await api('POST', `/markets/${id}/orders`, {
      token,
      body: { outcome: 'yes', sharesMicro: '10000000', maxCostMicro: '1000000000' },
    });
    expect(first.status).toBe(201);
    expect([first.body.redeemedPairsMicro, first.body.redeemPayoutMicro]).toEqual(['0', '0']);

    // The quote for buying NO against 10 YES: with the account's key, 4 pairs; without it, none to name.
    const body = { outcome: 'no', sharesMicro: '4000000' };
    const signed = await api('POST', `/markets/${id}/quote`, { token, body });
    expect([signed.status, signed.body.redeemedPairsMicro, signed.body.redeemPayoutMicro]).toEqual([
      200,
      '4000000',
      '4000000',
    ]);
    const anonymous = await api('POST', `/markets/${id}/quote`, { body });
    expect([anonymous.body.redeemedPairsMicro, anonymous.body.redeemPayoutMicro]).toEqual(['0', '0']);
    // The price quoted is the same either way: the redeem is on top of it.
    expect(anonymous.body.costMicro).toBe(signed.body.costMicro);

    const order = { ...body, maxCostMicro: signed.body.costMicro, idempotencyKey: 'redeem-1' };
    const fill = await api('POST', `/markets/${id}/orders`, { token, body: order });
    expect(fill.status).toBe(201);
    expect([fill.body.redeemedPairsMicro, fill.body.redeemPayoutMicro]).toEqual(['4000000', '4000000']);
    // The position is already without the pair: 6 YES, and none of the NO.
    expect(fill.body.positionAfterMicro).toBe('0');
    const positions = await api('GET', '/me/positions', { token });
    expect(
      positions.body.items.map((p: { outcome: string; sharesMicro: string }) => [p.outcome, p.sharesMicro]),
    ).toEqual([['yes', '6000000']]);

    // The account's own list of fills says it too, so that what it paid and was paid add up to its balance.
    const mine = await api('GET', '/me/orders', { token });
    expect(
      mine.body.items.map((o: { outcome: string; redeemedPairsMicro: string }) => [o.outcome, o.redeemedPairsMicro]),
    ).toEqual([
      ['no', '4000000'],
      ['yes', '0'],
    ]);

    // A retry returns the same fill, with the same pairs, and closes nothing more.
    const retry = await api('POST', `/markets/${id}/orders`, { token, body: order });
    expect([retry.status, retry.body.replayed, retry.body.redeemedPairsMicro]).toEqual([200, true, '4000000']);
    const again = await api('GET', '/me/positions', { token });
    expect(again.body.items).toHaveLength(1);
  });

  it('F-218-openapi: the Quote and the Fill name the two fields, and the order says it closes pairs', () => {
    const doc = openApiDocument() as unknown as {
      components: { schemas: Record<string, { properties: Record<string, { description?: string }> }> };
      paths: Record<string, Record<string, { description?: string }>>;
    };
    for (const name of ['Quote', 'Fill']) {
      const props = doc.components.schemas[name].properties;
      expect(props.redeemedPairsMicro.description).toMatch(/pairs/);
      expect(props.redeemPayoutMicro.description).toContain('1 `$𝕚` a pair');
    }
    expect(doc.paths['/markets/{id}/orders'].post.description).toMatch(/closed in the same order/);
  });
});
