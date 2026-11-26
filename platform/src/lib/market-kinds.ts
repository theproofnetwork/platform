import { day } from './format';

/**
 * What a market asks, by kind. A problem (`db/schema.ts`, `problems`) groups
 * markets; each is one question about it, and its kind says how that question
 * reads. Everything that shows a market goes through here, so a new kind is
 * one entry below (plus how it resolves, in the server), not a change to
 * every page.
 *
 * Pure and shared by the server (which puts `label` and `question` on the
 * wire) and the browser.
 */

export const MARKET_KINDS = ['solved_by'] as const;
export type MarketKind = (typeof MARKET_KINDS)[number];

/** What a kind reads from a market. Every kind has `dueAt`: when trading stops. */
export interface MarketTerms {
  dueAt: Date | string;
}

interface KindSpec {
  /**
   * The market's shorthand among its problem's markets, short enough for a
   * picker, a chart legend or a comment's position: "by 31 Jan 2027", so a
   * position reads "NO @ by 31 Jan 2027".
   */
  label(m: MarketTerms): string;
  /** The market as a question on its own: "Twin primes solved by 31 Jan 2027?". */
  question(problemTitle: string, m: MarketTerms): string;
  /** The problem's question when its markets are all of this kind: "Twin primes solved by …?". */
  problemQuestion(problemTitle: string): string;
}

const KINDS: Record<MarketKind, KindSpec> = {
  solved_by: {
    label: (m) => `by ${day(m.dueAt)}`,
    question: (title, m) => `${title} solved by ${day(m.dueAt)}?`,
    problemQuestion: (title) => `${title} solved by …?`,
  },
};

export function marketLabel(kind: MarketKind, m: MarketTerms): string {
  return KINDS[kind].label(m);
}

export function marketQuestion(kind: MarketKind, problemTitle: string, m: MarketTerms): string {
  return KINDS[kind].question(problemTitle, m);
}

/**
 * A problem's question, from the kinds of its markets: the kind's own
 * wording when they share one, else the bare title.
 */
export function problemQuestion(problemTitle: string, kinds: readonly MarketKind[]): string {
  const distinct = new Set(kinds);
  if (distinct.size !== 1) return problemTitle;
  const [kind] = distinct;
  return KINDS[kind].problemQuestion(problemTitle);
}
