import { asc, sql } from 'drizzle-orm';
import { getDb } from '@/db';
import { problems } from '@/db/schema';
import type { SitemapProblem } from '@/lib/crawlers';
import type { Db } from './ledger';

/**
 * Every problem, for `/sitemap.xml` (#450), in the order they were made. A sitemap holds up to 50,000 URLs; past
 * that it must be split into several under an index.
 */
export async function sitemapProblems(database: Db = getDb()): Promise<SitemapProblem[]> {
  return database
    .select({
      number: problems.number,
      slug: problems.slug,
      // Its last comment, or when it was made: a trade moves a price, not worth a recrawl each time.
      updatedAt: sql<Date>`coalesce(${problems.lastCommentAt}, ${problems.createdAt})`.mapWith(
        (v: string | Date) => new Date(v),
      ),
    })
    .from(problems)
    .orderBy(asc(problems.number));
}
