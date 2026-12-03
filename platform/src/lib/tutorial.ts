/**
 * Set when the viewer finishes the tutorial (`components/GettingStarted.tsx`):
 * "Explore yourself", "Start trading" or "Onboard my agent". From then on the
 * home page offers only the agent's card, until the account has an agent.
 */
export const EXPLORED_COOKIE = 'tutorial_explored';

/**
 * Which tour the events are from, sent with every `tutorial_*` event so a later
 * tour (or an A/B arm, issue #67) is never mixed up with this one.
 */
export const TOUR_VARIANT = 'four-steps';

/** Each screen of the tour, by name, so a funnel reads without knowing the order. */
export type TourStep = 'markets' | 'proof' | 'create' | 'agent' | 'prompt';

/** The longest time an event reports: a tab left open overnight says nothing about reading. */
const MAX_SECONDS = 3600;

/** Whole seconds from `since` to `now` (both ms), at least 0 and at most an hour. */
export function elapsedSeconds(since: number, now: number): number {
  return Math.min(MAX_SECONDS, Math.max(0, Math.round((now - since) / 1000)));
}

/**
 * The tour's A/B test (#194): does showing the four steps help at all? A new visitor to the home page gets one arm,
 * kept in {@link TOUR_COOKIE} for a year, half and half:
 *
 * - `four-steps`: the home page as it was, "How it works" showing the tour's four steps.
 * - `no-tour`: the four steps aren't shown; a `[getting started]` link opens them in a dialog, and the agent's box
 *   stays, so nothing is out of reach.
 *
 * Umami tags a visitor's hits with their arm (`lib/analytics.ts` `abTagged`), the way the headline test does (#171).
 * No account, no personal data: only which arm. A visitor who already has the tour's state (finished it, folded
 * "How it works", or signed in) is a returning one: in no arm, no cookie, the page as it was.
 */
export const TOUR_COOKIE = 'tour';

/** Whether the test is on. Off, everyone sees the four steps, no cookie is set and no hit is tagged. */
export const TOUR_TEST_RUNNING: boolean = true;

export const TOUR_ARMS = ['four-steps', 'no-tour'] as const;

export type TourArm = (typeof TOUR_ARMS)[number];

export function isTourArm(v: string | undefined): v is TourArm {
  return v === 'four-steps' || v === 'no-tour';
}

/**
 * The arm a cookie names; a fair coin for a new visitor; none for a returning one (`returning`: they have the
 * tour's state already) or while the test is off. No arm means the page as it was, the four steps shown.
 */
export function tourArm(
  cookie: string | undefined,
  returning: boolean,
  random: () => number = Math.random,
  running: boolean = TOUR_TEST_RUNNING,
): TourArm | undefined {
  if (!running) return undefined;
  if (isTourArm(cookie)) return cookie;
  if (returning) return undefined;
  return random() < 0.5 ? 'four-steps' : 'no-tour';
}

/** The Umami tag for an arm. */
export const tourTag = (arm: TourArm) => `tour-${arm}`;

/** The arm in `document.cookie`, if any and the test is on. */
export function tourFromDocument(cookie: string, running: boolean = TOUR_TEST_RUNNING): TourArm | undefined {
  if (!running) return undefined;
  const v = /(?:^|;\s*)tour=([a-z-]+)(?:;|$)/.exec(cookie)?.[1];
  return isTourArm(v) ? v : undefined;
}

/**
 * Keeps the visitor's arm in `doc.cookie` for a year. True when it wasn't kept yet: the assignment, which is
 * counted once (`tour_assigned`) so each arm's size is known.
 */
export function keepTourArm(arm: TourArm, doc: { cookie: string }): boolean {
  const fresh = tourFromDocument(doc.cookie, true) !== arm;
  doc.cookie = `${TOUR_COOKIE}=${arm}; path=/; max-age=${365 * 86_400}; samesite=lax`;
  return fresh;
}
