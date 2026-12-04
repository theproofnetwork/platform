import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { getDb } from '@/db';
import { makerShadowFills } from '@/db/schema';
import { buildLadder, type Ladder } from '@/lib/ladder';
import { BeyondLadderError, orderCostMicro } from '@/lib/ladder-order';
import type { Db, Executor } from './ledger';

/**
 * Shadow mode of the ladder (issue #219, `specs/market-maker.md` section 9 step 6). For every real fill of an LMSR market the
 * engine also asks what the ladder (`lib/ladder.ts`) would have charged for the same trade, and stores both
 * (`maker_shadow_fills`), so that the claim of the spec's section 3 can be read off real trades before a ladder ever holds a
 * credit: the ladder's cash is at least the LMSR's at every fill, to the rounding of each order.
 *
 * **Nothing moves.** The shadow writes one row that nothing reads back into the engine: no balance, no ledger row, no
 * position, no price and no invariant of `AGENTS.md` depends on it. It runs in the fill's own transaction, under the
 * market's lock the engine already holds, so the rows come in the order the fills did (`seq`).
 *
 * **It can never fail a trade.** The computation is caught; so is the insert, which runs in a savepoint of its own so
 * that a database error (the table missing because the app was deployed before its migration, a row that is there
 * already) rolls back to it and not the trade. A failure is logged with a running count and the trade goes on.
 *
 * **A switch.** `LADDER_SHADOW=1` or `0` decides per deploy; unset, it is on outside production (development and tests)
 * and off in production.
 */

/** Whether fills are shadowed now. */
export function ladderShadowOn(): boolean {
  const raw = process.env.LADDER_SHADOW?.trim().toLowerCase();
  if (raw === '1' || raw === 'true' || raw === 'on') return true;
  if (raw === '0' || raw === 'false' || raw === 'off') return false;
  return process.env.NODE_ENV !== 'production';
}

let failures = 0;

/** How many shadows failed in this process since it started (or since {@link resetLadderShadowFailures}). */
export function ladderShadowFailures(): number {
  return failures;
}

/** For a test. */
export function resetLadderShadowFailures(): void {
  failures = 0;
}

interface Built {
  ladder: Ladder;
  hash: string;
}

const BUILT = new Map<number, Built>();
const BUILT_MAX = 64;

/**
 * The ladder of a market of size `b`, with its fingerprint: SHA-256 of every rung, so that a row stored under one
 * construction is not mistaken for one stored under another. Built once per `b` and kept (a market's `b` never changes).
 */
export function ladderFor(b: number): Built {
  const known = BUILT.get(b);
  if (known) return known;
  const ladder = buildLadder(b);
  const rungs = (side: readonly { size: bigint; cost: bigint }[]) => side.map((r) => `${r.size}:${r.cost}`).join(',');
  const hash = createHash('sha256')
    .update(`ladder-v1|${rungs(ladder.up)}|${rungs(ladder.down)}`)
    .digest('hex');
  if (BUILT.size >= BUILT_MAX) BUILT.delete(BUILT.keys().next().value!);
  const built = { ladder, hash };
  BUILT.set(b, built);
  return built;
}

/** What the engine knows of a fill under the market's lock, before its shares are added. */
export interface ShadowFill {
  orderId: string;
  marketId: string;
  /** The fill's number in its market: `markets.order_count` after it. */
  seq: number;
  /** `markets.b`. */
  b: number;
  /** The outcomes' share counts before the fill, YES then NO. */
  sharesBefore: readonly [bigint, bigint];
  /** 0 for YES, 1 for NO. */
  index: number;
  /** Signed: negative is a sale. */
  sharesMicro: bigint;
  /** What the LMSR charged, signed as `orders.cost_micro`. */
  lmsrCostMicro: bigint;
}

/**
 * Store what the ladder would have charged for `fill`, in the caller's transaction. Does nothing while the switch is
 * off. Never throws.
 */
export async function recordShadowFill(tx: Executor, fill: ShadowFill): Promise<void> {
  if (!ladderShadowOn()) return;
  try {
    const { ladder, hash } = ladderFor(fill.b);
    let ladderCost: bigint | null;
    try {
      ladderCost = orderCostMicro(ladder, fill.sharesBefore, fill.index, fill.sharesMicro);
    } catch (err) {
      // The ladder ends at its last rung (99%): a fill that goes past it is stored without a cost, not lost.
      if (!(err instanceof BeyondLadderError)) throw err;
      ladderCost = null;
    }
    // A savepoint: a database error here must roll back this row and not the trade around it.
    await tx.transaction(async (savepoint) => {
      await savepoint.insert(makerShadowFills).values({
        orderId: fill.orderId,
        marketId: fill.marketId,
        seq: fill.seq,
        positionMicro: fill.sharesBefore[0] - fill.sharesBefore[1],
        lmsrCostMicro: fill.lmsrCostMicro,
        ladderCostMicro: ladderCost,
        ladderHash: hash,
      });
    });
  } catch (err) {
    failures += 1;
    console.error(
      JSON.stringify({
        level: 'error',
        msg: 'ladder shadow failed; the trade went on',
        orderId: fill.orderId,
        marketId: fill.marketId,
        failures,
        error: String(err),
      }),
    );
  }
}

/** One market's shadow, for the admin read: how the ladder would have done against the LMSR on its real fills. */
export interface ShadowMarket {
  marketId: string;
  slug: string;
  status: string;
  /** The fills the market has had, and those stored with a ladder cost. */
  orders: number;
  fills: number;
  /** Fills the ladder could not take: past its last rung, stored without a ladder cost. */
  beyondLadder: number;
  /** The sum of the LMSR's costs and the ladder's, over the fills the ladder took. */
  lmsrMicro: bigint;
  ladderMicro: bigint;
  /** `ladderMicro − lmsrMicro`: what the ladder holds more than the LMSR, in micro-units. */
  differenceMicro: bigint;
  /** The lowest the running difference was after any fill: at least minus one micro-unit for each fill (rounding), if the lemma holds. */
  lowestRunningMicro: bigint;
}

/**
 * Every market with a shadow, the one with the lowest running difference first (the one to look at first), at most
 * `limit`. Read-only; the sums are over the fills the ladder took, so a market whose shadow was switched on late or
 * which went past the ladder says so in `orders`, `fills` and `beyondLadder`.
 */
export async function shadowReport(database: Db = getDb(), limit = 200): Promise<ShadowMarket[]> {
  const result = await database.execute<Record<string, unknown>>(sql`
    with running as (
      select market_id, seq, lmsr_cost_micro, ladder_cost_micro,
        sum(case when ladder_cost_micro is null then 0 else ladder_cost_micro - lmsr_cost_micro end)
          over (partition by market_id order by seq rows unbounded preceding) as running
      from maker_shadow_fills
    )
    select m.id, m.slug, m.status, m.order_count as orders,
      count(*)::int as fills,
      (count(*) filter (where r.ladder_cost_micro is null))::int as beyond,
      coalesce(sum(r.lmsr_cost_micro) filter (where r.ladder_cost_micro is not null), 0) as lmsr,
      coalesce(sum(r.ladder_cost_micro), 0) as ladder,
      coalesce(min(r.running), 0) as lowest
    from running r join markets m on m.id = r.market_id
    group by m.id
    order by min(r.running), m.created_at desc
    limit ${limit}`);
  return result.rows.map((row) => {
    const lmsr = BigInt(String(row.lmsr));
    const ladder = BigInt(String(row.ladder));
    return {
      marketId: String(row.id),
      slug: String(row.slug),
      status: String(row.status),
      orders: Number(row.orders),
      fills: Number(row.fills),
      beyondLadder: Number(row.beyond),
      lmsrMicro: lmsr,
      ladderMicro: ladder,
      differenceMicro: ladder - lmsr,
      lowestRunningMicro: BigInt(String(row.lowest)),
    };
  });
}
