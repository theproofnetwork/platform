import type { ChallengePresentationView } from '@/lib/contract';
import type { Prize } from '@/lib/prizes';
/**
 * The JSON shapes of the `/api/v1` market endpoints, as a browser receives
 * them: money as decimal strings, times as ISO strings. The Zod schemas in
 * `server/api/schemas.ts` are the source; these mirror their wire form.
 */

import type { MarketKind } from '@/lib/market-kinds';
import type { ReferenceJson } from '@/lib/reference-price';

export type OutcomeLabel = 'yes' | 'no';

export interface MarketJson {
  id: string;
  slug: string;
  /** Its page, absolute. */
  url: string;
  kind: MarketKind;
  /** `tags`: its problem's (`lib/tags.ts`). */
  /** `number`: its short id, written `P<number>` (issue #38). */
  problem: { id: string; number: number; slug: string; title: string; url: string; tags: string[] };
  /** The shorthand among its problem's markets: "by 31 Jan 2027". */
  label: string;
  /** The market as a question on its own. */
  question: string;
  /** `open` past its due date is shown as closed: trading stopped, verdicts still coming. `voided`: ended by an admin. */
  status: 'open' | 'closed' | 'resolved' | 'voided';
  /** Whoever opened it is banned (issue #80). */
  creatorBanned: boolean;
  /** `description` is left out of summaries (`view=summary`). */
  challenge: {
    id: string;
    slug: string;
    title: string;
    /** Whoever made it is banned (issue #80). */
    creatorBanned: boolean;
    description?: string | null;
    sourceUrl: string | null;
    /** What decides: the verifier's field values, and a repository at a commit if it wants one. */
    locator: { git: { repoUrl: string; commit: string } | null; params: Record<string, unknown> };
    /** The copy the platform took and every run uses; null for challenges from before snapshots. */
    snapshot: { commit: string; sha256: string; bundleSha256: string } | null;
    /** The browsable copy of its repository's text files (#148); null when none was kept. */
    sources: { sha256: string; page: string; url: string } | null;
    /** When it was created, which is when its snapshot was taken. */
    createdAt: string;
  };
  verifier: {
    id: string;
    slug: string;
    name: string;
    /** Pinned: the repository at a commit with its content hash, its folder, and the image by digest. */
    locator: { git: { repoUrl: string; commit: string; sha256: string }; folder: string; image: string };
    /** Checked and maintained by the platform. */
    official: boolean;
    /** What it checks with at its commit, by tool (issue #79). */
    versions: Record<string, string>;
    challengePresentation?: ChallengePresentationView;
  };
  dueAt: string;
  /** The market maker that prices it (`lib/maker-ui.ts` says what a page shows for it), fixed when it opened (#408). */
  maker: string;
  /** Whether it takes limit orders and has a depth to show: its maker is a book (#219). The API always sends it. */
  hasBook?: boolean;
  /** A book maker's state: all its levels, some taken back, or re-anchored (#219). Only on a market with a book. */
  /**
   * The stored text of a book market's levels when it is short (the recipe, `lib/book-params.ts`, or a book that
   * faded, `lib/book-fade-params.ts`): the trade box and the timeline build the book from it, as the server does.
   * Absent on other markets and on a book stored as its levels written out.
   */
  makerParams?: string;
  makerState?: {
    state: 'whole' | 'faded' | 'layered';
    since: string | null;
    reason: 'real_depth' | 'reanchored' | null;
  };
  b: number;
  collateralMicro: string;
  gifted: boolean;
  sponsoredCollateralMicro: string;
  /** The share of the fees left after the creator's loss is repaid that the creator gets, in basis points (#408). */
  creatorFeeShareBps: number;
  outcomes: { id: string; label: OutcomeLabel; sharesMicro: string; price: number }[];
  /** Its reference price after the latest fill and what it was made of (#219); `null`/absent: the pages read the maker's price. */
  reference?: ReferenceJson | null;
  volumeMicro: string;
  orderCount: number;
  lastTradeAt: string | null;
  resolvedOutcome: OutcomeLabel | null;
  resolvedAt: string | null;
  solution: { submissionId: string; handle: string } | null;
  /** Past its due date, held by a submission that couldn't finish: it may be submitted again until then (issue #85). */
  resubmitUntil: string | null;
  /** Paused by an admin, and why (issue #16): no trading, submissions held, no verdict until resumed. */
  pause?: { since: string; reason: string } | null;
  /** Voided by an admin, and why: ended without an outcome, traders refunded. */
  voided?: { at: string; reason: string } | null;
  createdAt: string;
}

/** A comment with the problem it is on: `S.CommentEntry` (`GET /comments`, `GET /comments/{id}`). */
/**
 * The market picked in the trade box: the only one, or the one with `id`.
 * With several and none picked, `null`: the page opens on all of them alike.
 */
export function pickedMarket(markets: MarketJson[], id: string | null): MarketJson | null {
  if (markets.length === 1) return markets[0];
  return markets.find((m) => m.id === id) ?? null;
}

export interface CommentEntryJson {
  id: string;
  url: string;
  parentId: string | null;
  body: string;
  createdAt: string;
  problem: { id: string; number: number; slug: string; title: string; url: string };
  /** Written by an AI agent: an agent's account, or sent with an API key (#262). */
  agent: boolean;
  /** Up votes minus down votes (#365). */
  score: number;
  author: { handle: string; displayName: string; isBot: boolean; official: boolean; url: string };
}

/** The wire form of `S.Problem`: a problem and every market on it, the soonest due first. */
export interface ProblemJson {
  id: string;
  /** Its short id, written `P<number>` (issue #38). */
  number: number;
  slug: string;
  /** Its page, absolute: `/problems/<number>`. */
  url: string;
  /** The short link to share it by: `/p/<slug>`. */
  shareUrl: string;
  title: string;
  description: string | null;
  prize?: Prize | null;
  /** Labels to find it by (`lib/tags.ts`). */
  tags: string[];
  /** What its markets ask together: "Twin primes solved by …?". */
  question: string;
  markets: MarketJson[];
  followerCount: number;
  traderCount: number;
  /** Who opened it; null for the platform. */
  creator: { handle: string; official: boolean; url: string } | null;
  createdAt: string;
}

export interface QuoteJson {
  marketId: string;
  outcome: OutcomeLabel;
  sharesMicro: string;
  /** The trade alone, without its fee. */
  costMicro: string;
  /** The fee on top of a buy and out of a sell's proceeds (#408); `"0"` while there is none. */
  feeMicro?: string;
  priceBefore: number;
  priceAfter: number;
  /** The YES and NO pairs the order closes, and what they pay (#218); `"0"` for a quote asked without credentials. */
  redeemedPairsMicro?: string;
  redeemPayoutMicro?: string;
  /** The largest order of this kind the maker still takes, signed like `sharesMicro` (the book, #219); null for the LMSR. */
  maxSharesMicro?: string | null;
}

export interface FillJson {
  id: string;
  outcome: OutcomeLabel;
  /** The market's reference price after this fill, YES whatever `outcome` is (#219); `null`/absent for an older fill. */
  referencePrice?: number | null;
  /** An AI agent's trade: sent with an API key, or by an agent's account (#262). Absent on a fill made in the page. */
  agent?: boolean;
  sharesMicro: string;
  costMicro: string;
  priceBefore: number;
  priceAfter: number;
  createdAt: string;
}

export interface PositionJson {
  marketId: string;
  marketSlug: string;
  marketLabel: string;
  problemId: string;
  problemNumber: number;
  problemSlug: string;
  problemTitle: string;
  marketStatus: MarketJson['status'];
  outcome: OutcomeLabel;
  sharesMicro: string;
  /** What the shares held cost (`lib/cost-basis.ts`). */
  costBasisMicro: string;
  price: number;
  markMicro: string;
  saleValueMicro: string | null;
}

/** What selling it all now would gain or lose against what it cost; `null` once the market no longer trades. */
export function positionChange(p: PositionJson): bigint | null {
  return p.saleValueMicro === null ? null : BigInt(p.saleValueMicro) - BigInt(p.costBasisMicro);
}

/**
 * The YES price a fill left behind (`after`), or found. A fill's `priceBefore` and `priceAfter` are the price of
 * the outcome traded, so a NO fill's are turned over: a NO buy that takes NO from 50% to 63.5% took YES from 50%
 * to 36.5%. Everything that shows a market's price shows YES (issue #384).
 */
export function yesOf(
  f: Pick<FillJson, 'outcome' | 'priceBefore' | 'priceAfter' | 'referencePrice'>,
  after: boolean,
): number {
  // The market's price after a fill is its reference price when it has one (issue #219), already YES.
  if (after && f.referencePrice != null) return f.referencePrice;
  const p = after ? f.priceAfter : f.priceBefore;
  return f.outcome === 'yes' ? p : 1 - p;
}

/**
 * The YES price of several markets on one timeline: the due dates of one
 * question, for one chart. Every point is a moment something changed in one
 * of them; each market's price is the one in force then, or `null` before it
 * opened and after it ended (resolved, or past its due date), so its line has
 * a start and an end. A resolved market ends at its verdict's price.
 */
export function dueDateHistory(series: { market: MarketJson; fills: FillJson[] }[]): ChartPointJson[] {
  const tracks = series.map(({ market, fills }) => {
    const open =
      fills.length > 0 ? yesOf(fills[0], false) : (market.outcomes.find((o) => o.label === 'yes')?.price ?? 0.5);
    const events: [number, number][] = [[Date.parse(market.createdAt), open]];
    for (const f of fills) events.push([Date.parse(f.createdAt), yesOf(f, true)]);
    const last = events[events.length - 1][1];
    const end =
      market.status === 'resolved' && market.resolvedAt
        ? Date.parse(market.resolvedAt)
        : market.status === 'voided' && market.voided
          ? Date.parse(market.voided.at)
          : market.status === 'closed'
            ? Date.parse(market.dueAt)
            : null;
    if (end !== null)
      events.push([end, market.status === 'resolved' ? (market.resolvedOutcome === 'yes' ? 1 : 0) : last]);
    return { events, start: events[0][0], end };
  });
  const times = [...new Set(tracks.flatMap((t) => t.events.map(([at]) => at)))].sort((a, b) => a - b);
  const cursor = tracks.map(() => -1);
  return times.map((at) => ({
    at: new Date(at).toISOString(),
    prices: tracks.map((t, i) => {
      while (cursor[i] + 1 < t.events.length && t.events[cursor[i] + 1][0] <= at) cursor[i]++;
      if (at < t.start || (t.end !== null && at > t.end)) return null;
      return t.events[cursor[i]][1];
    }),
  }));
}

/** A point of a chart with several lines, as `PriceChart` takes it. */
export interface ChartPointJson {
  at: string;
  prices: (number | null)[];
}
