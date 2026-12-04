import { parseRankingImageQuery, rankingImagePath } from '@/lib/ranking-share';
import { cachedPreview, trackUnfurl } from '@/server/og';
import { drawRankingImage } from '@/server/ranking-images';

export const dynamic = 'force-dynamic';

/**
 * The traders' ranking's link preview (#361, `og:image` of `/ranking`): its top five by the column asked for, on the
 * board asked for (`?sort=`, `?order=`, `?institution=`, as the page takes them; anything else is the default), and the
 * date. Cached and counted as a problem's is (`cachedPreview`, `trackUnfurl`), by the one address each state has
 * (`rankingImagePath`), so a query can't make a new copy.
 */
export async function GET(req: Request) {
  const q = parseRankingImageQuery(new URL(req.url).searchParams);
  const path = rankingImagePath(q);
  const res = await cachedPreview(req, path, () => drawRankingImage(q));
  if (res.ok) trackUnfurl(req, 'ranking', path);
  return res;
}
