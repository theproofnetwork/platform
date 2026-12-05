import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { accounts, challenges, markets, outcomes, pendingMarkets, settings, verifiers } from '@/db/schema';
import { MAX_MARKET_COLLATERAL_MICRO } from '@/lib/market-depth';
import { problemForecast } from '@/server/cards';
import {
  createMarket,
  makerValueMicro,
  marketCollateralMicro,
  quote,
  resolve,
  trade,
  voidMarket,
} from '@/server/engine';
import { credit } from '@/server/ledger';
import { EngineError } from '@/server/errors';
import { settlePendingMarkets } from '@/server/pending-markets';
import { TRADE_FEE_BPS_KEY } from '@/server/settings';
import { accountSettlements } from '@/server/views';
import { decideCheck, standInChecking } from '../../scripts/stand-in';
import { api, personWithToken } from './api-client';
import {
  balanceOf,
  closePool,
  db,
  givenGiftTreasury,
  makeChallenge,
  makeMarket,
  makeTrader,
  makeVerifier,
  resetDatabase,
  STARTING_MICRO,
  totalBalance,
  clearMarketGift,
} from './helpers';

/**
 * Issue #386: a market's creator chooses its collateral, from the usual 100 up to 500. The collateral fixes `b`
 * (`b = collateral / ln 2`), so a larger one is a deeper market. These tests are about the money: the creator pays
 * exactly what they chose, the total of all balances is unchanged, and what comes back at the end is what the
 * maker did not lose.
 */

beforeEach(async () => {
  await resetDatabase();
}, 60_000);

afterAll(async () => {
  await closePool();
});

const UNIT = 1_000_000n;
const DAY = 86_400_000;
const inDays = (days: number) => new Date(Date.now() + days * DAY);

let made = 0;
async function open(creatorId: string, collateralMicro?: bigint, days = 30) {
  made += 1;
  const challenge = await makeChallenge(`depth-${made}`);
  return createMarket({ challengeId: challenge.id, creatorId, dueAt: inDays(days), collateralMicro }, db);
}

async function makerOf(marketId: string) {
  const [m] = await db.select().from(markets).where(eq(markets.id, marketId));
  return m.makerAccountId;
}

async function refusal(promise: Promise<unknown>): Promise<EngineError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(EngineError);
    return err as EngineError;
  }
  throw new Error('it was not refused');
}

describe('F-386: the creator chooses the collateral', () => {
  // 114 and 115 are amounts where rounding the opening cost up used to make the creator pay one micro-unit more.
  it.each([100n, 114n, 115n, 250n, 300n, 500n].map((units) => [units]))(
    'b follows from %s units, the creator pays exactly it and the maker holds exactly it',
    async (units) => {
      const creator = await makeTrader('creator');
      const collateral = units * UNIT;
      const created = await open(creator.id, collateral);
      const [row] = await db.select().from(markets).where(eq(markets.id, created.marketId));

      expect(row.collateralMicro).toBe(collateral);
      expect(row.b / (Number(collateral) / Math.LN2)).toBeCloseTo(1, 12);
      expect(await balanceOf(creator.id)).toBe(STARTING_MICRO - collateral);
      expect(await balanceOf(await makerOf(created.marketId))).toBe(collateral);
      // The maker's balance is C(q) at 50/50: b · ln 2, not a micro-unit short.
      expect(await makerValueMicro(created.marketId)).toBe(collateral);
      expect(await totalBalance()).toBe(STARTING_MICRO);
    },
  );

  it('asking for nothing is the usual collateral, and asking for the usual one is the same market', async () => {
    const creator = await makeTrader('creator');
    const usual = marketCollateralMicro();
    const a = await open(creator.id);
    const b = await open(creator.id, usual);
    expect(a.collateralMicro).toBe(usual);
    expect(b.collateralMicro).toBe(usual);
    expect(a.b).toBe(b.b);
    expect(usual).toBe(100n * UNIT);
  });

  it('refuses less than the usual collateral and more than 500, and nothing is made or charged', async () => {
    const creator = await makeTrader('creator', 10_000n * UNIT);
    const challenge = await makeChallenge('limits');
    const input = { challengeId: challenge.id, creatorId: creator.id, dueAt: inDays(30) };
    for (const asked of [100n * UNIT - 1n, 0n, -5n * UNIT, MAX_MARKET_COLLATERAL_MICRO + 1n, 5_000n * UNIT]) {
      const err = await refusal(createMarket({ ...input, collateralMicro: asked }, db));
      expect(err.code).toBe('invalid_collateral');
      expect(err.details).toEqual({ minMicro: '100000000', maxMicro: '500000000' });
    }
    expect(await db.select().from(markets)).toEqual([]);
    expect(await balanceOf(creator.id)).toBe(10_000n * UNIT);
    // Both ends are allowed.
    expect((await createMarket({ ...input, collateralMicro: 100n * UNIT }, db)).collateralMicro).toBe(100n * UNIT);
    const other = await makeChallenge('limits-2');
    const top = await createMarket({ ...input, challengeId: other.id, collateralMicro: 500n * UNIT }, db);
    expect(top.collateralMicro).toBe(500n * UNIT);
    expect(await balanceOf(creator.id)).toBe(10_000n * UNIT - 600n * UNIT);
  });

  it('never takes more than the creator holds, and charges nothing when it refuses', async () => {
    const creator = await makeTrader('creator', 250n * UNIT);
    const challenge = await makeChallenge('poor');
    const input = { challengeId: challenge.id, creatorId: creator.id, dueAt: inDays(30) };
    const err = await refusal(createMarket({ ...input, collateralMicro: 300n * UNIT }, db));
    expect(err.code).toBe('insufficient_balance');
    expect(await balanceOf(creator.id)).toBe(250n * UNIT);
    expect(await db.select().from(markets)).toEqual([]);
    // What they hold, to the micro-unit, is enough.
    const all = await createMarket({ ...input, collateralMicro: 250n * UNIT }, db);
    expect(all.collateralMicro).toBe(250n * UNIT);
    expect(await balanceOf(creator.id)).toBe(0n);
    expect(await totalBalance()).toBe(250n * UNIT);
  });

  it('a market with more collateral moves less per share and per unit spent', async () => {
    const creator = await makeTrader('creator', 5_000n * UNIT);
    const shallow = await open(creator.id, 100n * UNIT);
    const deep = await open(creator.id, 300n * UNIT);
    const buy = async (m: typeof shallow, shares: bigint) => quote(m.marketId, m.outcomeIds[0], shares);

    // One share at 50%: p(1−p)/b, 0.1733 points with 100 and 0.0578 with 300.
    const one = await buy(shallow, UNIT);
    const oneDeep = await buy(deep, UNIT);
    expect((one.priceAfter - one.priceBefore) * 100).toBeCloseTo(0.1733, 3);
    expect((oneDeep.priceAfter - oneDeep.priceBefore) * 100).toBeCloseTo(0.0578, 3);
    // 158.5 shares cost 100 and move YES to 75% with 100; with 300 they cost 86.6 and move it to 59.1%.
    const hundred = await buy(shallow, 158_496_250n);
    const hundredDeep = await buy(deep, 158_496_250n);
    expect(hundred.priceAfter).toBeCloseTo(0.75, 4);
    expect(hundredDeep.priceAfter).toBeCloseTo(0.5906, 3);
    expect(hundredDeep.priceAfter).toBeLessThan(hundred.priceAfter);
    expect(Number(hundred.costMicro) / 1e6).toBeCloseTo(100, 1);
    expect(Number(hundredDeep.costMicro) / 1e6).toBeLessThan(Number(hundred.costMicro) / 1e6);
  });

  it('what the creator gets back at resolution is what the maker did not lose, and the total never moves', async () => {
    const creator = await makeTrader('creator');
    const bob = await makeTrader('bob');
    const created = await open(creator.id, 300n * UNIT);
    const maker = await makerOf(created.marketId);
    // Bob buys 200 YES shares at a deeper b: the maker takes the cost in.
    const fill = await trade(bob.id, created.marketId, created.outcomeIds[0], 200n * UNIT, 1_000n * UNIT, null, db);
    const held = await balanceOf(maker);
    expect(held).toBe(300n * UNIT + fill.costMicro);
    expect(await resolve(created.marketId, 'yes', null, db)).toBe(true);
    // The maker pays 200 for the winning shares and gives the rest back; it ends at nothing.
    expect(await balanceOf(maker)).toBe(0n);
    expect(await balanceOf(bob.id)).toBe(STARTING_MICRO - fill.costMicro + 200n * UNIT);
    expect(await balanceOf(creator.id)).toBe(STARTING_MICRO - 300n * UNIT + (held - 200n * UNIT));
    expect(await totalBalance()).toBe(2n * STARTING_MICRO);

    // The same through the API: GET /me/settlements says what was put in and what came back.
    const alice = await personWithToken('alice');
    await clearMarketGift(alice.account.id);
    const mine = await open(alice.account.id, 200n * UNIT);
    expect(await resolve(mine.marketId, 'no', null, db)).toBe(true);
    const settled = (await api('GET', '/me/settlements', { token: alice.token })).body.items;
    expect(settled[0].collateral).toEqual({ collateralMicro: '200000000', returnedMicro: '200000000' });
  });

  it('a voided market gives the whole collateral back', async () => {
    const creator = await makeTrader('creator');
    const admin = await makeTrader('admin');
    const created = await open(creator.id, 400n * UNIT);
    expect(await balanceOf(creator.id)).toBe(STARTING_MICRO - 400n * UNIT);
    await voidMarket(created.marketId, admin.id, 'a test of the collateral', db);
    expect(await balanceOf(creator.id)).toBe(STARTING_MICRO);
    expect(await balanceOf(await makerOf(created.marketId))).toBe(0n);
    expect(await totalBalance()).toBe(2n * STARTING_MICRO);
  });
});

describe('F-386: the forecast weighs each market by its b', () => {
  it('pools a dip by b: the deeper market’s price counts for more', async () => {
    const creator = await makeTrader('creator', 5_000n * UNIT);
    const bob = await makeTrader('bob', 5_000n * UNIT);
    const challenge = await makeChallenge('weighted');
    const base = { challengeId: challenge.id, creatorId: creator.id };
    const early = await createMarket({ ...base, dueAt: inDays(30), collateralMicro: 300n * UNIT }, db);
    const late = await createMarket({ ...base, dueAt: inDays(60), problemId: early.problemId }, db);
    // The earlier, deeper one says about 60%, the later, shallower one about 40%: a dip, so they are pooled.
    await trade(bob.id, early.marketId, early.outcomeIds[0], 176n * UNIT, 1_000n * UNIT, null, db);
    await trade(bob.id, late.marketId, late.outcomeIds[1], 58n * UNIT, 1_000n * UNIT, null, db);

    const f = await problemForecast(early.problemId);
    const [a, b] = f.markets;
    expect(a.yes).toBeGreaterThan(0.58);
    expect(b.yes).toBeLessThan(0.42);
    expect(a.yes).toBeGreaterThan(b.yes);
    expect(a.fitted).toBe(b.fitted);
    // Weights 300 : 100, as the collateral: (3·a + b) / 4, not the plain mean.
    expect(a.fitted).toBeCloseTo((3 * a.yes + b.yes) / 4, 9);
    expect(Math.abs(a.fitted - (a.yes + b.yes) / 2)).toBeGreaterThan(0.04);
  });
});

describe('F-386: POST /markets takes a collateral', () => {
  it('opens the market with it, and the market view says what it is', async () => {
    const alice = await personWithToken('alice');
    await clearMarketGift(alice.account.id);
    await makeVerifier('lean');
    const challenge = await makeChallenge('api-300');
    const res = await api('POST', '/markets', {
      token: alice.token,
      body: { challenge: challenge.slug, dueAt: inDays(30).toISOString(), collateralMicro: '300000000' },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.collateralMicro).toBe('300000000');
    expect(res.body.b / (300_000_000 / Math.LN2)).toBeCloseTo(1, 12);
    expect(await balanceOf(alice.account.id)).toBe(STARTING_MICRO - 300n * UNIT);
    expect(await totalBalance()).toBe(STARTING_MICRO);
    // Without it, as before.
    const plain = await makeChallenge('api-plain');
    const usual = await api('POST', '/markets', {
      token: alice.token,
      body: { challenge: plain.slug, dueAt: inDays(30).toISOString() },
    });
    expect(usual.body.collateralMicro).toBe('100000000');
    // A JSON integer is read too.
    const number = await makeChallenge('api-number');
    const asNumber = await api('POST', '/markets', {
      token: alice.token,
      body: { challenge: number.slug, dueAt: inDays(30).toISOString(), collateralMicro: 150_000_000 },
    });
    expect(asNumber.body.collateralMicro).toBe('150000000');
  });

  it('refuses a collateral outside the limits with invalid_collateral, before a new challenge is made', async () => {
    const alice = await personWithToken('alice');
    await clearMarketGift(alice.account.id);
    await makeVerifier('lean');
    const before = (await db.select().from(challenges)).length;
    const ask = (collateralMicro: unknown) =>
      api('POST', '/markets', {
        token: alice.token,
        body: {
          newChallenge: {
            title: 'A new statement',
            locator: {
              git: { repoUrl: 'https://github.com/example/challenges', commit: 'b'.repeat(40) },
              params: { module: 'Challenges.New', theorem: 'Challenges.New.main' },
            },
          },
          verifier: 'lean',
          dueAt: inDays(30).toISOString(),
          collateralMicro,
        },
      });
    for (const asked of ['99999999', '500000001', '0', '-1']) {
      const res = await ask(asked);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('invalid_collateral');
      expect(res.body.error.details).toEqual({ minMicro: '100000000', maxMicro: '500000000' });
    }
    expect((await ask('lots')).body.error.code).toBe('validation_error');
    expect((await db.select().from(challenges)).length).toBe(before);
    expect(await db.select().from(markets)).toEqual([]);
    expect(await balanceOf(alice.account.id)).toBe(STARTING_MICRO);
  });

  it('refuses more than the balance with insufficient_balance', async () => {
    const alice = await personWithToken('alice');
    await clearMarketGift(alice.account.id);
    await db
      .update(accounts)
      .set({ balanceMicro: 250n * UNIT })
      .where(eq(accounts.id, alice.account.id));
    const challenge = await makeChallenge('api-poor');
    const res = await api('POST', '/markets', {
      token: alice.token,
      body: { challenge: challenge.slug, dueAt: inDays(30).toISOString(), collateralMicro: '300000000' },
    });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('insufficient_balance');
    expect(await balanceOf(alice.account.id)).toBe(250n * UNIT);
  });

  it('GET /verifiers says the least and the most', async () => {
    await makeVerifier('lean');
    const res = await api('GET', '/verifiers');
    expect(res.body.marketCollateralMicro).toBe('100000000');
    expect(res.body.maxMarketCollateralMicro).toBe('500000000');
  });
});

describe('F-386: a market that waits for a check keeps the chosen collateral', () => {
  async function checking() {
    const made = await makeVerifier('lean');
    const [verifier] = await db
      .update(verifiers)
      .set({ manifest: standInChecking })
      .where(eq(verifiers.id, made.id))
      .returning();
    const challenge = await makeChallenge('collatz', verifier.id);
    return { verifier, challenge, pair: { challengeId: challenge.id, verifierId: verifier.id } };
  }
  const ask = (token: string, challenge: string, collateralMicro?: string, dueAt = inDays(30).toISOString()) =>
    api('POST', '/markets', { token, body: { challenge, dueAt, collateralMicro } });

  it('stores it, charges nothing while it waits, and pays exactly it when the market opens', async () => {
    const { challenge, pair } = await checking();
    const alice = await personWithToken('alice');
    await clearMarketGift(alice.account.id);
    const pending = await ask(alice.token, challenge.slug, '300000000');
    expect(pending.status).toBe(202);
    expect(pending.body.collateralMicro).toBe('300000000');
    const [row] = await db.select().from(pendingMarkets);
    expect(row.collateralMicro).toBe(300n * UNIT);
    expect(await balanceOf(alice.account.id)).toBe(STARTING_MICRO);
    expect((await api('GET', `/pending-markets/${pending.body.id}`)).body.collateralMicro).toBe('300000000');

    await decideCheck(db, pair, { verdict: 'passed', reason: 'ok' });
    const [market] = await db.select().from(markets);
    expect(market.collateralMicro).toBe(300n * UNIT);
    expect(market.b / (300_000_000 / Math.LN2)).toBeCloseTo(1, 12);
    expect(await balanceOf(alice.account.id)).toBe(STARTING_MICRO - 300n * UNIT);
    expect(await totalBalance()).toBe(STARTING_MICRO);
    expect((await api('GET', `/pending-markets/${pending.body.id}`)).body).toMatchObject({
      status: 'opened',
      collateralMicro: '300000000',
    });
  });

  it('without one it takes the usual collateral as it is when it opens; with a limit broken it is refused at once', async () => {
    const { challenge, pair } = await checking();
    const alice = await personWithToken('alice');
    await clearMarketGift(alice.account.id);
    const usual = await ask(alice.token, challenge.slug);
    expect(usual.status).toBe(202);
    expect(usual.body.collateralMicro).toBe('100000000');
    expect((await db.select().from(pendingMarkets))[0].collateralMicro).toBeNull();
    for (const asked of ['99999999', '500000001']) {
      const refused = await ask(alice.token, challenge.slug, asked, inDays(40).toISOString());
      expect(refused.status).toBe(400);
      expect(refused.body.error.code).toBe('invalid_collateral');
    }
    expect(await db.select().from(pendingMarkets)).toHaveLength(1);
    await decideCheck(db, pair, { verdict: 'passed', reason: 'ok' });
    expect((await db.select().from(markets))[0].collateralMicro).toBe(100n * UNIT);
  });

  it('is refused when the balance is below it, and fails when the creator cannot pay it at opening', async () => {
    const { challenge, pair } = await checking();
    const alice = await personWithToken('alice');
    await clearMarketGift(alice.account.id);
    await db
      .update(accounts)
      .set({ balanceMicro: 250n * UNIT })
      .where(eq(accounts.id, alice.account.id));
    const refused = await ask(alice.token, challenge.slug, '300000000');
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('insufficient_balance');
    // Within the balance when asked; spent by the time it opens.
    const kept = await ask(alice.token, challenge.slug, '200000000');
    expect(kept.status).toBe(202);
    await db
      .update(accounts)
      .set({ balanceMicro: 150n * UNIT })
      .where(eq(accounts.id, alice.account.id));
    await decideCheck(db, pair, { verdict: 'passed', reason: 'ok' });
    await settlePendingMarkets(null, db);
    expect((await api('GET', `/pending-markets/${kept.body.id}`)).body).toMatchObject({
      status: 'failed',
      reason: 'insufficient_balance',
    });
    expect(await db.select().from(markets)).toEqual([]);
    expect(await balanceOf(alice.account.id)).toBe(150n * UNIT);
  });
});

describe('#429: the gift covers the standard part of any collateral', () => {
  it('charges only the excess and refuses a required gift after it has been used', async () => {
    const { account: creator, token } = await personWithToken('alice');
    const treasuryId = await givenGiftTreasury(2n);
    const usual = marketCollateralMicro();
    const extra = 50n * UNIT;
    const before = await totalBalance();
    const challenge = await makeChallenge('gifted-depth');
    const ask = (days: number, requireGift: boolean) =>
      api('POST', '/markets', {
        token,
        body: { challenge: challenge.slug, dueAt: inDays(days), collateralMicro: String(usual + extra), requireGift },
      });

    expect(await ask(30, true)).toMatchObject({
      status: 201,
      body: { gifted: true, collateralMicro: String(usual + extra), sponsoredCollateralMicro: String(usual) },
    });
    const [market] = await db.select().from(markets);
    expect(market.collateralSponsorId).toBe(treasuryId);
    expect(await balanceOf(market.makerAccountId)).toBe(usual + extra);
    expect(await balanceOf(creator.id)).toBe(STARTING_MICRO - extra);
    expect(await balanceOf(treasuryId)).toBe(usual);
    expect(await totalBalance()).toBe(before);

    expect(await ask(60, true)).toMatchObject({ status: 409, body: { error: { code: 'market_gift_unavailable' } } });
    expect(await balanceOf(creator.id)).toBe(STARTING_MICRO - extra);
    expect(await db.select().from(markets)).toHaveLength(1);
    expect((await api('GET', '/me', { token })).body.freeMarketCreations).toBe(0);
  });

  it('retains the gift and both balances when the creator cannot pay the excess', async () => {
    const creator = await makeTrader('creator', 49n * UNIT, 1);
    const treasuryId = await givenGiftTreasury(0n);
    const usual = marketCollateralMicro();
    const existing = 30n * UNIT;
    await db.transaction((tx) => credit(tx, treasuryId, existing, 'grant'));
    const before = await totalBalance();
    await expect(open(creator.id, usual + 50n * UNIT)).rejects.toMatchObject({ code: 'insufficient_balance' });
    expect(await db.select().from(markets)).toHaveLength(0);
    expect(await balanceOf(creator.id)).toBe(49n * UNIT);
    expect(await balanceOf(treasuryId)).toBe(existing);
    expect(await totalBalance()).toBe(before);
    const [account] = await db.select().from(accounts).where(eq(accounts.id, creator.id));
    expect(account.freeMarketCreations).toBe(1);

    await open(creator.id, usual + 49n * UNIT);
    expect(await balanceOf(creator.id)).toBe(0n);
    expect(await balanceOf(treasuryId)).toBe(0n);
    expect(await totalBalance()).toBe(before + usual - existing);
  });

  it('returns each contribution on void and splits the remainder on resolution', async () => {
    const creator = await makeTrader('creator', 100n * UNIT);
    const actor = await makeTrader('operator', 0n);
    const trader = await makeTrader('trader');
    const treasuryId = await givenGiftTreasury(2n);
    const usual = marketCollateralMicro();
    const extra = 50n * UNIT;
    const total = usual + extra;
    const before = await totalBalance();
    await db.update(accounts).set({ freeMarketCreations: 2 }).where(eq(accounts.id, creator.id));
    await db.update(settings).set({ value: 500 }).where(eq(settings.key, TRADE_FEE_BPS_KEY));

    const resolved = await open(creator.id, total);
    const voided = await open(creator.id, total);
    const [yes] = resolved.outcomeIds;
    const fill = await trade(trader.id, resolved.marketId, yes, 50n * UNIT, STARTING_MICRO, null, db);
    const remainder = (await balanceOf(await makerOf(resolved.marketId))) - 50n * UNIT - fill.feeMicro;
    expect(fill.feeMicro).toBeGreaterThan(0n);
    expect(total - remainder).toBeGreaterThan(fill.feeMicro);
    const creatorPart = (remainder * extra) / total;
    expect(await resolve(resolved.marketId, 'yes', null, db)).toBe(true);
    const creatorFee = (fill.feeMicro * extra) / total;
    const treasuryPart = remainder - creatorPart + fill.feeMicro - creatorFee;
    expect(await balanceOf(creator.id)).toBe(creatorPart + creatorFee);
    expect(await balanceOf(treasuryId)).toBe(treasuryPart);
    expect((await accountSettlements(creator.id, { limit: 10 }, db)).items).toMatchObject([
      { collateral: { collateralMicro: extra, returnedMicro: creatorPart } },
    ]);

    const refund = await voidMarket(voided.marketId, actor.id, 'test void', db);
    expect(refund.creatorMicro).toBe(extra);
    expect(refund.refunds).toMatchObject([{ accountId: treasuryId, refundMicro: usual }]);
    expect(await balanceOf(creator.id)).toBe(creatorPart + creatorFee + extra);
    expect(await balanceOf(treasuryId)).toBe(treasuryPart + usual);
    expect(await totalBalance()).toBe(before);
  });
});

describe('F-386: a market made the usual way is as before', () => {
  it('makeMarket’s market has the usual collateral and b, and an outcome row each side', async () => {
    const creator = await makeTrader('creator');
    const m = await makeMarket(creator.id);
    expect(m.collateralMicro).toBe(marketCollateralMicro());
    expect(m.b).toBeCloseTo(100_000_000 / Math.LN2, 4);
    expect(await db.select().from(outcomes).where(eq(outcomes.marketId, m.marketId))).toHaveLength(2);
  });
});
