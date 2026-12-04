import fc from 'fast-check';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { accounts, markets, positions, restingOrders } from '@/db/schema';
import { resolve, trade, voidMarket } from '@/server/engine';
import { EngineError } from '@/server/errors';
import { cancelLimitOrder, placeLimitOrder } from '@/server/limit-orders';
import { checkMoney } from '@/server/money-check';
import { closePool, db, makeMarket, makeTrader, resetDatabase, totalBalance } from './helpers';

/**
 * Issue #219, step 8: random sequences of market orders, limit orders and cancels on a market with a book, with
 * `checkMoney` after every step (the balances, the ledger, the maker's escrow and the locked shares), and an end by
 * resolve or void that leaves nothing open and no escrow.
 */

afterAll(closePool);
beforeEach(async () => {
  await resetDatabase();
}, 60_000);

const M = 1_000_000n;
const MAX = 10n ** 15n;

const op = fc.record({
  who: fc.integer({ min: 0, max: 3 }),
  kind: fc.constantFrom('market', 'limit', 'limit', 'cancel'),
  side: fc.constantFrom('yes', 'no'),
  action: fc.constantFrom('buy', 'sell'),
  shares: fc.oneof(fc.integer({ min: 1, max: 30 }), fc.constant(0)),
  // Whole shares, or a small part of one: any positive size rests.
  part: fc.integer({ min: 1, max: 999_999 }),
  level: fc.integer({ min: 1, max: 99 }),
});

describe('money with limit orders (issue #219)', () => {
  it('F-219-limit-money-property: any sequence keeps the money sound, and an end leaves no order and no escrow', async () => {
    let n = 0;
    await fc.assert(
      fc.asyncProperty(
        fc.array(op, { minLength: 5, maxLength: 60 }),
        fc.constantFrom('yes', 'void'),
        async (ops, end) => {
          await resetDatabase();
          n += 1;
          const creator = await makeTrader('creator', 5_000n * M);
          const m = await makeMarket(creator.id, `prop-${n}`, `prop-${n}`, 'ladder');
          const people = [];
          for (let i = 0; i < 4; i += 1) people.push(await makeTrader(`p${i}`));
          const granted = await totalBalance();
          const outcome = (s: string) => (s === 'yes' ? m.yes : m.no);
          for (const o of ops) {
            const id = people[o.who].id;
            try {
              if (o.kind === 'market') {
                const size = BigInt(o.shares) * M + BigInt(o.part);
                await trade(id, m.marketId, outcome(o.side), o.action === 'buy' ? size : -size, MAX, null, db);
              } else if (o.kind === 'limit') {
                await placeLimitOrder(
                  {
                    accountId: id,
                    marketId: m.marketId,
                    outcome: o.side as 'yes' | 'no',
                    side: o.action as 'buy' | 'sell',
                    sharesMicro: BigInt(o.shares) * M + BigInt(o.part),
                    limitLevel: o.level,
                    idempotencyKey: null,
                    via: null,
                  },
                  db,
                );
              } else {
                const [mine] = await db
                  .select()
                  .from(restingOrders)
                  .where(and(eq(restingOrders.accountId, id), eq(restingOrders.status, 'open')));
                if (mine) await cancelLimitOrder(id, mine.id, db);
              }
            } catch (err) {
              // A refusal is fine, and writes nothing; anything else is a bug.
              expect(err).toBeInstanceOf(EngineError);
            }
            expect(await totalBalance()).toBe(granted);
            expect((await checkMoney(db)).problems).toEqual([]);
          }
          // No account holds a pair together: the free pairs are closed.
          const rows = await db.select().from(positions);
          for (const p of people) {
            const mine = rows.filter((r) => r.accountId === p.id);
            const yes = mine.find((r) => r.outcomeId === m.yes)?.sharesMicro ?? 0n;
            const no = mine.find((r) => r.outcomeId === m.no)?.sharesMicro ?? 0n;
            const open = await db
              .select()
              .from(restingOrders)
              .where(
                and(
                  eq(restingOrders.accountId, p.id),
                  eq(restingOrders.status, 'open'),
                  eq(restingOrders.side, 'sell'),
                ),
              );
            const lockedYes = open.filter((r) => r.outcome === 'yes').reduce((a, r) => a + r.remainingMicro, 0n);
            const lockedNo = open.filter((r) => r.outcome === 'no').reduce((a, r) => a + r.remainingMicro, 0n);
            expect(
              (yes - lockedYes < 0n ? 0n : yes - lockedYes) === 0n || (no - lockedNo < 0n ? 0n : no - lockedNo) === 0n,
            ).toBe(true);
          }
          if (end === 'yes') {
            await resolve(m.marketId, 'yes', null, db);
          } else {
            const boss = await makeTrader('boss', 0n);
            await db.update(accounts).set({ isAdmin: true }).where(eq(accounts.id, boss.id));
            await voidMarket(m.marketId, boss.id, 'property', db, 10n ** 12n);
          }
          const [row] = await db.select().from(markets).where(eq(markets.id, m.marketId));
          expect(await totalBalance()).toBe(granted + 0n);
          expect((await checkMoney(db)).problems).toEqual([]);
          expect((await db.select().from(restingOrders).where(eq(restingOrders.status, 'open'))).length).toBe(0);
          expect(row.status).not.toBe('open');
        },
      ),
      { numRuns: 12 },
    );
  }, 280_000);
});
