import { chartPaths, type ChartSeries } from '@/lib/link-preview';
import { marketColor } from '@/lib/market-colors';

/**
 * The embeddable view of a problem (#220): a read-only page for an `<iframe>` at `/embed/problems/<n>`, and the
 * snippet that puts it in a post. Built here as plain HTML with an inline chart, with no script and no cookie, so a
 * page that frames it loads nothing of ours but this one document.
 *
 * Options, in the query string, each optional; anything else is ignored:
 * - `view`: `probability` (the default: the chosen market's price over time), `timeline` (every market's price
 *   at its due date) or `number` (the price alone);
 * - `market`: a due date, `YYYY-MM-DD`, for the market to show; by default the soonest open one;
 * - `axes`: `1` for labels on the chart's axes.
 */

export const EMBED_VIEWS = ['probability', 'timeline', 'number'] as const;
export type EmbedView = (typeof EMBED_VIEWS)[number];

export interface EmbedOptions {
  view: EmbedView;
  /** A due date (`YYYY-MM-DD`), or `null` for the soonest open market. */
  market: string | null;
  axes: boolean;
}

export const DEFAULT_EMBED: EmbedOptions = { view: 'probability', market: null, axes: false };

/** What the labels call each view. */
export const EMBED_VIEW_LABELS: Record<EmbedView, string> = {
  probability: 'Price over time',
  timeline: 'Price by due date',
  number: 'The number',
};

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** The options a query asks for: what isn't one of the known values is dropped, so a query can't make a new page. */
export function parseEmbedOptions(params: URLSearchParams): EmbedOptions {
  const view = params.get('view');
  const market = params.get('market');
  return {
    view: (EMBED_VIEWS as readonly string[]).includes(view ?? '') ? (view as EmbedView) : DEFAULT_EMBED.view,
    market: market !== null && DATE.test(market) ? market : null,
    axes: params.get('axes') === '1',
  };
}

/** The query that asks for these options, without what is the default: `''`, or `'?view=number&axes=1'`. */
export function embedQuery(o: EmbedOptions): string {
  const p = new URLSearchParams();
  if (o.view !== DEFAULT_EMBED.view) p.set('view', o.view);
  if (o.market) p.set('market', o.market);
  if (o.axes) p.set('axes', '1');
  const q = p.toString();
  return q ? `?${q}` : '';
}

/**
 * What the share dialog's "Show" and "Market" choose (#383), for the problem's image and the embed alike: the view
 * and the market. The axes are the embed's alone.
 */
export type ImageOptions = Pick<EmbedOptions, 'view' | 'market'>;

export const DEFAULT_IMAGE: ImageOptions = { view: DEFAULT_EMBED.view, market: DEFAULT_EMBED.market };

/** The options an image's query asks for: the same values as the embed's, so a query can't make a new picture. */
export function parseImageOptions(params: URLSearchParams): ImageOptions {
  const { view, market } = parseEmbedOptions(params);
  return { view, market };
}

/** The query that asks for an image, without what is the default (`''` for the one a link preview shows). */
export function imageQuery(o: ImageOptions): string {
  return embedQuery({ ...DEFAULT_EMBED, view: o.view, market: o.market });
}

/** The frame a view is drawn for, in CSS pixels: the page fills whatever size it is given, but looks best at this. */
export function embedSize(o: EmbedOptions): { width: number; height: number } {
  return o.view === 'number' ? { width: 360, height: 150 } : { width: 560, height: o.axes ? 330 : 300 };
}

const attr = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

/** The `<iframe>` that shows the embed at `src` (an absolute address), to paste into a page. */
export function embedSnippet(o: EmbedOptions, src: string, title: string): string {
  const { width, height } = embedSize(o);
  return `<iframe src="${attr(src)}" title="${attr(title)}" width="${width}" height="${height}" style="border:0;max-width:100%" loading="lazy"></iframe>`;
}

// -- the page ---------------------------------------------------------------------------------------------------

/** The colours of the site, as the link previews have them. */
const C = {
  bg: '#fefefd',
  ink: '#1d1d1d',
  muted: '#777',
  faint: '#aaa',
  rule: '#e4e4e0',
  grid: '#efefeb',
  yes: '#1a7f37',
  no: '#b31b1b',
};

const html = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** What the page needs of a market, as `CardMarket` has it. */
export interface EmbedMarket {
  /** "by 31 Jan 2027". */
  label: string;
  dueAt: string;
  status: 'open' | 'closed' | 'resolved' | 'voided';
  resolvedOutcome: 'yes' | 'no' | null;
  yes: number;
  yesDayAgo: number | null;
  history: { at: string; yes: number }[];
}

export interface EmbedInput {
  options: EmbedOptions;
  /** "#7", the problem's short number. */
  id: string;
  /** The question, as plain text. */
  title: string;
  /** The problem's page, an absolute address: where the embed links back to. */
  href: string;
  /** The problem's markets, the soonest due first. */
  markets: EmbedMarket[];
  now: number;
}

/** The market the options ask for, else the soonest open one, else the first; `-1` with no markets. */
export function chosenMarket(markets: EmbedMarket[], options: EmbedOptions): number {
  const asked = options.market ? markets.findIndex((m) => m.dueAt.startsWith(options.market!)) : -1;
  if (asked !== -1) return asked;
  const open = markets.findIndex((m) => m.status === 'open');
  return open !== -1 ? open : markets.length > 0 ? 0 : -1;
}

const pct = (p: number) => `${Math.round(p * 100)}%`;

const CHART = { width: 520, height: 190, left: 34, bottom: 22 };

/** The y axis: 0, 50 and 100 per cent as faint lines, labelled when `axes` says so. */
function grid(axes: boolean, plot: { x: number; w: number; top: number; h: number }): string {
  return [0, 0.5, 1]
    .map((p) => {
      const y = Math.round((plot.top + (1 - p) * plot.h) * 100) / 100;
      const line = `<line x1="${plot.x}" x2="${plot.x + plot.w}" y1="${y}" y2="${y}" stroke="${p === 0.5 ? C.rule : C.grid}" stroke-width="1.5"${p === 0.5 ? ' stroke-dasharray="4 5"' : ''}/>`;
      const label = axes
        ? `<text x="${plot.x - 6}" y="${y + 3.5}" text-anchor="end" font-size="11" fill="${C.faint}">${Math.round(p * 100)}%</text>`
        : '';
      return line + label;
    })
    .join('');
}

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** The chosen market's price over time: a step line over the grid, filled under, a dot at its end. */
function historyChart(m: EmbedMarket, index: number, axes: boolean, now: number): string {
  const left = axes ? CHART.left : 8;
  const bottom = axes ? CHART.bottom : 8;
  const plot = { x: left, w: CHART.width - left - 8, top: 8, h: CHART.height - bottom - 8 };
  const series: ChartSeries[] = [{ points: m.history.map((p) => ({ at: Date.parse(p.at), yes: p.yes })), yes: m.yes }];
  const [path] = chartPaths(series, { width: plot.w, height: plot.h, pad: 0 }, now);
  const color = marketColor(index);
  const first = series[0].points[0]?.at ?? now - 86_400_000;
  const dates = axes
    ? `<text x="${plot.x}" y="${CHART.height - 6}" font-size="11" fill="${C.faint}">${day(first)}</text><text x="${plot.x + plot.w}" y="${CHART.height - 6}" text-anchor="end" font-size="11" fill="${C.faint}">today</text>`
    : '';
  return (
    `<svg viewBox="0 0 ${CHART.width} ${CHART.height}" role="img" aria-label="Price over time">` +
    `<defs><linearGradient id="f" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="${color}" stop-opacity="0.22"/><stop offset="100%" stop-color="${color}" stop-opacity="0"/></linearGradient></defs>` +
    grid(axes, plot) +
    `<g transform="translate(${plot.x} ${plot.top})">` +
    `<path d="${path.area}" fill="url(#f)"/>` +
    `<path d="${path.line}" fill="none" stroke="${color}" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round"/>` +
    `<circle cx="${path.end.x - 4}" cy="${path.end.y}" r="4.5" fill="${C.bg}" stroke="${color}" stroke-width="2.5"/>` +
    `</g>${dates}</svg>`
  );
}

/** Every market's price at its due date: points joined by a line, from today to the last due date. */
function timelineChart(markets: EmbedMarket[], chosen: number, axes: boolean, now: number): string {
  const left = axes ? CHART.left : 12;
  const bottom = axes ? CHART.bottom : 8;
  const plot = { x: left, w: CHART.width - left - 16, top: 12, h: CHART.height - bottom - 12 };
  const shown = markets
    .map((m, i) => ({ m, i, due: Date.parse(m.dueAt) }))
    .filter((p) => p.m.status !== 'voided' && Number.isFinite(p.due));
  const end = Math.max(now + 86_400_000, ...shown.map((p) => p.due));
  const x = (t: number) =>
    Math.round((plot.x + ((Math.min(Math.max(t, now), end) - now) / (end - now)) * plot.w) * 100) / 100;
  const y = (p: number) => Math.round((plot.top + (1 - Math.min(Math.max(p, 0), 1)) * plot.h) * 100) / 100;
  const points = shown.map((p) => ({
    ...p,
    cx: x(p.due),
    cy: y(p.m.status === 'resolved' ? (p.m.resolvedOutcome === 'yes' ? 1 : 0) : p.m.yes),
  }));
  const line = points.map((p, n) => `${n === 0 ? 'M' : 'L'}${p.cx},${p.cy}`).join(' ');
  const dots = points
    .map(
      (p) =>
        `<circle cx="${p.cx}" cy="${p.cy}" r="${p.i === chosen ? 5.5 : 4}" fill="${C.bg}" stroke="${marketColor(p.i)}" stroke-width="2.5"/>` +
        (axes
          ? `<text x="${p.cx}" y="${CHART.height - 6}" text-anchor="middle" font-size="10.5" fill="${C.faint}">${day(p.due).slice(0, 7)}</text>`
          : ''),
    )
    .join('');
  return (
    `<svg viewBox="0 0 ${CHART.width} ${CHART.height}" role="img" aria-label="Price by due date">` +
    grid(axes, plot) +
    (points.length > 1
      ? `<path d="${line}" fill="none" stroke="${C.muted}" stroke-width="1.5" stroke-dasharray="5 5"/>`
      : '') +
    dots +
    `</svg>`
  );
}

/** "▲ 4 pts today", or nothing when it hasn't moved. */
function moved(m: EmbedMarket): string {
  if (m.yesDayAgo === null) return '';
  const pts = Math.round((m.yes - m.yesDayAgo) * 100);
  if (pts === 0) return '';
  return `<span class="move" style="color:${pts > 0 ? C.yes : C.no}">${pts > 0 ? '▲' : '▼'} ${Math.abs(pts)} pts today</span>`;
}

const STYLE = `
*{box-sizing:border-box}html,body{margin:0;height:100%}
body{background:${C.bg};color:${C.ink};font:15px/1.35 Inter,system-ui,-apple-system,"Segoe UI",sans-serif}
a.card{display:flex;flex-direction:column;height:100%;min-height:120px;padding:14px 18px 10px;color:inherit;text-decoration:none}
.id{color:${C.faint};font-size:12px;letter-spacing:.04em}
.title{min-width:0;overflow-wrap:anywhere;margin:2px 0 8px;font:400 18px/1.25 Gelasio,Georgia,"Times New Roman",serif;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.main{display:flex;align-items:baseline;gap:10px;flex-wrap:wrap}
.big{font:400 44px/1 Gelasio,Georgia,serif}
.unit{font-weight:600;font-size:15px;color:${C.yes}}
.sub{color:${C.muted};font-size:14px}
.move{font-size:13px}
.chart{flex:1;min-height:0;display:flex;align-items:flex-end;margin-top:8px}
svg{width:100%;height:auto;max-height:100%;display:block}
.foot{display:flex;justify-content:space-between;align-items:center;margin-top:8px;padding-top:7px;border-top:1px solid ${C.rule};color:${C.muted};font-size:12px}
.brand{font-family:Gelasio,Georgia,serif;font-size:15px;color:${C.ink}}
.brand i{display:inline-block;width:9px;height:9px;background:${C.ink};margin-left:6px}
a.card:hover .title{text-decoration:underline}
`;

/**
 * The embed page, as a whole HTML document. The whole card links back to the problem's page, in a new tab. It has
 * no script, loads no font or image, and its policy (`app/embed`) allows nothing but its own inline style.
 */
export function embedHtml(input: EmbedInput): string {
  const { options, markets, now } = input;
  const i = chosenMarket(markets, options);
  const m = i === -1 ? null : markets[i];
  const resolved = m?.status === 'resolved' ? m.resolvedOutcome : null;

  const head = m
    ? `<div class="main">${
        resolved
          ? `<span class="sub">resolved</span><span class="big" style="color:${resolved === 'yes' ? C.yes : C.no}">${resolved.toUpperCase()}</span>`
          : `<span class="big" style="color:${marketColor(i)}">${pct(m.yes)}</span><span class="unit">YES</span>`
      }<span class="sub">${html(m.label)}</span>${resolved ? '' : moved(m)}</div>`
    : `<div class="sub">No market yet: open the first one.</div>`;

  const chart =
    !m || options.view === 'number'
      ? ''
      : `<div class="chart">${
          options.view === 'timeline'
            ? timelineChart(markets, i, options.axes, now)
            : historyChart(m, i, options.axes, now)
        }</div>`;

  return (
    `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">` +
    `<title>${html(input.title)} · qedmarket</title><style>${STYLE}</style></head><body>` +
    `<a class="card" href="${html(input.href)}" target="_blank" rel="noopener">` +
    `<span class="id">${html(input.id)}</span><span class="title">${html(input.title)}</span>` +
    head +
    chart +
    `<span class="foot"><span class="brand">qedmarket<i></i></span><span>machine-checked proofs</span></span>` +
    `</a></body></html>`
  );
}

/**
 * The policy of the embed page: nothing loads, but its own inline style; and any page may frame it, which is the
 * point (`withSecurityHeaders` then leaves out `X-Frame-Options`).
 */
export const EMBED_POLICY = [
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  "base-uri 'none'",
  "form-action 'none'",
  'frame-ancestors *',
].join('; ');
