import { ImageResponse } from 'next/og';
import type { CardMarket } from '@/lib/cards';
import { marketColor } from '@/lib/market-colors';
import { shortId } from '@/lib/problem-numbers';
import { cardsFor } from '@/server/cards';
import { C, Frame, OG_SIZE, PriceChart, SERIF, cachedPreview, pct, previewFonts, trackUnfurl } from '@/server/og';
import { findProblem, presentProblem } from '@/server/views';
import { plainTitle } from '@/lib/title-math';

export const dynamic = 'force-dynamic';

/** Lines drawn at most: past this a chart reads as noise at preview size. */
const MAX_LINES = 4;
const CHART = { width: 640, height: 210 };
/** Fewer traders than this aren't counted on the image: a small number reads as an empty market. */
const MIN_TRADERS = 25;

/** The market a preview is about: the soonest open one, else the soonest. */
function lead(markets: CardMarket[]): number {
  const i = markets.findIndex((m) => m.status === 'open');
  return i === -1 ? 0 : i;
}

/** "▲ 4 pts today", or nothing when it hasn't moved (or never traded) in the last day. */
function change(m: CardMarket): { text: string; color: string } | null {
  if (m.yesDayAgo === null) return null;
  const pts = Math.round((m.yes - m.yesDayAgo) * 100);
  if (pts === 0) return null;
  return { text: `${pts > 0 ? '▲' : '▼'} ${Math.abs(pts)} pts today`, color: pts > 0 ? C.yes : C.no };
}

/**
 * A problem's link preview (`og:image` of `/problems/<n>`, `generateMetadata` there): its question, the soonest open
 * market's YES price, large, with its move today, and every market's price over time as on the page, in the page's
 * colours. All of it is public on the page. Cached (`cachedPreview`), and counted in Umami when a service fetches it
 * to show a link (`trackUnfurl`).
 */
export async function GET(req: Request, { params }: { params: Promise<{ slug: string }> }) {
  let ref: string;
  try {
    ref = decodeURIComponent((await params).slug);
  } catch {
    return new Response('Not found', { status: 404 });
  }
  const path = `/problems/${encodeURIComponent(ref)}`;
  const res = await cachedPreview(req, path, () => draw(ref));
  if (res.ok) trackUnfurl(req, 'problem', path);
  return res;
}

/** The image, read and drawn: only when the cache has none to serve (`cachedPreview`). */
async function draw(ref: string): Promise<Response> {
  const problem = await findProblem(ref);
  if (!problem) return new Response('Not found', { status: 404 });
  const now = new Date();
  const view = await presentProblem(problem);
  const [card, fonts] = await Promise.all([
    view.markets.length > 0 ? cardsFor([view.markets[0]], now).then((c) => c[0]) : null,
    previewFonts(),
  ]);

  const markets = card?.markets ?? [];
  const li = lead(markets);
  const m = markets[li];
  // The lead market first (filled, on top), then the others, each in its colour on the page.
  const shown = [li, ...[...markets.keys()].filter((i) => i !== li)].slice(0, MAX_LINES);
  const series = shown.map((i) => ({
    points: markets[i].history.map((p) => ({ at: Date.parse(p.at), yes: p.yes })),
    yes: markets[i].yes,
  }));
  const moved = m ? change(m) : null;
  const title = plainTitle(view.question);
  const titleSize = title.length > 80 ? 42 : title.length > 50 ? 48 : title.length > 34 ? 54 : 60;
  const resolved = m?.status === 'resolved' ? m.resolvedOutcome : null;
  // Counts only where they speak for the problem: several markets, a crowd of traders.
  const facts = [
    ...(markets.length > 1 ? [`${markets.length} markets`] : []),
    ...(view.traderCount >= MIN_TRADERS ? [`${view.traderCount} traders`] : []),
    'settled in Lean',
  ];

  return new ImageResponse(
    <Frame
      foot={
        <span style={{ display: 'flex' }}>
          {facts.map((f, n) => (
            <span key={f} style={{ display: 'flex' }}>
              {n > 0 && <span style={{ color: C.faint, margin: '0 14px' }}>·</span>}
              {f}
            </span>
          ))}
        </span>
      }
    >
      <div style={{ display: 'flex', alignItems: 'baseline', color: C.faint, fontSize: 24, letterSpacing: 1 }}>
        {shortId(problem.number)}
      </div>
      <div
        style={{
          display: 'flex',
          marginTop: 8,
          fontFamily: SERIF,
          fontSize: titleSize,
          lineHeight: 1.15,
          maxHeight: titleSize * 1.15 * 2 + 4,
          overflow: 'hidden',
        }}
      >
        {title}
      </div>

      <div style={{ display: 'flex', flex: 1, alignItems: 'flex-end', marginTop: 16, minHeight: 0 }}>
        {m ? (
          <>
            <div style={{ display: 'flex', flexDirection: 'column', width: 360, paddingBottom: 4 }}>
              {resolved ? (
                <div style={{ display: 'flex', flexDirection: 'column' }}>
                  <span style={{ fontSize: 24, color: C.muted }}>resolved</span>
                  <span
                    style={{
                      fontFamily: SERIF,
                      fontSize: 92,
                      lineHeight: 1,
                      color: resolved === 'yes' ? C.yes : C.no,
                    }}
                  >
                    {resolved.toUpperCase()}
                  </span>
                </div>
              ) : (
                <div style={{ display: 'flex', alignItems: 'baseline' }}>
                  <span style={{ fontFamily: SERIF, fontSize: 92, lineHeight: 1, color: marketColor(li) }}>
                    {pct(m.yes)}
                  </span>
                  <span style={{ fontSize: 30, fontWeight: 600, color: C.yes, marginLeft: 12 }}>YES</span>
                </div>
              )}
              <span style={{ display: 'flex', marginTop: 10, fontSize: 26, color: C.subtle }}>{m.label}</span>
              {moved && (
                <span style={{ display: 'flex', marginTop: 6, fontSize: 22, color: moved.color }}>{moved.text}</span>
              )}
              {/* The other markets, as a legend to the chart. */}
              {shown.length > 1 && (
                <div style={{ display: 'flex', flexDirection: 'column', marginTop: 12 }}>
                  {shown.slice(1).map((i) => (
                    <span key={i} style={{ display: 'flex', alignItems: 'center', fontSize: 20, color: C.muted }}>
                      <span
                        style={{
                          width: 12,
                          height: 12,
                          borderRadius: 6,
                          background: marketColor(i),
                          marginRight: 10,
                        }}
                      />
                      {markets[i].label}
                      <span style={{ color: C.ink, marginLeft: 10 }}>{pct(markets[i].yes)}</span>
                    </span>
                  ))}
                </div>
              )}
            </div>
            <div style={{ display: 'flex', marginLeft: 'auto' }}>
              <PriceChart
                series={series}
                colors={shown.map((i) => marketColor(i))}
                width={CHART.width}
                height={CHART.height}
                now={now.getTime()}
              />
            </div>
          </>
        ) : (
          <span style={{ fontSize: 28, color: C.muted }}>No market yet: open the first one.</span>
        )}
      </div>
    </Frame>,
    {
      ...OG_SIZE,
      fonts,
    },
  );
}
