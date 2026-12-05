import { ImageResponse } from 'next/og';
import { HEADLINE_DEFAULT, HEADLINES } from '@/lib/headline';
import { marketColor } from '@/lib/market-colors';
import { cardsFor } from '@/server/cards';
import { C, Frame, OG_SIZE, PriceChart, SERIF, cachedPreview, pct, previewFonts, trackUnfurl } from '@/server/og';
import { listMarkets } from '@/server/views';
import { plainTitle } from '@/lib/title-math';

export const dynamic = 'force-dynamic';

/** Markets shown, side by side. */
const SHOWN = 3;
const SPARK = { width: 300, height: 112 };

/**
 * The site's link preview (`og:image` of the home page, and of every page without its own: `app/layout.tsx`): the
 * headline the home page shows, then the most recently traded open markets, each with its question, its YES price
 * and a small chart of it. All of it public on the home page. Cached (`cachedPreview`), and counted in Umami when a
 * service fetches it to show a link (`trackUnfurl`).
 */
export async function GET(req: Request) {
  const res = await cachedPreview(req, '/', draw);
  if (res.ok) trackUnfurl(req, 'home', '/');
  return res;
}

/** The image, read and drawn: only when the cache has none to serve (`cachedPreview`). */
async function draw(): Promise<Response> {
  const now = new Date();
  const [page, fonts] = await Promise.all([
    listMarkets({ status: 'open', grouped: true, sort: 'active', summary: true, limit: SHOWN }),
    previewFonts(),
  ]);
  const cards = await cardsFor(page.items, now);
  const headline = HEADLINES[HEADLINE_DEFAULT];

  return new ImageResponse(
    <Frame foot="Prediction markets, settled by machine-checked proofs">
      <div style={{ display: 'flex', fontFamily: SERIF, fontSize: 54, lineHeight: 1.1 }}>
        {plainTitle(headline.title)}
      </div>
      <div style={{ display: 'flex', marginTop: 10, fontSize: 28, color: C.subtle }}>{headline.subtitle}</div>
      <div style={{ display: 'flex', flex: 1, alignItems: 'flex-end', marginTop: 24, minHeight: 0 }}>
        {cards.map((card, n) => {
          const m = card.markets.find((x) => x.id === card.focus) ?? card.markets[0];
          const i = card.markets.indexOf(m);
          return (
            <div
              key={card.problem.id}
              style={{
                display: 'flex',
                flexDirection: 'column',
                width: SPARK.width + 32,
                marginLeft: n === 0 ? 0 : 'auto',
                padding: '14px 16px 12px',
                border: `1px solid ${C.rule}`,
                background: '#ffffff',
              }}
            >
              <div
                style={{
                  display: 'flex',
                  fontFamily: SERIF,
                  fontSize: 25,
                  lineHeight: 1.2,
                  height: 60,
                  overflow: 'hidden',
                }}
              >
                {plainTitle(card.problem.title)}
              </div>
              <div style={{ display: 'flex', alignItems: 'baseline', marginTop: 6 }}>
                <span style={{ fontFamily: SERIF, fontSize: 44, color: marketColor(i) }}>{pct(m.yes)}</span>
                <span style={{ fontSize: 18, fontWeight: 600, color: C.yes, marginLeft: 8 }}>YES</span>
                <span style={{ fontSize: 18, color: C.muted, marginLeft: 'auto' }}>{m.label}</span>
              </div>
              <div style={{ display: 'flex', marginTop: 8 }}>
                <PriceChart
                  series={[{ points: m.history.map((p) => ({ at: Date.parse(p.at), yes: p.yes })), yes: m.yes }]}
                  colors={[marketColor(i)]}
                  width={SPARK.width}
                  height={SPARK.height}
                  now={now.getTime()}
                  stroke={3}
                />
              </div>
            </div>
          );
        })}
      </div>
    </Frame>,
    {
      ...OG_SIZE,
      fonts,
    },
  );
}
