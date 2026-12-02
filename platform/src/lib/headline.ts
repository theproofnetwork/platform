/**
 * The home page's headline, A/B tested (#171): an action ("Bet on what gets proved.") against what it is
 * ("Prediction markets for math problems."). Each visitor gets one arm, kept in a cookie, and Umami tags
 * every hit of theirs with it (`headline-a`, `headline-b`), so the arms' bounce rates can be compared in its
 * dashboard (filter by tag). No account, no personal data: only which arm.
 */
export const HEADLINE_COOKIE = 'headline';

export const HEADLINES = {
  a: { title: 'Bet on what gets proved.', subtitle: 'Prediction markets on math, settled by the Lean proof checker.' },
  b: {
    title: 'Prediction markets for math problems.',
    subtitle: 'Bet on which theorems will be proved in Lean, and when.',
  },
} as const;

export type HeadlineArm = keyof typeof HEADLINES;

export function isHeadlineArm(v: string | undefined): v is HeadlineArm {
  return v === 'a' || v === 'b';
}

/** The arm a cookie names, or a fair coin for a new visitor. */
export function headlineArm(cookie: string | undefined, random: () => number = Math.random): HeadlineArm {
  return isHeadlineArm(cookie) ? cookie : random() < 0.5 ? 'a' : 'b';
}

/** The Umami tag for an arm. */
export const headlineTag = (arm: HeadlineArm) => `headline-${arm}`;

/** The arm in `document.cookie`, if any. */
export function headlineFromDocument(cookie: string): HeadlineArm | undefined {
  const v = /(?:^|;\s*)headline=([ab])(?:;|$)/.exec(cookie)?.[1];
  return isHeadlineArm(v) ? v : undefined;
}
