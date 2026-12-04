import { institutionOfSegment } from '@/lib/institutions';
import { institutionImagePath } from '@/lib/ranking-share';
import { cachedPreview, trackUnfurl } from '@/server/og';
import { drawInstitutionImage } from '@/server/ranking-images';
import { rankedInstitutions } from '@/server/views';

export const dynamic = 'force-dynamic';

/**
 * One institution's link preview (#361, `og:image` of `/institutions/<name>`): its place among the institutions, large,
 * with its traders, its gain per trader and its total gain, and the date. An institution the ranking doesn't show is a
 * 404, as its page is, and is told apart from an unknown one by nothing. Cached and counted as a problem's is.
 */
export async function GET(req: Request, { params }: { params: Promise<{ name: string }> }) {
  const segment = (await params).name;
  // Looked up before the cache, so a name that is none never makes a copy of its own.
  const shown = await rankedInstitutions();
  const name = institutionOfSegment(
    segment,
    shown.map((i) => i.name),
  );
  if (name === null) return new Response('Not found', { status: 404 });
  const path = institutionImagePath(name);
  const res = await cachedPreview(req, path, () => drawInstitutionImage(name));
  if (res.ok) trackUnfurl(req, 'institution', path);
  return res;
}
