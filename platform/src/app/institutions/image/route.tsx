import { DEFAULT_INSTITUTION_SORT, isInstitutionSort } from '@/lib/institutions';
import { institutionsImagePath } from '@/lib/ranking-share';
import { cachedPreview, trackUnfurl } from '@/server/og';
import { drawInstitutionsImage } from '@/server/ranking-images';

export const dynamic = 'force-dynamic';

/**
 * The institutions' ranking's link preview (#361, `og:image` of `/institutions`): its top five by the order asked for
 * (`?sort=`, `?order=`; anything else is the default) with how many traders each has, and the date. Cached and counted
 * as a problem's is, by the one address each state has.
 */
export async function GET(req: Request) {
  const params = new URL(req.url).searchParams;
  const sortParam = params.get('sort');
  const sort = isInstitutionSort(sortParam) ? sortParam : DEFAULT_INSTITUTION_SORT;
  const order = params.get('order') === 'asc' ? 'asc' : 'desc';
  const path = institutionsImagePath({ sort, order });
  const res = await cachedPreview(req, path, () => drawInstitutionsImage(sort, order));
  if (res.ok) trackUnfurl(req, 'institutions', path);
  return res;
}
