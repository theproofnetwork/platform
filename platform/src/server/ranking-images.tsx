import { ImageResponse } from 'next/og';
import type { ReactNode } from 'react';
import { RANKING_COLUMNS } from '@/app/ranking/rank-columns';
import { day } from '@/lib/format';
import { INSTITUTION_SORT_PHRASES, type InstitutionSort } from '@/lib/institutions';
import { type Figure, type RankingImageQuery, rankingFigure, signedFigure } from '@/lib/ranking-share';
import { findInstitution, institutionRanking } from './institution-stats';
import { C, Frame, OG_SIZE, SERIF, previewFonts } from './og';
import { rankedInstitutions, ranking } from './views';

/**
 * The link previews of the rankings (#361), drawn as a problem's is (`/problems/<n>/image`, `server/og.tsx`): the
 * traders' ranking's top five, the institutions' top five, and one institution's rank and numbers. Each shows the date,
 * since a ranking is only true on a day. All of it is on the pages anyway: the same rows, the same rounded amounts,
 * and no count of an account's trades or markets (#78). Amounts are written without the currency sign, which the fonts
 * the renderer has may not draw (𝕚). The renderer doesn't flatten fragments: each group is a column of its own.
 */

const TOP = 5;

const tone = (f: Figure) => (f.tone === 'up' ? C.yes : f.tone === 'down' ? C.no : C.ink);

/** A ranking's heading: what it is, then what it is ranked by and who. */
function Heading({ label, title, sub }: { label: string; title: string; sub: string }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column' }}>
      <div style={{ display: 'flex', color: C.faint, fontSize: 24, letterSpacing: 1 }}>{label}</div>
      <div style={{ display: 'flex', marginTop: 6, fontFamily: SERIF, fontSize: 54, lineHeight: 1.1 }}>{title}</div>
      <div style={{ display: 'flex', marginTop: 6, fontSize: 26, color: C.muted }}>{sub}</div>
    </div>
  );
}

/** The rows of a top list: place, name, an aside, the figure the list is sorted by. */
function Rows({ rows }: { rows: { rank: number; name: string; aside?: string; figure: Figure }[] }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', marginTop: 18 }}>
      {rows.map((r) => (
        <div
          key={`${r.rank}-${r.name}`}
          style={{
            display: 'flex',
            alignItems: 'baseline',
            height: 54,
            borderTop: `1px solid ${C.rule}`,
            paddingTop: 8,
          }}
        >
          <span style={{ display: 'flex', width: 64, color: C.faint, fontSize: 30 }}>{r.rank}</span>
          <span
            style={{
              display: 'flex',
              flex: 1,
              fontFamily: SERIF,
              fontSize: 34,
              maxHeight: 40,
              overflow: 'hidden',
            }}
          >
            {r.name}
          </span>
          {r.aside && <span style={{ display: 'flex', color: C.muted, fontSize: 24, marginRight: 28 }}>{r.aside}</span>}
          <span style={{ display: 'flex', fontSize: 34, fontWeight: 600, color: tone(r.figure) }}>{r.figure.text}</span>
        </div>
      ))}
    </div>
  );
}

function Foot({ now }: { now: Date }) {
  return <span style={{ display: 'flex' }}>{day(now)}</span>;
}

function draw(children: ReactNode, now: Date, fonts: Awaited<ReturnType<typeof previewFonts>>) {
  return new ImageResponse(<Frame foot={<Foot now={now} />}>{children}</Frame>, { ...OG_SIZE, fonts });
}

/**
 * The traders' ranking: its top five by the column asked for, on the board asked for. A board that isn't shown is a
 * 404, as the page of one that doesn't exist.
 */
export async function drawRankingImage(q: RankingImageQuery): Promise<Response> {
  const now = new Date();
  if (q.institution !== null && !(await rankedInstitutions()).some((i) => i.name === q.institution)) {
    return new Response('Not found', { status: 404 });
  }
  const [rows, fonts] = await Promise.all([
    ranking({
      limit: TOP,
      agents: true,
      sort: q.sort,
      order: q.order,
      institution: q.institution ?? undefined,
    }),
    previewFonts(),
  ]);
  const column = RANKING_COLUMNS.find((c) => c.sort === q.sort)!;
  return draw(
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
      <Heading
        label="RANKING"
        title={`By ${column.phrase}`}
        sub={`${q.institution ?? 'Everyone'}${q.order === 'asc' ? ' · least first' : ''}`}
      />
      {rows.length === 0 ? (
        <span style={{ display: 'flex', marginTop: 28, fontSize: 28, color: C.muted }}>No one to rank yet.</span>
      ) : (
        <Rows
          rows={rows.map((r) => ({
            rank: r.rank,
            name: `@${r.handle}`,
            figure: rankingFigure(q.sort, r),
          }))}
        />
      )}
    </div>,
    now,
    fonts,
  );
}

/** The institutions' ranking: its top five by the order asked for, with how many traders each has. */
export async function drawInstitutionsImage(sort: InstitutionSort, order: 'asc' | 'desc'): Promise<Response> {
  const now = new Date();
  const [rows, fonts] = await Promise.all([institutionRanking(sort, order), previewFonts()]);
  return draw(
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
      <Heading label="INSTITUTIONS" title={`By ${INSTITUTION_SORT_PHRASES[sort]}`} sub="Who is ahead on qedmarket" />
      {rows.length === 0 ? (
        <span style={{ display: 'flex', marginTop: 28, fontSize: 28, color: C.muted }}>No institution yet.</span>
      ) : (
        <Rows
          rows={rows.slice(0, TOP).map((r) => ({
            rank: r.rank,
            name: r.name,
            aside: `${r.traders} ${r.traders === 1 ? 'trader' : 'traders'}`,
            figure:
              sort === 'proofs'
                ? { text: String(r.proofs), tone: null }
                : signedFigure(sort === 'total' ? r.gainMicro : r.averageGainMicro),
          }))}
        />
      )}
    </div>,
    now,
    fonts,
  );
}

/** One institution: its rank, large, and its traders, its gain per trader and its total gain. */
export async function drawInstitutionImage(name: string): Promise<Response> {
  const now = new Date();
  // A name the ranking doesn't show is a 404, as it is for its page.
  if (!(await rankedInstitutions()).some((i) => i.name === name)) return new Response('Not found', { status: 404 });
  const [found, fonts] = await Promise.all([findInstitution(name), previewFonts()]);
  if (!found) return new Response('Not found', { status: 404 });
  const size = name.length > 60 ? 44 : name.length > 36 ? 52 : 62;
  const stat = (label: string, value: Figure | string) => (
    <div style={{ display: 'flex', flexDirection: 'column', marginRight: 56 }}>
      <span style={{ display: 'flex', fontSize: 22, color: C.muted }}>{label}</span>
      <span
        style={{
          display: 'flex',
          marginTop: 4,
          fontFamily: SERIF,
          fontSize: 54,
          color: typeof value === 'string' ? C.ink : tone(value),
        }}
      >
        {typeof value === 'string' ? value : value.text}
      </span>
    </div>
  );
  return draw(
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
      <div style={{ display: 'flex', color: C.faint, fontSize: 24, letterSpacing: 1 }}>INSTITUTION</div>
      <div
        style={{
          display: 'flex',
          marginTop: 8,
          fontFamily: SERIF,
          fontSize: size,
          lineHeight: 1.15,
          maxHeight: size * 1.15 * 2 + 4,
          overflow: 'hidden',
        }}
      >
        {name}
      </div>
      <div style={{ display: 'flex', flex: 1, alignItems: 'flex-end', marginTop: 16 }}>
        <div style={{ display: 'flex', flexDirection: 'column', width: 380 }}>
          <span
            style={{ display: 'flex', fontFamily: SERIF, fontSize: 150, lineHeight: 1 }}
          >{`#${found.ranks.average}`}</span>
          <span style={{ display: 'flex', marginTop: 6, fontSize: 26, color: C.muted }}>
            {`of ${found.ranks.of} institutions`}
          </span>
        </div>
        <div style={{ display: 'flex', marginLeft: 'auto', paddingBottom: 8 }}>
          {stat('traders', String(found.traders))}
          {stat('gain per trader', signedFigure(found.averageGainMicro))}
          {stat('total gain', signedFigure(found.gainMicro))}
        </div>
      </div>
    </div>,
    now,
    fonts,
  );
}
