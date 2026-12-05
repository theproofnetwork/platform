import type { DepthInput, DepthLevel } from '@/lib/book-depth';
import type { FadeMode, MakerPhase, MakerStateInfo } from '@/lib/maker-state';

/**
 * Everything the book's depth view and its admin controls read from the server (issue #219), in one place: the wire
 * shapes, the fetches and the mapping into what the components draw. The engine branches this is built against are
 * still moving; when one of them changes a shape, this file is what changes.
 *
 * Built against:
 * - the depth and `hasBook`: `GET /markets/{id}/book` and `Market.hasBook`, the limit orders branch
 *   (`claude/219-limit-orders`, 032530b9): `BookLevel { level, makerMicro, othersMicro, ownMicro }`, asks cheapest
 *   first, bids dearest first, a sum of other accounts' orders and never who, `ownMicro` `"0"` signed out.
 * - the fade: `claude/219-book-fade` (68bd4c7e). The admin side is its `GET`/`PATCH /admin/book-fade` and
 *   `/admin/book-fade/{id}` (state `whole`, `faded` or `layered`; the money numbers of one market). The public state
 *   is `Market.makerState` ({@link MakerStateJson}); a taken-back level shows on the depth as a level with nothing from
 *   the maker. While the field is absent the maker is shown as quoting the whole book.
 * - `default_market_maker`: `GET`/`PATCH /admin/settings`.
 */

export interface BookLevelJson {
  level: number;
  makerMicro: string;
  othersMicro: string;
  ownMicro: string;
}

/** The wire form of `S.Book`. */
export interface BookJson {
  marketId: string;
  hasBook: boolean;
  asks: BookLevelJson[];
  bids: BookLevelJson[];
}

/** The fade engine's word for the maker's book: `whole`, some levels out (`faded`), or re-anchored (`layered`). */
export type FadeState = 'whole' | 'faded' | 'layered';

/** The fade's state as the page words it. A `layered` maker offers its levels again, around today's price. */
const PHASE: Record<FadeState, MakerPhase> = { whole: 'quoting', faded: 'stepped_back', layered: 'returning' };

/** What the depth view draws. */
export interface BookView {
  marketId: string;
  hasBook: boolean;
  depth: DepthInput;
}

/** `Market.makerState`: only on a market with a book. */
export interface MakerStateJson {
  state: FadeState;
  since: string | null;
  reason: 'real_depth' | 'reanchored' | null;
}

/** The maker's state while nothing reports one: it quotes every level it has. */
export const QUOTING: MakerStateInfo = { phase: 'quoting', withdrawn: 0 };

/** What the page says about the maker, from `Market.makerState`. */
export function makerInfo(state: MakerStateJson | undefined | null): MakerStateInfo {
  return state ? { phase: PHASE[state.state] ?? 'quoting', withdrawn: 0 } : QUOTING;
}

const levelOf = (row: BookLevelJson): DepthLevel => ({
  level: row.level,
  makerMicro: BigInt(row.makerMicro),
  othersMicro: BigInt(row.othersMicro),
  ownMicro: BigInt(row.ownMicro),
});

export function toBookView(json: BookJson): BookView {
  return {
    marketId: json.marketId,
    hasBook: json.hasBook,
    depth: { asks: json.asks.map(levelOf), bids: json.bids.map(levelOf) },
  };
}

/** Whether a market has a book: the API says so (`hasBook`); older answers carry only the maker's type. */
export function marketHasBook(market: { hasBook?: boolean; maker?: string }): boolean {
  return market.hasBook ?? market.maker === 'book';
}

async function getJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  // With the session, so that a signed-in viewer's own orders are marked (`ownMicro`).
  const res = await fetch(url, { credentials: 'same-origin', signal });
  if (!res.ok) throw new Error(`request failed (${res.status})`);
  return res.json() as Promise<T>;
}

/** A market's depth by level: `GET /markets/{id}/book`. */
export async function fetchBook(marketId: string, signal?: AbortSignal): Promise<BookView> {
  return toBookView(await getJson<BookJson>(`/api/v1/markets/${marketId}/book`, signal));
}

// -- the admin's side -----------------------------------------------------------

/** The part of `S.AdminBookFadeMarket` the panel shows: one market's fade and the money numbers. */
export interface BookFadeMarketJson {
  marketId: string;
  applies: boolean;
  mode: FadeMode;
  modeSource: 'setting' | 'market';
  setting: FadeMode;
  state: FadeState;
  rule: { bandTicks: number; outPct: number; inPct: number; holdSeconds: number };
  depth: { bStarMicro: number; realBMicro: number; makerBMicro: number };
  money: {
    budgetMicro: string;
    exposureMicro: string;
    postedReserveMicro: string;
    reserveMicro: string;
    headroomMicro: string;
  };
  levels: { status: string }[];
  pending: unknown[];
}

export const fetchBookFadeMarket = (marketId: string, signal?: AbortSignal) =>
  getJson<BookFadeMarketJson>(`/api/v1/admin/book-fade/${marketId}`, signal);

/** One market's own mode (`null`: back to the setting). */
export const patchBookFadeMarket = (marketId: string, mode: FadeMode | null) =>
  sendJson<BookFadeMarketJson>(`/api/v1/admin/book-fade/${marketId}`, { mode });

/** The part of `S.AdminBookFade` the panel uses. */
export interface BookFadeSettingsJson {
  mode: FadeMode;
}

export const fetchBookFadeSettings = (signal?: AbortSignal) =>
  getJson<BookFadeSettingsJson>('/api/v1/admin/book-fade', signal);

export const patchBookFadeSettings = (mode: FadeMode) =>
  sendJson<BookFadeSettingsJson>('/api/v1/admin/book-fade', { mode });

/** The part of `S.AdminSettings` the panel uses. */
export interface MakerSettingsJson {
  defaultMarketMaker: string;
  allowed: { defaultMarketMaker: string[] };
}

export const fetchMakerSettings = (signal?: AbortSignal) =>
  getJson<MakerSettingsJson>('/api/v1/admin/settings', signal);

export const patchDefaultMaker = (defaultMarketMaker: string) =>
  sendJson<MakerSettingsJson>('/api/v1/admin/settings', { defaultMarketMaker });

/** A `PATCH`: the new state, or an error with the API's message. */
async function sendJson<T>(url: string, patch: unknown): Promise<T> {
  const res = await fetch(url, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(patch),
  });
  const body = (await res.json().catch(() => null)) as (T & { error?: { message?: string } }) | null;
  if (!res.ok || !body) throw new Error(body?.error?.message ?? `request failed (${res.status})`);
  return body;
}
