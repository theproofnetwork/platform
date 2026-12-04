import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Issue #363, step 2: the isolated market runner against a real Durable Object, in the local Workers runtime. Only for a
 * build with the queue: `MARKET_RUNNER=isolated npm run test:workers` (the build, the preview and this test all see
 * the variable). Orders sent at once to one market must all be filled, and the books must still add up. The Durable
 * Object of the market is made on its first turn, so its storage appears in the preview's state folder: that is how
 * this knows the queue was in the way and no order quietly ran inline.
 */
const base = process.env.WORKERS_URL;
const isolated = process.env.MARKET_RUNNER?.trim().toLowerCase() === 'isolated';
const STATE = join(process.cwd(), '.cloudflare', 'state', 'v3', 'do');

/** The storage files of the market queue's objects, one for each market that had a turn. */
function queueObjects(): string[] {
  if (!existsSync(STATE)) return [];
  return readdirSync(STATE)
    .filter((dir) => dir.endsWith('-MarketQueue'))
    .flatMap((dir) => readdirSync(join(STATE, dir)).filter((f) => f.endsWith('.sqlite') && f !== 'metadata.sqlite'));
}

describe.skipIf(!base || !isolated)('the isolated market runner in the Workers runtime (issue #363)', () => {
  it('F-363-runner-workers: orders sent at once to one market are all filled through its Durable Object, and the books add up', async () => {
    // Loaded here so that a run without the queue (and without a database) never reads them.
    const { personWithToken } = await import('../integration/api-client');
    const { makeMarket, makeTrader, totalBalance } = await import('../integration/helpers');
    const { checkMoney } = await import('@/server/money-check');

    const creator = await makeTrader(`runner-${Math.random().toString(36).slice(2, 8)}`);
    const market = await makeMarket(creator.id, `runner-${Date.now()}`);
    const traders: { token: string }[] = [];
    for (let i = 0; i < 4; i++) traders.push(await personWithToken(`runner${Date.now()}${i}`));
    const before = await totalBalance();
    const objects = queueObjects().length;

    const results = await Promise.all(
      Array.from({ length: 16 }, async (_, i) => {
        const res = await fetch(`${base}/api/v1/markets/${market.marketId}/orders`, {
          method: 'POST',
          headers: { authorization: `Bearer ${traders[i % traders.length].token}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            outcome: i % 3 === 0 ? 'no' : 'yes',
            sharesMicro: '2000000',
            maxCostMicro: '5000000',
          }),
        });
        return res.status;
      }),
    );
    expect(results).toEqual(Array(16).fill(201));

    // The market's Durable Object was made, so the orders did take their turns in it.
    expect(queueObjects().length).toBeGreaterThan(objects);
    // And the money model holds: nothing was made or lost by the line they stood in.
    expect(await totalBalance()).toBe(before);
    const report = await checkMoney();
    expect(report.problems).toEqual([]);
    expect(report.differenceMicro).toBe(0n);
  }, 120_000);
});
