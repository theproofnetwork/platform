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
 * - the fade state: NOT in the contract yet (branch `claude/219-book-fade`). {@link BookJson.fade} is what this file
 *   expects it to be, and until it is there the maker is shown as quoting the whole book, which is what it does.
 * - the maker's exposure: `GET /admin/markets/{id}/book` (this branch), and the settings `GET`/`PATCH /admin/settings`
 *   with `bookFade`, `defaultMarketMaker` (this branch adds `bookFade`).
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
  /** Not in the contract yet: what the fade engine will report about the maker. */
  fade?: { mode: FadeMode; phase: MakerPhase; withdrawn: number };
}

/** What the depth view draws. */
export interface BookView {
  marketId: string;
  hasBook: boolean;
  depth: DepthInput;
  maker: MakerStateInfo;
}

/** The maker's state while no fade engine reports one: it quotes every level it has, and fading is off. */
export const QUOTING: MakerStateInfo = { mode: 'off', phase: 'quoting', withdrawn: 0 };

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
    maker: json.fade ?? QUOTING,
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

/** The wire form of `S.AdminMarketBook`. */
export interface BookExposureJson {
  marketId: string;
  slug: string;
  status: string;
  collateralMicro: string;
  maxLossMicro: string;
  positionMicro: string;
  cashMicro: string;
  lossMicro: string;
  reserveMicro: string;
  postedMicro: string;
  levels: { total: number; traded: number };
}

export async function fetchBookExposure(marketId: string, signal?: AbortSignal): Promise<BookExposureJson> {
  return getJson<BookExposureJson>(`/api/v1/admin/markets/${marketId}/book`, signal);
}

/** The wire form of `S.AdminSettings`, the part the maker controls use. */
export interface MakerSettingsJson {
  defaultMarketMaker: string;
  bookFade: FadeMode;
  allowed: { defaultMarketMaker: string[]; bookFade: FadeMode[] };
}

export const fetchMakerSettings = (signal?: AbortSignal) =>
  getJson<MakerSettingsJson>('/api/v1/admin/settings', signal);

/** Changes one maker setting; the others stay. Throws the API's message when it refuses. */
export async function patchMakerSettings(
  patch: Partial<Pick<MakerSettingsJson, 'defaultMarketMaker' | 'bookFade'>>,
): Promise<MakerSettingsJson> {
  const res = await fetch('/api/v1/admin/settings', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(patch),
  });
  const body = (await res.json().catch(() => null)) as (MakerSettingsJson & { error?: { message?: string } }) | null;
  if (!res.ok || !body) throw new Error(body?.error?.message ?? `request failed (${res.status})`);
  return body;
}
