import type { ReactNode } from 'react';
import {
  cachedPreviewServes,
  chartPaths,
  isCrawler,
  PREVIEW_FRESH_S,
  PREVIEW_KEPT_S,
  unfurler,
  type ChartSeries,
} from '@/lib/link-preview';
import { marketColor } from '@/lib/market-colors';
import { background } from './runtime';
import { siteOrigin } from './site';

/**
 * What the link-preview images share (`/preview`, `/problems/<n>/image`): the size, the colours, the fonts, the frame
 * with the name at the foot, the price chart, and counting each time a service fetches one to show a link.
 */

export const OG_SIZE = { width: 1200, height: 630 } as const;

export const C = {
  bg: '#fefefd',
  ink: '#1d1d1d',
  subtle: '#444',
  muted: '#777',
  faint: '#aaa',
  rule: '#e4e4e0',
  grid: '#efefeb',
  yes: '#1a7f37',
  no: '#b31b1b',
};

export const SERIF = 'Gelasio';
export const SANS = 'Inter';

type Font = { name: string; data: ArrayBuffer; weight: 400 | 600; style: 'normal' | 'italic' };

/** Google Fonts' CSS answers with TTF links to a client it doesn't know, which is what the renderer reads. */
const FONT_CSS = [
  `https://fonts.googleapis.com/css2?family=${SERIF}:ital,wght@0,400;0,600;1,400`,
  `https://fonts.googleapis.com/css2?family=${SANS}:wght@400;600`,
];

async function fetchFonts(): Promise<Font[]> {
  const faces = await Promise.all(
    FONT_CSS.map(async (url) => {
      const css = await (await fetch(url)).text();
      return [
        ...css.matchAll(/font-family: '([^']+)';\s*font-style: (\w+);\s*font-weight: (\d+);\s*src: url\(([^)]+)\)/g),
      ];
    }),
  );
  return Promise.all(
    faces.flat().map(async ([, name, style, weight, src]) => {
      const res = await fetch(src);
      if (!res.ok) throw new Error(`font ${name} ${weight}: ${res.status}`);
      return {
        name,
        data: await res.arrayBuffer(),
        weight: Number(weight) as 400 | 600,
        style: style as 'normal' | 'italic',
      };
    }),
  );
}

let fontCache: Promise<Font[] | undefined> | null = null;

/**
 * The previews' fonts, fetched once per isolate. Without them (Google Fonts unreachable) the renderer's own sans
 * draws everything, and the next image tries again.
 */
export function previewFonts(): Promise<Font[] | undefined> {
  fontCache ??= fetchFonts().catch((err: unknown) => {
    console.error('[og] fonts', err);
    fontCache = null;
    return undefined;
  });
  return fontCache;
}

/** A preview's frame: the content, then the name and a line at the foot. */
export function Frame({ children, foot }: { children: ReactNode; foot?: ReactNode }) {
  return (
    <div
      style={{
        width: '100%',
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        background: C.bg,
        color: C.ink,
        padding: '52px 72px 44px',
        fontFamily: SANS,
        fontSize: 26,
      }}
    >
      <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>{children}</div>
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          marginTop: 28,
          paddingTop: 22,
          borderTop: `1px solid ${C.rule}`,
          fontSize: 24,
          color: C.muted,
        }}
      >
        <span style={{ display: 'flex', alignItems: 'center', fontFamily: SERIF, fontSize: 32, color: C.ink }}>
          qedmarket
          <span style={{ width: 18, height: 18, background: C.ink, marginLeft: 10 }} />
        </span>
        <span style={{ display: 'flex' }}>{foot}</span>
      </div>
    </div>
  );
}

/**
 * Markets' YES prices as step lines over a faint 0–50–100% grid, the first (the one a preview is about) filled
 * under, a dot where each ends. Colours as on the problem page (`marketColor`), by the markets' order.
 */
export function PriceChart({
  series,
  width,
  height,
  now,
  grid = true,
  stroke = 4,
  colors = series.map((_, i) => marketColor(i)),
}: {
  series: ChartSeries[];
  /** Each line's colour; by default the problem page's, in order. */
  colors?: string[];
  width: number;
  height: number;
  now: number;
  grid?: boolean;
  stroke?: number;
}) {
  const pad = stroke * 2;
  const paths = chartPaths(series, { width, height, pad }, now);
  const at = (p: number) => pad + (1 - p) * (height - 2 * pad);
  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`}>
      <defs>
        <linearGradient id="fill" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={colors[0]} stopOpacity="0.22" />
          <stop offset="100%" stopColor={colors[0]} stopOpacity="0" />
        </linearGradient>
      </defs>
      {grid &&
        [0, 0.5, 1].map((p) => (
          <line
            key={p}
            x1="0"
            x2={width}
            y1={at(p)}
            y2={at(p)}
            stroke={p === 0.5 ? C.rule : C.grid}
            strokeWidth="2"
            strokeDasharray={p === 0.5 ? '6 8' : undefined}
          />
        ))}
      {paths.length > 0 && <path d={paths[0].area} fill="url(#fill)" />}
      {/* The first last, so it is drawn on top. */}
      {paths
        .map((p, i) => ({ p, i }))
        .reverse()
        .map(({ p, i }) => (
          <path
            key={i}
            d={p.line}
            fill="none"
            stroke={colors[i]}
            strokeWidth={i === 0 ? stroke : stroke * 0.6}
            strokeOpacity={i === 0 ? 1 : 0.75}
            strokeLinejoin="round"
            strokeLinecap="round"
          />
        ))}
      {paths.map((p, i) => (
        <circle
          key={i}
          cx={p.end.x - stroke * 1.5}
          cy={p.end.y}
          r={i === 0 ? stroke * 1.6 : stroke}
          fill={C.bg}
          stroke={colors[i]}
          strokeWidth={i === 0 ? stroke * 0.9 : stroke * 0.6}
        />
      ))}
    </svg>
  );
}

/**
 * Every market's YES price at its due date (the embed's "Price by due date", #383): the points joined by a dashed
 * line from now to the last due date, each in its market's colour, the chosen one larger.
 */
export function TimelineChart({
  markets,
  chosen,
  width,
  height,
  now,
}: {
  markets: { dueAt: string; status: string; resolvedOutcome: string | null; yes: number }[];
  /** The index in `markets` of the one a picture is about. */
  chosen: number;
  width: number;
  height: number;
  now: number;
}) {
  const pad = 16;
  const shown = markets
    .map((m, i) => ({ m, i, due: Date.parse(m.dueAt) }))
    .filter((p) => p.m.status !== 'voided' && Number.isFinite(p.due));
  const end = Math.max(now + 86_400_000, ...shown.map((p) => p.due));
  const x = (t: number) => pad + ((Math.min(Math.max(t, now), end) - now) / (end - now)) * (width - 2 * pad);
  const y = (p: number) => pad + (1 - Math.min(Math.max(p, 0), 1)) * (height - 2 * pad);
  const points = shown.map((p) => ({
    i: p.i,
    cx: x(p.due),
    cy: y(p.m.status === 'resolved' ? (p.m.resolvedOutcome === 'yes' ? 1 : 0) : p.m.yes),
  }));
  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`}>
      {[0, 0.5, 1].map((p) => (
        <line
          key={p}
          x1="0"
          x2={width}
          y1={y(p)}
          y2={y(p)}
          stroke={p === 0.5 ? C.rule : C.grid}
          strokeWidth="2"
          strokeDasharray={p === 0.5 ? '6 8' : undefined}
        />
      ))}
      {points.length > 1 && (
        <path
          d={points.map((p, n) => `${n === 0 ? 'M' : 'L'}${p.cx},${p.cy}`).join(' ')}
          fill="none"
          stroke={C.muted}
          strokeWidth="3"
          strokeDasharray="8 8"
        />
      )}
      {points.map((p) => (
        <circle
          key={p.i}
          cx={p.cx}
          cy={p.cy}
          r={p.i === chosen ? 10 : 7}
          fill={C.bg}
          stroke={marketColor(p.i)}
          strokeWidth="4"
        />
      ))}
    </svg>
  );
}

/** "62%": a price as a whole percentage. */
export const pct = (p: number) => `${Math.round(p * 100)}%`;

/** Umami won't count a request that looks like a bot; this is the server, sending on a fetcher's behalf. */
const SERVER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64) qedmarket/1.0';

/**
 * Counts a preview fetched by a service showing a link (`unfurler`): a `link_unfurled` event in Umami, with the
 * service (`target`) and which preview (`page`), on the page the link is to. Nothing about who posted it: the
 * fetcher doesn't know either. Sent after the image, so it never slows it; nothing when analytics is off or the
 * fetch is anyone else's. Services keep a preview a while, so it counts links shown, roughly, not views.
 */
export function trackUnfurl(
  req: Request,
  page: 'home' | 'problem' | 'comment' | 'ranking' | 'institutions' | 'institution',
  path: string,
): void {
  const target = unfurler(req.headers.get('user-agent'));
  const base = process.env.UMAMI_URL?.trim().replace(/\/+$/, '');
  const website = process.env.UMAMI_WEBSITE_ID?.trim();
  const origin = siteOrigin();
  if (!target || !base || !website || !origin) return;
  background('unfurl', async () => {
    const res = await fetch(`${base}/api/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': SERVER_AGENT },
      body: JSON.stringify({
        type: 'event',
        payload: {
          website,
          hostname: new URL(origin).hostname,
          url: path,
          name: 'link_unfurled',
          data: { target, page },
          language: 'en',
          screen: '1200x630',
        },
      }),
    });
    if (!res.ok) throw new Error(`umami ${res.status}`);
  });
}

/** Raise when the drawing changes: a deploy leaves the cache as it was, and older copies are then never served. */
const PREVIEW_VERSION = 2;

/** When a cached preview was drawn, in ms: kept on the cached copy, so its age is known when served. */
const MADE = 'x-preview-made';

type EdgeCache = {
  match(key: Request): Promise<Response | undefined>;
  put(key: Request, res: Response): Promise<void>;
};

/** The Workers cache of this data centre; none in Node (dev, tests), where every preview is drawn. */
function edgeCache(): EdgeCache | null {
  const c = (globalThis as { caches?: { default?: EdgeCache } }).caches?.default;
  return c ?? null;
}

/**
 * A preview from the cache when one may be served (`cachedPreviewServes`), else drawn by `draw` and cached for a day.
 * Keyed by `path` alone, never by the request's own query, so a query can't make a new copy: a preview that takes
 * options (the problem's, #383) passes a `path` that carries only their canonical query (`imageQuery`). Drawing takes a
 * database read and a render, so a crawler never redraws one already cached; anyone else gets one at most an hour old.
 * Clients may keep it an hour.
 */
export async function cachedPreview(req: Request, path: string, draw: () => Promise<Response>): Promise<Response> {
  const cache = edgeCache();
  const origin = siteOrigin() ?? new URL(req.url).origin;
  // Under a path no page has, so it can't be mistaken for one: `/__preview/problems/7`, `/__preview/`.
  const key = new Request(`${origin}/__preview/v${PREVIEW_VERSION}${path}`);
  const crawler = isCrawler(req.headers.get('user-agent'));
  if (cache) {
    const hit = await cache.match(key).catch(() => undefined);
    const made = Number(hit?.headers.get(MADE));
    if (hit && Number.isFinite(made) && cachedPreviewServes((Date.now() - made) / 1000, crawler)) {
      return withClientCaching(hit);
    }
  }
  const drawn = await draw();
  if (!drawn.ok) return drawn;
  const body = await drawn.arrayBuffer();
  if (cache) {
    const stored = new Response(body, {
      headers: {
        'Content-Type': drawn.headers.get('Content-Type') ?? 'image/png',
        'Cache-Control': `public, max-age=${PREVIEW_KEPT_S}`,
        [MADE]: String(Date.now()),
      },
    });
    background('preview cache', () => cache.put(key, stored));
  }
  return withClientCaching(
    new Response(body, { headers: { 'Content-Type': drawn.headers.get('Content-Type') ?? 'image/png' } }),
  );
}

function withClientCaching(res: Response): Response {
  const headers = new Headers({ 'Content-Type': res.headers.get('Content-Type') ?? 'image/png' });
  headers.set('Cache-Control', `public, max-age=${PREVIEW_FRESH_S}`);
  return new Response(res.body, { status: 200, headers });
}
