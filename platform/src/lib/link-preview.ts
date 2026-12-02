/**
 * Link previews (`server/og.tsx`): the price charts drawn in them (each market's YES price as a step line, as SVG
 * path data) and who fetched one. Pure, so the image routes only lay them out.
 */

export interface ChartSeries {
  /** YES over time, oldest first (`priceHistories`); empty for a market that never traded. */
  points: { at: number; yes: number }[];
  /** YES now: where the line ends, and the whole line for a market that never traded. */
  yes: number;
}

export interface ChartBox {
  width: number;
  height: number;
  /** Space kept free above and below, so a line at 0% or 100% isn't cut by the edge. */
  pad?: number;
}

export interface ChartPaths {
  /** The step line. */
  line: string;
  /** The line closed down to the bottom edge, for a fill under it. */
  area: string;
  /** Where the line ends (now), for a dot and a label. */
  end: { x: number; y: number };
}

/** Two decimals: short path data, finer than a pixel. */
const r = (n: number) => Math.round(n * 100) / 100;

/**
 * The step paths of `series` in `box`, on one time axis from the earliest point of any of them to `now`, and the
 * price axis from 0 to 1 (top is 100%). A price holds until the next one replaces it, as on the problem page.
 */
export function chartPaths(series: ChartSeries[], box: ChartBox, now: number): ChartPaths[] {
  const pad = box.pad ?? 0;
  const starts = series.flatMap((s) => (s.points.length > 0 ? [s.points[0].at] : []));
  // With no history at all (no market has traded), every line is flat across the whole box: any span draws it.
  const t0 = Math.min(now - 1, ...starts);
  const span = now - t0;
  const x = (t: number) => r(((Math.min(Math.max(t, t0), now) - t0) / span) * box.width);
  const y = (p: number) => r(pad + (1 - Math.min(Math.max(p, 0), 1)) * (box.height - 2 * pad));

  return series.map((s) => {
    const pts = s.points.length > 0 ? s.points : [{ at: t0, yes: s.yes }];
    let d = `M${x(pts[0].at)},${y(pts[0].yes)}`;
    for (let i = 1; i < pts.length; i++) d += ` H${x(pts[i].at)} V${y(pts[i].yes)}`;
    const end = { x: x(now), y: y(s.yes) };
    // The step to the price now, if the last point isn't it, then on to the right edge.
    if (r(y(pts[pts.length - 1].yes)) !== end.y) d += ` H${end.x} V${end.y}`;
    else d += ` H${end.x}`;
    const area = `${d} V${r(box.height)} H${x(pts[0].at)} Z`;
    return { line: d, area, end };
  });
}

/**
 * Who fetched a preview, from its User-Agent: the service a link was posted on, or `null` for anything that isn't a
 * link-preview fetcher (a person opening the image, a search engine). Our own vocabulary, for analytics.
 */
export function unfurler(userAgent: string | null | undefined): string | null {
  const ua = (userAgent ?? '').toLowerCase();
  if (!ua) return null;
  // iMessage presents itself as both Facebook's and X's fetcher.
  if (/facebookexternalhit/.test(ua) && /twitterbot/.test(ua)) return 'imessage';
  // The specific names first: several fetchers say they are "like TwitterBot".
  const known: [RegExp, string][] = [
    [/slackbot|slack-imgproxy/, 'slack'],
    [/discordbot/, 'discord'],
    [/linkedinbot/, 'linkedin'],
    [/whatsapp/, 'whatsapp'],
    [/telegrambot/, 'telegram'],
    [/bluesky|cardyb/, 'bluesky'],
    [/mastodon/, 'mastodon'],
    [/redditbot/, 'reddit'],
    [/facebookexternalhit|facebot|meta-externalagent/, 'facebook'],
    [/skypeuripreview|microsoftpreview/, 'teams'],
    [/google-chat|googledocs|google-pagerenderer/, 'google'],
    [/applebot|iframely/, 'apple'],
    [/signal/, 'signal'],
    [/zulip/, 'zulip'],
    [/twitterbot/, 'x'],
  ];
  for (const [re, name] of known) if (re.test(ua)) return name;
  return /bot|crawler|preview|embed|unfurl|fetcher/.test(ua) && !/googlebot|bingbot|yandex|baiduspider/.test(ua)
    ? 'other'
    : null;
}

/**
 * Whether a fetch is an automated one that isn't showing a link to anyone (`unfurler` is null): a search engine, a
 * scraper, a script. Such fetches get whatever preview is cached, however old, and draw one only when none is.
 */
export function isCrawler(userAgent: string | null | undefined): boolean {
  const ua = (userAgent ?? '').toLowerCase();
  if (!ua) return true;
  if (unfurler(ua)) return false;
  return /bot|crawl|spider|slurp|scrape|fetch|python|curl|wget|go-http|java\/|okhttp|axios|node|headless|lighthouse|archive/.test(
    ua,
  );
}

/** How long a cached preview is fresh for a fetch that shows it, and kept at all, in seconds. */
export const PREVIEW_FRESH_S = 3600;
export const PREVIEW_KEPT_S = 86_400;

/**
 * Whether a cached preview made `ageS` seconds ago may be served: to a crawler, any kept one; to anyone else (a
 * service showing a link, a person), only a fresh one, so the prices in it are at most an hour old.
 */
export function cachedPreviewServes(ageS: number, crawler: boolean): boolean {
  return ageS < (crawler ? PREVIEW_KEPT_S : PREVIEW_FRESH_S);
}
