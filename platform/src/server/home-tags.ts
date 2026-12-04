import { tagFacetFilter, type HomeQuery } from '@/server/home-list';
import { tagOptions, type TagOption } from '@/lib/tag-options';
import { listTagFacets, listTags } from '@/server/views';

/**
 * The options of the home page's Tag filter (#336) for what its address asks: every tag in use with the number of
 * problems that have it; or, with tags chosen as "and", the tags that can still be chosen with them, each with the
 * number of problems the list would show with it added (`tagFacetFilter`). The tags chosen are always among them.
 */
export async function homeTagOptions(h: HomeQuery, limit: number): Promise<TagOption[]> {
  const facets = tagFacetFilter(h);
  const counts = facets ? await listTagFacets(facets, { limit }) : await listTags({ limit });
  return tagOptions(h.tags, counts, facets ? '0' : undefined);
}
