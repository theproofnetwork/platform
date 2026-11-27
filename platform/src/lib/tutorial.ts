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
