import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { markets, outcomes, positions } from '@/db/schema';
import { resolve, trade } from '@/server/engine';
import { balanceOf, closePool, db, makeMarket, makeTrader, resetDatabase, STARTING_MICRO } from './helpers';

/**
 * Issue #363, step 1: no free money. Whatever a trader does alone in a market (buy and sell back and forth, cut
 * one trade into many, hold both sides), the market's rounding is in the market's favour, so the trader never ends
 * with more than the trades are worth. The rules are in `MONEY.md`.
 *
 * Each property makes its own traders and markets, with names from a counter, and checks only its own accounts.
 */

const MAX = 10n ** 15n;
const RUNS = Number(process.env.MONEY_RUNS ?? 20);

let counter = 0;
const nextName = (prefix: string) => `${prefix}-${(counter += 1)}`;

beforeAll(async () => {
  await resetDatabase();
}, 60_000);

afterAll(async () => {
  await closePool();
});

type Side = 'yes' | 'no';
const sideArb = fc.constantFrom<Side>('yes', 'no');
const buyArb = fc.record({ side: sideArb, shares: fc.integer({ min: 10_000, max: 80_000_000 }) });

async function newTrader(prefix: string) {
  return makeTrader(nextName(prefix), STARTING_MICRO);
}

type Market = Awaited<ReturnType<typeof makeMarket>>;
const outcomeOf = (m: Market, side: Side) => (side === 'yes' ? m.yes : m.no);

async function buy(accountId: string, m: Market, side: Side, shares: number | bigint) {
  return trade(accountId, m.marketId, outcomeOf(m, side), BigInt(shares), MAX, null, db);
}

async function sell(accountId: string, m: Market, side: Side, shares: number | bigint) {
  return trade(accountId, m.marketId, outcomeOf(m, side), -BigInt(shares), MAX, null, db);
}

/** What an account holds of a market's YES and NO. A YES and a NO bought together are redeemed (#218), so it is not what it bought. */
async function holdings(accountId: string, m: Market): Promise<Record<Side, bigint>> {
  const rows = await db.select().from(positions).where(eq(positions.accountId, accountId));
  const of = (outcomeId: string) => rows.find((p) => p.outcomeId === outcomeId)?.sharesMicro ?? 0n;
  return { yes: of(m.yes), no: of(m.no) };
}

/** The shares of a market's outcomes, YES then NO. */
async function sharesOf(m: Market): Promise<bigint[]> {
  const rows = await db.select().from(outcomes).where(eq(outcomes.marketId, m.marketId));
  return rows.toSorted((a, b) => a.ordinal - b.ordinal).map((r) => r.sharesMicro);
}

async function makerBalance(m: Market): Promise<bigint> {
  const [row] = await db.select().from(markets).where(eq(markets.id, m.marketId));
  return balanceOf(row.makerAccountId);
}

/** `total` micro-shares in `pieces` pieces: the same size, the last one with what is left over. */
function inPieces(total: bigint, pieces: number): bigint[] {
  const each = total / BigInt(pieces);
  return Array.from({ length: pieces }, (_, i) => (i === pieces - 1 ? total - each * BigInt(pieces - 1) : each));
}

describe('no free money (issue #363)', () => {
  it('F-363-round-trip: buying and selling back and forth, with no other trade, never gains; the market keeps the rounding', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(buyArb, { minLength: 1, maxLength: 6 }),
        fc.integer({ min: 1, max: 3 }),
        async (buys, pieces) => {
          const creator = await newTrader('creator');
          const trader = await newTrader('trader');
          const m = await makeMarket(creator.id, nextName('round-trip'));
          const start = await balanceOf(trader.id);
          let orders = 0;
          const dust = [0n, 0n];
          for (const b of buys) {
            await buy(trader.id, m, b.side, b.shares);
            orders += 1;
          }
          // Everything back, in pieces: the market is where it began, in shares. What it holds is what is left after
          // the pairs it made were redeemed (#218); they paid exactly what they cost to close, so the loss is the same.
          const held = await holdings(trader.id, m);
          for (const side of ['yes', 'no'] as const) {
            // A dust position (micro-shares left when a pair was redeemed) is worth less than a micro-unit:
            // the engine refuses to sell it, so it stays.
            if (held[side] < 100n) {
              dust[side === 'yes' ? 0 : 1] = held[side];
              continue;
            }
            for (const piece of inPieces(held[side], pieces)) {
              await sell(trader.id, m, side, piece);
              orders += 1;
            }
          }
          expect(await sharesOf(m)).toEqual(dust);
          const loss = start - (await balanceOf(trader.id));
          // Never a gain, and the loss is rounding (less than a micro-unit for each order) plus what the dust that stays
          // held cost: at most a micro-unit a micro-share (seed -1464766408: 10000 YES and 10003 NO leave 3 NO held).
          expect(loss).toBeGreaterThanOrEqual(0n);
          expect(loss).toBeLessThanOrEqual(BigInt(orders) + dust[0] + dust[1]);
          // And the market holds exactly what the trader lost, on top of the collateral.
          expect((await makerBalance(m)) - m.collateralMicro).toBe(loss);
        },
      ),
      { numRuns: RUNS },
    );
  }, 180_000);

  it('F-363-creator-alone: a creator trading alone in their own market ends with exactly what they began with', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(buyArb, { minLength: 1, maxLength: 5 }),
        fc.constantFrom<Side>('yes', 'no'),
        async (buys, verdict) => {
          const creator = await newTrader('alone');
          const start = await balanceOf(creator.id);
          const m = await makeMarket(creator.id, nextName('alone'));
          for (const b of buys) await buy(creator.id, m, b.side, b.shares);
          const held = await holdings(creator.id, m);
          for (const side of ['yes', 'no'] as const) {
            if (held[side] === 0n) continue;
            // Buys of 10026 YES and 10025 NO close 10025 pairs and leave 1 micro-share, whose sale would pay 0 and is
            // refused as too small (seed -1726045156). That dust stays held: the creator is the only trader, so what it
            // pays at resolution comes back to them either way, and the sum below is still exact.
            await sell(creator.id, m, side, held[side]).catch((err: unknown) => {
              if ((err as { code?: string }).code !== 'invalid_size') throw err;
            });
          }
          // The rounding went to the maker, and the maker's rest goes back to the creator when the market ends.
          await resolve(m.marketId, verdict, null, db);
          expect(await balanceOf(creator.id)).toBe(start);
          expect(await makerBalance(m)).toBe(0n);
        },
      ),
      { numRuns: RUNS },
    );
  }, 180_000);

  it('F-363-split: one trade cut into many is never cheaper to buy and never pays more to sell', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(buyArb, { maxLength: 3 }),
        sideArb,
        fc.array(fc.integer({ min: 20_000, max: 60_000_000 }), { minLength: 2, maxLength: 5 }),
        fc.integer({ min: 2, max: 5 }),
        async (before, side, parts, sellPieces) => {
          const creator = await newTrader('creator');
          const prep = await newTrader('prep');
          // Two markets in the same state: the same creator's collateral, the same earlier trades.
          const [a, b] = [
            await makeMarket(creator.id, nextName('single')),
            await makeMarket(creator.id, nextName('split')),
          ];
          for (const m of [a, b]) for (const t of before) await buy(prep.id, m, t.side, t.shares);
          expect(await sharesOf(a)).toEqual(await sharesOf(b));

          const whole = await newTrader('whole');
          const cut = await newTrader('cut');
          const total = parts.reduce((sum, p) => sum + BigInt(p), 0n);

          const singleBuy = (await buy(whole.id, a, side, total)).costMicro;
          let paid = 0n;
          for (const part of parts) paid += (await buy(cut.id, b, side, part)).costMicro;
          expect(paid).toBeGreaterThanOrEqual(singleBuy);
          expect(await sharesOf(a)).toEqual(await sharesOf(b));

          // Selling the whole of it back: the one trade pays at least as much as the pieces.
          const singleSell = -(await sell(whole.id, a, side, total)).costMicro;
          let received = 0n;
          for (const piece of inPieces(total, sellPieces)) received += -(await sell(cut.id, b, side, piece)).costMicro;
          expect(received).toBeLessThanOrEqual(singleSell);
          expect(await balanceOf(cut.id)).toBeLessThanOrEqual(await balanceOf(whole.id));
        },
      ),
      { numRuns: RUNS },
    );
  }, 180_000);

  it('F-363-pair: a YES and a NO share together cost at least what they pay, whatever the market was and the order they were bought in', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(buyArb, { maxLength: 3 }),
        fc.integer({ min: 1, max: 120_000_000 }),
        fc.boolean(),
        sideArb,
        async (before, pairs, yesFirst, verdict) => {
          const creator = await newTrader('creator');
          const prep = await newTrader('prep');
          const trader = await newTrader('pair');
          const m = await makeMarket(creator.id, nextName('pair'));
          for (const t of before) await buy(prep.id, m, t.side, t.shares);
          const start = await balanceOf(trader.id);
          const order: Side[] = yesFirst ? ['yes', 'no'] : ['no', 'yes'];
          let paid = 0n;
          for (const side of order) paid += (await buy(trader.id, m, side, pairs)).costMicro;
          // One pair pays 1 whichever way the market ends: `pairs` micro-shares of each pay `pairs` micro-units.
          expect(paid).toBeGreaterThanOrEqual(BigInt(pairs));
          await resolve(m.marketId, verdict, null, db);
          expect(await balanceOf(trader.id)).toBeLessThanOrEqual(start);
        },
      ),
      { numRuns: RUNS },
    );
  }, 180_000);

  it('F-363-slippage: a buy never costs less than its size at the price before it, and a sell never pays more', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(buyArb, { maxLength: 3 }),
        fc.array(
          fc.record({
            side: sideArb,
            shares: fc.oneof(fc.integer({ min: 1, max: 5_000 }), fc.integer({ min: 5_000, max: 100_000_000 })),
            sellPercent: fc.integer({ min: 1, max: 100 }),
          }),
          { minLength: 1, maxLength: 4 },
        ),
        async (before, trades) => {
          const creator = await newTrader('creator');
          const trader = await newTrader('slip');
          const m = await makeMarket(creator.id, nextName('slip'));
          for (const t of before) await buy(trader.id, m, t.side, t.shares);
          for (const t of trades) {
            const bought = await buy(trader.id, m, t.side, t.shares);
            // The spot price is for the first share; the rest are dearer. A micro-unit of slack for the float.
            expect(Number(bought.costMicro)).toBeGreaterThanOrEqual(t.shares * bought.priceBefore - 1e-3);
            const size = ((await holdings(trader.id, m))[t.side] * BigInt(t.sellPercent)) / 100n;
            if (size === 0n) continue;
            const sold = await trade(trader.id, m.marketId, outcomeOf(m, t.side), -size, MAX, null, db).catch(
              (err: { code?: string }) => {
                // So small that it would pay nothing: refused, not paid out for free.
                if (err.code === 'invalid_size') return null;
                throw err;
              },
            );
            if (!sold) continue;
            expect(Number(-sold.costMicro)).toBeLessThanOrEqual(Number(size) * sold.priceBefore + 1e-3);
          }
        },
      ),
      { numRuns: RUNS },
    );
  }, 180_000);
});
