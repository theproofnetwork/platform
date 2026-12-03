import { cookies } from 'next/headers';
import { statHighlights, HIGHLIGHTS_AT_ONCE } from '@/lib/stat-highlights';
import { STATS_PERIODS } from '@/lib/site-stats';
import { STATS_BANNER_COOKIE } from '@/lib/stats-banner';
import { allPeriodStats } from '@/server/site-stats';
import { StatsBar } from './StatsBar';

/**
 * The thin bar at the very top of every page with the site's numbers (#372): up to three facts in one line
 * ("412 accounts in total · 52,000 $𝕚 traded in the last 7 days"), chosen by `statHighlights` and rotating when there
 * are more than fit. Nothing at all when no number reaches its floor, or when the viewer closed it (a cookie for a week,
 * read here, so a closed bar never flashes back).
 *
 * It reads the numbers (a read of the database, kept a minute per isolate by `siteStats`), so the layout puts it
 * behind a `Suspense` with no placeholder (#289): the page's frame goes out first, and the bar follows. It takes no
 * room before it arrives, and it is a fixed line high once it does.
 *
 * A failed count shows no bar rather than an error on every page: the numbers are an extra.
 */
export async function StatsBanner() {
  if ((await cookies()).get(STATS_BANNER_COOKIE)) return null;
  let facts: string[];
  try {
    facts = statHighlights(await allPeriodStats(STATS_PERIODS)).map((h) => h.text);
  } catch (err) {
    console.error('the site numbers could not be counted', err);
    return null;
  }
  if (facts.length === 0) return null;
  // Three side by side on a wide screen; one at a time on a narrow one.
  return <StatsBar facts={facts} wide={HIGHLIGHTS_AT_ONCE} narrow={1} />;
}
