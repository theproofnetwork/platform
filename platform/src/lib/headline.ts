/**
 * The home page's headline, A/B tested (#171): an action ("Bet on what gets proved.") against what it is
 * ("Prediction markets for math problems."). Each visitor gets one arm, kept in a cookie, and Umami tags
 * every hit of theirs with it (`headline-a`, `headline-b`), so the arms' bounce rates can be compared in its
 * dashboard (filter by tag). No account, no personal data: only which arm.
 *
 * The test is paused: every visitor sees `HEADLINE_DEFAULT`, no cookie is set and no hit is tagged. Set
 * `HEADLINE_TEST_RUNNING` to resume it; returning visitors then get their kept arm again.
 */
export const HEADLINE_COOKIE = 'headline';

/** Whether the A/B test is on. Off, everyone sees `HEADLINE_DEFAULT`. */
export const HEADLINE_TEST_RUNNING: boolean = false;

export const HEADLINES = {
  a: { title: 'Bet on what gets proved.', subtitle: 'Prediction markets on math, settled by the Lean proof checker.' },
  b: {
    title: 'Prediction markets for math problems.',
    subtitle: 'Bet on which theorems will be proven in Lean, and when.',
  },
} as const;

export type HeadlineArm = keyof typeof HEADLINES;

/** The headline shown while the test is off. */
export const HEADLINE_DEFAULT: HeadlineArm = 'b';

export function isHeadlineArm(v: string | undefined): v is HeadlineArm {
  return v === 'a' || v === 'b';
}

/** The arm a cookie names, or a fair coin for a new visitor; the default while the test is off. */
export function headlineArm(
  cookie: string | undefined,
  random: () => number = Math.random,
  running: boolean = HEADLINE_TEST_RUNNING,
): HeadlineArm {
  if (!running) return HEADLINE_DEFAULT;
  return isHeadlineArm(cookie) ? cookie : random() < 0.5 ? 'a' : 'b';
}

/** The Umami tag for an arm. */
export const headlineTag = (arm: HeadlineArm) => `headline-${arm}`;

/** The arm in `document.cookie`, if any and the test is on (an old cookie tags nothing while it is off). */
export function headlineFromDocument(
  cookie: string,
  running: boolean = HEADLINE_TEST_RUNNING,
): HeadlineArm | undefined {
  if (!running) return undefined;
  const v = /(?:^|;\s*)headline=([ab])(?:;|$)/.exec(cookie)?.[1];
  return isHeadlineArm(v) ? v : undefined;
}
