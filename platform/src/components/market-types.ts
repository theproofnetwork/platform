/**
 * The JSON shapes of the `/api/v1` market endpoints, as a browser receives
 * them: money as decimal strings, times as ISO strings. The Zod schemas in
 * `server/api/schemas.ts` are the source; these mirror their wire form.
 */

export type OutcomeLabel = 'yes' | 'no';

export interface MarketJson {
  id: string;
  slug: string;
  /** `open` past its due date is shown as closed: trading stopped, verdicts still coming. */
  status: 'open' | 'closed' | 'resolved';
  challenge: { id: string; slug: string; title: string; description: string | null; sourceUrl: string | null };
  verifier: { id: string; slug: string; name: string };
  dueAt: string;
  b: number;
  collateralMicro: string;
  outcomes: { id: string; label: OutcomeLabel; sharesMicro: string; price: number }[];
  volumeMicro: string;
  orderCount: number;
  lastTradeAt: string | null;
  resolvedOutcome: OutcomeLabel | null;
  resolvedAt: string | null;
  solution: { submissionId: string; handle: string } | null;
  createdAt: string;
}

export interface QuoteJson {
  marketId: string;
  outcome: OutcomeLabel;
  sharesMicro: string;
  costMicro: string;
  priceBefore: number;
  priceAfter: number;
}

export interface FillJson {
  id: string;
  outcome: OutcomeLabel;
  sharesMicro: string;
  costMicro: string;
  priceBefore: number;
  priceAfter: number;
  createdAt: string;
}

export interface PositionJson {
  marketId: string;
  marketSlug: string;
  marketStatus: MarketJson['status'];
  outcome: OutcomeLabel;
  sharesMicro: string;
  price: number;
  markMicro: string;
  saleValueMicro: string | null;
}

/** The YES price after each fill, from the tape (oldest first), starting from the opening price. */
export function yesHistory(fills: FillJson[], opened: string): { at: string; prices: number[] }[] {
  if (fills.length === 0) return [];
  const yes = (f: FillJson, after: boolean) => {
    const p = after ? f.priceAfter : f.priceBefore;
    return f.outcome === 'yes' ? p : 1 - p;
  };
  const points = [{ at: opened, prices: [yes(fills[0], false), 1 - yes(fills[0], false)] }];
  for (const f of fills) points.push({ at: f.createdAt, prices: [yes(f, true), 1 - yes(f, true)] });
  return points;
}
