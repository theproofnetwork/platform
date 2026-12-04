import { asc, eq } from 'drizzle-orm';
import { getDb } from '@/db';
import { markets, outcomes } from '@/db/schema';
import { buildBook, lossMicro, maxLossMicro, reserveMicro, type Book, type BookState } from '@/lib/book';
import { BeyondBookError, bookValueMicro } from '@/lib/book-order';
import { decodeBook } from '@/lib/book-params';
import { UUID } from '@/lib/paths';
import { EngineError } from './errors';
import type { Db } from './ledger';
import { BOOK_TYPE } from './makers/book';

/**
 * What a book market's maker stands to lose, for an admin (issue #219, `specs/market-maker.md` 3.4 and 7.1). Read only:
 * it is the book's own functions (`lib/book.ts`) applied to the share counts and the levels the market stored, under
 * no lock, so it is a snapshot; no balance, ledger row or position is written, and nothing here moves money.
 *
 * - `lossMicro`: what the maker loses if the worse outcome wins now, `|d| − cash` (negative: it is ahead). The spec's
 *   exposure.
 * - `reserveMicro`: the most it can lose from here, whatever is traded next: the loss it carries plus what the levels it
 *   still posts could add. One reserve for both sides, at most `maxLossMicro`.
 * - `postedMicro`: what those levels could add, `reserve − max(loss, 0)`.
 * - `maxLossMicro`: `b·ln 2`, rounded up; the creator's collateral covers it (invariant 4), so `collateralMicro −
 *   reserveMicro` is never negative.
 *
 * `cash` is not read from the maker's account: it is the chord of the stored levels at the position, rounded up
 * as the engine's pool is (`lib/book-order.ts`), which the money check holds the account to within a micro-unit an order.
 */

export interface BookExposure {
  marketId: string;
  slug: string;
  status: string;
  /** What the creator (or the treasury) put in. */
  collateralMicro: bigint;
  maxLossMicro: bigint;
  /** Net YES shares the maker has sold (negative: NO). */
  positionMicro: bigint;
  /** What it holds for that position, pairs set aside. */
  cashMicro: bigint;
  lossMicro: bigint;
  reserveMicro: bigint;
  postedMicro: bigint;
  /** Levels in all, and how many of them the position has entered (a traded level: filled in whole or in part). */
  levels: { total: number; traded: number };
}

/** The levels a market stored, or the book `b` gives for one that stored none (as the maker reads it). */
function bookOf(b: number, params: string | null): Book {
  try {
    return params ? decodeBook(params, b) : buildBook(b);
  } catch (err) {
    throw new EngineError('invalid_market', `the book of this market cannot be read: ${(err as Error).message}`);
  }
}

/** How many levels the position has entered: an up level it has passed the start of, or a down level likewise. */
function tradedLevels(book: Book, d: bigint): number {
  const count = (levels: Book['up'], moved: bigint) => {
    let start = 0n;
    let n = 0;
    for (const level of levels) {
      if (start < moved) n += 1;
      start += level.size;
    }
    return n;
  };
  return d >= 0n ? count(book.up, d) : count(book.down, -d);
}

/** The exposure of a book market, by id or slug; `null` when there is no such market or it has no book. */
export async function bookExposure(ref: string, database: Db = getDb()): Promise<BookExposure | null> {
  const [market] = await database
    .select()
    .from(markets)
    .where(UUID.test(ref.toLowerCase()) ? eq(markets.id, ref.toLowerCase()) : eq(markets.slug, ref));
  if (!market || market.maker !== BOOK_TYPE) return null;
  const rows = await database
    .select()
    .from(outcomes)
    .where(eq(outcomes.marketId, market.id))
    .orderBy(asc(outcomes.ordinal));
  if (rows.length !== 2) throw new EngineError('invalid_market', `market ${market.id} has ${rows.length} outcomes`);
  const book = bookOf(market.b, market.makerParams);
  const q: [bigint, bigint] = [rows[0].sharesMicro, rows[1].sharesMicro];
  const d = q[0] - q[1];
  const low = q[0] < q[1] ? q[0] : q[1];
  let cash: bigint;
  try {
    cash = bookValueMicro(book, q) - low;
  } catch (err) {
    if (!(err instanceof BeyondBookError)) throw err;
    // A position past the last level cannot be traded into (the maker refuses it), so only a hand-edited market is here.
    throw new EngineError('invalid_market', 'the position of this market is past the last level of its book');
  }
  const state: BookState = { d, cash };
  const loss = lossMicro(state);
  const reserve = reserveMicro(book, state);
  return {
    marketId: market.id,
    slug: market.slug,
    status: market.status,
    collateralMicro: market.collateralMicro,
    maxLossMicro: maxLossMicro(market.b),
    positionMicro: d,
    cashMicro: cash,
    lossMicro: loss,
    reserveMicro: reserve,
    postedMicro: reserve - (loss > 0n ? loss : 0n),
    levels: { total: book.up.length + book.down.length, traded: tradedLevels(book, d) },
  };
}
