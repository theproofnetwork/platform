/** The banner of the site's numbers at the top of every page (#372): what a browser remembers, and how it takes turns. */

/** Set when the bar is closed, so the server renders nothing for the next week and the bar never flashes back. */
export const STATS_BANNER_COOKIE = 'stats_banner_closed';

/** How long a closed bar stays closed, in days. */
export const STATS_BANNER_CLOSED_DAYS = 7;

/** How long one set of facts stays up before the next fades in, in milliseconds. */
export const STATS_BANNER_TURN_MS = 7_000;

/** How long the fade between two sets lasts, in milliseconds. */
export const STATS_BANNER_FADE_MS = 400;
