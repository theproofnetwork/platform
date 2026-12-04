import { desc, eq } from 'drizzle-orm';
import { getDb } from '@/db';
import { accounts, settings, type Account } from '@/db/schema';
import { CREATOR_FEE_SHARE_BPS, TRADE_FEE_BPS } from '@/lib/fee';
import { ApiError } from './api/errors';
import * as events from './events';
import type { Db, Executor } from './ledger';
import { DEFAULT_MAKER_TYPE, isMakerType, makerTypes } from './makers';

/**
 * Settings an admin changes without a deploy (issue #408), kept in the `settings` table: one row per key, a JSON
 * value. This module alone knows the keys, their types and their defaults; a key with no row has its default, and a
 * row that is not a valid value (written by hand) counts as the default too, so a mistake in the database can't stop
 * trading. Nothing is cached: a change applies on the next request, on every Worker.
 *
 * Every change goes through `PATCH /api/v1/admin/settings` (admin scope), and is in the `events` log as
 * `settings.changed`, under the admin. The row keeps who made the last change and when.
 *
 * - `default_market_maker`: the type a market opened from now on gets (`makers/`). Markets keep the type they opened with.
 * - `trade_fee_bps`: the fee on the cash of every trade, in basis points (`lib/fee.ts`). 0 until it is set.
 * - `creator_fee_share_bps`: the share of the fees a market's creator gets on top of its loss repaid, at most 50%.
 *   Stored on a market when it opens, so a change touches only the markets opened after it.
 * - `book_fade`: `off` or `auto` (issue #219, `specs/market-maker.md` 7.1): whether a book's maker may step back from the
 *   levels near the price when people's resting orders give the depth. `off` until an admin sets it. Applies to every
 *   book market, now. The fade engine reads it.
 */

export const DEFAULT_MARKET_MAKER_KEY = 'default_market_maker';
export const TRADE_FEE_BPS_KEY = 'trade_fee_bps';
export const CREATOR_FEE_SHARE_BPS_KEY = 'creator_fee_share_bps';
export const BOOK_FADE_KEY = 'book_fade';

export const BOOK_FADE_MODES = ['off', 'auto'] as const;
export type BookFadeMode = (typeof BOOK_FADE_MODES)[number];

async function valueOf(database: Executor, key: string): Promise<unknown> {
  const [row] = await database.select({ value: settings.value }).from(settings).where(eq(settings.key, key));
  return row?.value;
}

const wholeBetween = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;

export const isTradeFeeBps = (value: unknown): value is number =>
  wholeBetween(value, TRADE_FEE_BPS.min, TRADE_FEE_BPS.max);
export const isCreatorFeeShareBps = (value: unknown): value is number =>
  wholeBetween(value, CREATOR_FEE_SHARE_BPS.min, CREATOR_FEE_SHARE_BPS.max);

export const isBookFadeMode = (value: unknown): value is BookFadeMode =>
  typeof value === 'string' && (BOOK_FADE_MODES as readonly string[]).includes(value);

/** The type of maker a market opened now gets. */
export async function getDefaultMarketMaker(database: Executor = getDb()): Promise<string> {
  const value = await valueOf(database, DEFAULT_MARKET_MAKER_KEY);
  return typeof value === 'string' && isMakerType(value) ? value : DEFAULT_MAKER_TYPE;
}

/** The fee on every trade now, in basis points of its cash (`lib/fee.ts`). */
export async function getTradeFeeBps(database: Executor = getDb()): Promise<number> {
  const value = await valueOf(database, TRADE_FEE_BPS_KEY);
  return isTradeFeeBps(value) ? value : TRADE_FEE_BPS.default;
}

/** The creator's share of the fees a market opened now gets, in basis points. */
export async function getCreatorFeeShareBps(database: Executor = getDb()): Promise<number> {
  const value = await valueOf(database, CREATOR_FEE_SHARE_BPS_KEY);
  return isCreatorFeeShareBps(value) ? value : CREATOR_FEE_SHARE_BPS.default;
}

/** Whether the book's maker may step back from levels that people's orders cover (`off` until an admin says `auto`). */
export async function getBookFade(database: Executor = getDb()): Promise<BookFadeMode> {
  const value = await valueOf(database, BOOK_FADE_KEY);
  return isBookFadeMode(value) ? value : 'off';
}

export interface SettingsView {
  defaultMarketMaker: string;
  tradeFeeBps: number;
  creatorFeeShareBps: number;
  bookFade: BookFadeMode;
  /** What each setting may be set to. */
  allowed: {
    defaultMarketMaker: string[];
    tradeFeeBps: { min: number; max: number };
    creatorFeeShareBps: { min: number; max: number };
    bookFade: BookFadeMode[];
  };
  /** When any setting last changed; `null` while none ever has (every setting has its default). */
  updatedAt: Date | null;
  /** The handle of the admin who made that change; `null` if none, or their account is gone. */
  updatedBy: string | null;
}

/** Every setting as it is now, what each may be, and who last changed one. */
export async function getSettings(database: Db = getDb()): Promise<SettingsView> {
  const [last] = await database
    .select({ updatedAt: settings.updatedAt, handle: accounts.handle })
    .from(settings)
    .leftJoin(accounts, eq(accounts.id, settings.updatedBy))
    .orderBy(desc(settings.updatedAt))
    .limit(1);
  return {
    defaultMarketMaker: await getDefaultMarketMaker(database),
    tradeFeeBps: await getTradeFeeBps(database),
    creatorFeeShareBps: await getCreatorFeeShareBps(database),
    bookFade: await getBookFade(database),
    allowed: {
      defaultMarketMaker: makerTypes(),
      tradeFeeBps: { min: TRADE_FEE_BPS.min, max: TRADE_FEE_BPS.max },
      creatorFeeShareBps: { min: CREATOR_FEE_SHARE_BPS.min, max: CREATOR_FEE_SHARE_BPS.max },
      bookFade: [...BOOK_FADE_MODES],
    },
    updatedAt: last?.updatedAt ?? null,
    updatedBy: last?.handle ?? null,
  };
}

export interface SettingsPatch {
  defaultMarketMaker?: string;
  tradeFeeBps?: number;
  creatorFeeShareBps?: number;
  bookFade?: BookFadeMode;
}

function refuse(message: string): never {
  throw new ApiError(400, 'validation_error', message);
}

/**
 * Changes the settings given, for `by`, an admin; the others stay. Refuses a value that isn't allowed (the API's schema
 * checks the shape first), and nothing changes then. Returns every setting as it is then. Nothing given changes
 * nothing and logs nothing.
 */
export async function updateSettings(
  patch: SettingsPatch,
  by: Account,
  database: Db = getDb(),
  now: Date = new Date(),
): Promise<SettingsView> {
  const changes: [string, string | number][] = [];
  if (patch.defaultMarketMaker !== undefined) {
    if (!isMakerType(patch.defaultMarketMaker)) {
      refuse(`defaultMarketMaker is one of ${makerTypes().join(', ')}, not "${patch.defaultMarketMaker}"`);
    }
    changes.push([DEFAULT_MARKET_MAKER_KEY, patch.defaultMarketMaker]);
  }
  if (patch.tradeFeeBps !== undefined) {
    if (!isTradeFeeBps(patch.tradeFeeBps)) {
      refuse(`tradeFeeBps is a whole number from ${TRADE_FEE_BPS.min} to ${TRADE_FEE_BPS.max}`);
    }
    changes.push([TRADE_FEE_BPS_KEY, patch.tradeFeeBps]);
  }
  if (patch.creatorFeeShareBps !== undefined) {
    if (!isCreatorFeeShareBps(patch.creatorFeeShareBps)) {
      refuse(`creatorFeeShareBps is a whole number from ${CREATOR_FEE_SHARE_BPS.min} to ${CREATOR_FEE_SHARE_BPS.max}`);
    }
    changes.push([CREATOR_FEE_SHARE_BPS_KEY, patch.creatorFeeShareBps]);
  }
  if (patch.bookFade !== undefined) {
    if (!isBookFadeMode(patch.bookFade)) {
      refuse(`bookFade is one of ${BOOK_FADE_MODES.join(', ')}, not "${patch.bookFade}"`);
    }
    changes.push([BOOK_FADE_KEY, patch.bookFade]);
  }
  if (changes.length > 0) {
    // Together: a request that sets several sets all or none.
    await database.transaction(async (tx) => {
      for (const [key, value] of changes) {
        await tx
          .insert(settings)
          .values({ key, value, updatedAt: now, updatedBy: by.id })
          .onConflictDoUpdate({ target: settings.key, set: { value, updatedAt: now, updatedBy: by.id } });
      }
    });
    events.log('settings.changed', { accountId: by.id });
  }
  return getSettings(database);
}
