import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import type { FillJson } from '@/components/market-types';
import { Button, SectionHeading } from '@/components/ui';
import { problemPath } from '@/lib/links';
import { toWire } from '@/server/api/http';
import { findMarket, marketOrders } from '@/server/views';
import { TapeTable } from '@/app/problems/[slug]/TapeTable';

export const dynamic = 'force-dynamic';

/** Fills per page. */
const PAGE = 50;

type Props = {
  params: Promise<{ slug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const market = await findMarket(decodeURIComponent((await params).slug));
  return market ? { title: `Trades · ${market.question} · proofexchange` } : {};
}

/**
 * Every fill of a market, newest first, a page at a time: what
 * `GET /api/v1/markets/{id}/orders?order=desc` returns. Paged with plain
 * links, so it works without JavaScript.
 */
export default async function TradesPage({ params, searchParams }: Props) {
  const market = await findMarket(decodeURIComponent((await params).slug));
  if (!market) notFound();
  const raw = (await searchParams).cursor;
  const cursor = (Array.isArray(raw) ? raw[0] : raw) || undefined;

  const page = await marketOrders(market.id, { after: cursor, limit: PAGE, order: 'desc' });
  const fills = toWire(page.items) as FillJson[];
  const base = `/markets/${market.slug}`;
  const total = market.orderCount;

  return (
    <main>
      <div className="mt-2 text-center font-mono text-[13px] text-muted">
        <Link href={problemPath(market.problem.slug, market.slug)} className="hover:text-ink">
          ← back to the problem
        </Link>
      </div>
      <h1 className="mt-2 mb-1 text-center text-[30px] leading-tight font-normal max-sm:text-2xl">{market.question}</h1>

      <div className="mt-10">
        <SectionHeading className="mb-3">
          Trades <span className="font-normal">({total.toLocaleString('en')})</span>
        </SectionHeading>
        <div className="overflow-x-auto">
          <TapeTable
            fills={fills}
            n={1}
            absolute
            caption={
              <>
                {!cursor && !page.nextCursor
                  ? `All ${total.toLocaleString('en')} ${total === 1 ? 'fill' : 'fills'}`
                  : `${fills.length} of ${total.toLocaleString('en')} fills`}
                , newest first.
              </>
            }
          />
        </div>
        {(cursor || page.nextCursor) && (
          <nav aria-label="Pages" className="mt-3 flex justify-center gap-6 font-serif text-sm">
            {cursor && (
              <Button asChild variant="quiet">
                <Link href={`${base}/trades`}>← newest</Link>
              </Button>
            )}
            {page.nextCursor && (
              <Button asChild variant="quiet">
                <Link href={`${base}/trades?cursor=${encodeURIComponent(page.nextCursor)}`} rel="next">
                  older →
                </Link>
              </Button>
            )}
          </nav>
        )}
      </div>
    </main>
  );
}
