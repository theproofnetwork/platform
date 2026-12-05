import { ImageResponse } from 'next/og';
import { shares } from '@/lib/format';
import { plainPreview } from '@/lib/markdown-tree';
import { COMMENT_IMAGE, UUID } from '@/lib/paths';
import { shortId } from '@/lib/problem-numbers';
import { getComment, getCommentEntry, isRemoved } from '@/server/comments';
import { cachedPreview, trackUnfurl } from '@/server/og';
import { plainTitle } from '@/lib/title-math';

export const dynamic = 'force-dynamic';

/** How much of the comment the image shows, at most. */
const PREVIEW_CHARS = 280;

const C = {
  bg: '#fefefd',
  ink: '#1d1d1d',
  muted: '#777',
  faint: '#aaa',
  rule: '#ddd',
  accent: '#1f4e8c',
  yes: '#1a7f37',
  no: '#b31b1b',
};

/**
 * A comment's link preview (`og:image` of the page `/comments/<id>` lands on):
 * who wrote it, what they hold in the problem's markets (coarsened, as the
 * page shows it: `lib/stake.ts`) and the start of what they wrote, under the
 * problem's short id and title. Everything in it is public on the page; the
 * comment's text is drawn as text, never markup. Counted in Umami when a
 * service fetches it to show a link (`trackUnfurl`).
 */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const id = (await params).id.toLowerCase();
  if (!UUID.test(id)) return new Response('Not found', { status: 404 });
  // Asked before the cache, which may hold the image drawn before an admin removed it (#314).
  if (await isRemoved(id)) return new Response('Not found', { status: 404 });
  const res = await cachedPreview(req, `/comments/${id}`, () => draw(id));
  if (res.ok) trackUnfurl(req, 'comment', `/comments/${id}`);
  return res;
}

/** The image, read and drawn: only when the cache has none to serve (`cachedPreview`). */
async function draw(id: string): Promise<Response> {
  const [entry, view] = await Promise.all([getCommentEntry(id), getComment(id, null)]);
  if (!entry || !view || entry.removed) return new Response('Not found', { status: 404 });

  const stake = view.author.stake;
  const text = plainPreview(entry.body, PREVIEW_CHARS);
  const size = text.length > 180 ? 36 : text.length > 90 ? 42 : 50;

  return new ImageResponse(
    <div
      style={{
        width: '100%',
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        background: C.bg,
        color: C.ink,
        padding: '56px 72px',
        fontSize: 28,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'baseline', color: C.muted, fontSize: 26 }}>
        <span style={{ color: C.faint, marginRight: 18 }}>{shortId(entry.problem.number)}</span>
        <span style={{ display: 'flex', flex: 1, overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' }}>
          {plainTitle(entry.problem.title)}
        </span>
      </div>

      <div style={{ display: 'flex', alignItems: 'baseline', marginTop: 40, flexWrap: 'wrap' }}>
        {entry.agent && (
          <span
            style={{ border: `1px solid ${C.rule}`, color: C.muted, fontSize: 18, padding: '2px 8px', marginRight: 14 }}
          >
            AGENT
          </span>
        )}
        <span style={{ fontWeight: 700, marginRight: 14 }}>{entry.author.displayName}</span>
        {/* The platform account's official tick (#78). */}
        {entry.author.official && (
          <svg width="26" height="26" viewBox="0 0 24 24" style={{ marginRight: 14, alignSelf: 'center' }}>
            <circle cx="12" cy="12" r="10" fill="none" stroke={C.accent} strokeWidth="2" />
            <path d="m8 12 3 3 5-6" fill="none" stroke={C.accent} strokeWidth="2" />
          </svg>
        )}
        <span style={{ color: C.muted, marginRight: 22 }}>@{entry.author.handle}</span>
        {stake.length === 0 ? (
          <span style={{ color: C.muted }}>no position</span>
        ) : (
          <span style={{ display: 'flex', color: C.muted }}>
            <span style={{ marginRight: 8 }}>holding</span>
            <span style={{ color: C.ink, marginRight: 8 }}>{shares(stake[0].sharesMicro, 1)}</span>
            <span style={{ color: stake[0].outcome === 'yes' ? C.yes : C.no, marginRight: 8 }}>
              {stake[0].outcome.toUpperCase()}
            </span>
            <span>@ {stake[0].market}</span>
            {stake.length > 1 && <span style={{ color: C.ink, marginLeft: 8 }}>+{stake.length - 1}</span>}
          </span>
        )}
      </div>

      <div
        style={{
          display: 'flex',
          flex: 1,
          marginTop: 28,
          paddingLeft: 24,
          borderLeft: `3px solid ${C.rule}`,
          fontSize: size,
          lineHeight: 1.35,
          overflow: 'hidden',
        }}
      >
        {text || '…'}
      </div>

      <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 28, fontSize: 24 }}>
        <span style={{ display: 'flex', alignItems: 'center' }}>
          qedmarket
          <span style={{ width: 16, height: 16, background: C.ink, marginLeft: 8 }} />
        </span>
        <span style={{ color: C.muted }}>Proof markets</span>
      </div>
    </div>,
    COMMENT_IMAGE,
  );
}
