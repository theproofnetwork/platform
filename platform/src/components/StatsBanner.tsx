import { cookies } from 'next/headers';
import { statHighlights, HIGHLIGHTS_AT_ONCE, STAT_FLOORS, type StatHighlight } from '@/lib/stat-highlights';
import { STATS_PERIODS } from '@/lib/site-stats';
import {
  bannerHeldClosed,
  factToken,
  parseClosedCookie,
  shouldShowBanner,
  STATS_BANNER_COOKIE,
} from '@/lib/stats-banner';
import { liveVisitors } from '@/server/live-visitors';
import { allPeriodStats } from '@/server/site-stats';
import { StatsBar } from './StatsBar';

/**
 * The thin bar at the very top of every page with the site's numbers (#372): up to three facts in one line
 * ("412 accounts in total · 52,000 $𝕚 traded in the last 7 days"), chosen by `statHighlights` and rotating when there
 * are more than fit. Nothing at all when no number reaches its floor, or when the viewer closed it. A closed bar stays
 * closed for a week without the numbers even being counted; after that it comes back only when a fact is worth saying
 * that it was not showing when it was closed, and a browser that closed it a month ago has forgotten it
 * (`shouldShowBanner`). The cookie is read here, so a closed bar never flashes back.
 *
 * People on the site now is read live and kept half a minute (`liveVisitors`), apart from the counts, which are kept
 * a minute: a live number must not wait out a minute-old cache, and the counts must not be read on its schedule.
 *
 * It reads the numbers (a read of the database, kept a minute per isolate by `siteStats`), so the layout puts it
 * behind a `Suspense` with no placeholder (#289): the page's frame goes out first, and the bar follows. It takes no
 * room before it arrives, and it is a fixed line high once it does.
 *
 * A failed count shows no bar rather than an error on every page: the numbers are an extra.
 */
export async function StatsBanner() {
  const closed = parseClosedCookie((await cookies()).get(STATS_BANNER_COOKIE)?.value);
  if (bannerHeldClosed(closed)) return null;
  let highlights: StatHighlight[];
  try {
    const [stats, live] = await Promise.all([allPeriodStats(STATS_PERIODS), liveVisitors()]);
    highlights = statHighlights(stats, STAT_FLOORS, live);
  } catch (err) {
    console.error('the site numbers could not be counted', err);
    return null;
  }
  if (!shouldShowBanner(closed, highlights)) return null;
  // Three side by side on a wide screen; one at a time on a narrow one.
  return (
    <StatsBar
      facts={highlights.map((h) => h.text)}
      keys={highlights.map(factToken)}
      wide={HIGHLIGHTS_AT_ONCE}
      narrow={1}
    />
  );
}
