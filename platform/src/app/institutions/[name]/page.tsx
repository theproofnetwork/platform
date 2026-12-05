import type { Metadata } from 'next';
import { headers } from 'next/headers';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { cache, Suspense } from 'react';
import { InstitutionMark, MARK_SIZE } from '@/components/InstitutionMark';
import { ShareDialog } from '@/components/ShareDialog';
import { BlockSkeleton, TableSkeleton } from '@/components/Skeleton';
import { EmptyState, ExternalLink, SectionHeading, Table, TableBody, Td, Th } from '@/components/ui';
import { CONTACT_EMAIL } from '@/lib/contact';
import { compactMoney } from '@/lib/format';
import { reportLogoHref } from '@/lib/institution-logo';
import { comparePath, institutionOfSegment, institutionPath, institutionsPath } from '@/lib/institutions';
import { institutionImagePath, institutionShareText } from '@/lib/ranking-share';
import { institutionBoardPath } from '@/lib/nav';
import { userPath } from '@/lib/paths';
import { viewerFromHeaders } from '@/server/auth';
import { institutionLogoInfo } from '@/server/institution-logos';
import { findInstitution } from '@/server/institution-stats';
import { shareMetadata } from '@/server/share-metadata';
import { pageUrl } from '@/server/site';
import { ranking, rankedInstitutions } from '@/server/views';
import { rankRows } from '../board-rows';
import { Gain } from '../Gain';
import { RankingTable } from '@/app/ranking/RankingRows';
import { RANKING_COLUMNS } from '@/app/ranking/rank-columns';

export const dynamic = 'force-dynamic';

type Props = { params: Promise<{ name: string }> };

/**
 * The institution the address names, if the traders' ranking shows it: an institution that is not shown (#370)
 * is told apart from one that doesn't exist by nothing, so both are 404. Read once for the title and the page.
 */
const shown = cache(async (segment: string) => {
  const institutions = await rankedInstitutions();
  const name = institutionOfSegment(
    segment,
    institutions.map((i) => i.name),
  );
  return institutions.find((i) => i.name === name) ?? null;
});

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const found = await shown((await params).name);
  if (!found) return {};
  // What its preview shows, in words: the numbers are on the image and the page, not in the tags.
  return shareMetadata({
    title: `${found.name} · qedmarket`,
    description: `Where ${found.name} stands among the institutions on qedmarket, and how its traders are doing.`,
    path: institutionPath(found.name),
    imagePath: institutionImagePath(found.name),
    alt: `${found.name}: its place among the institutions on qedmarket, its traders and their gain`,
  });
}

/**
 * The institution with its numbers and places, read once for the page's two parts that need them: the numbers and the
 * share button (#361), which says the place and the total.
 */
const loaded = cache((name: string) => findInstitution(name));

/** Rows of an institution's traders listed at once: the table folds the rest, as the ranking does. */
const SHOWN = 500;

/**
 * One institution's page (#362): its numbers, where it ranks among the institutions, and the traders from it who show
 * it, as on its board. What `GET /api/v1/institutions/{name}` returns.
 *
 * Which institutions have a page is the traders' ranking's rule (`rankedInstitutions`, #370); another name is a
 * 404 whether it is unknown or hidden. The name is read first, the one cheap read that decides the 404; the numbers and
 * the traders stream in each when read (#289).
 *
 * The numbers add up every account from the institution, the people who hide it too (#370): hidden, not left out. Only
 * the list of traders leaves them out. Amounts are to two significant figures, and no count of trades or markets is
 * shown (#78); an institution with one trader is that trader's numbers, which the page doesn't hide.
 */
export default async function InstitutionPage({ params }: Props) {
  const found = await shown((await params).name);
  if (!found) notFound();
  const { name } = found;
  // Its icon, if our copy has one: a small read of the cache, never a request to the institution's site.
  const logo = await institutionLogoInfo(name);

  return (
    <main>
      <div className="mt-2 text-center">
        <h1 className="mb-1 text-[30px] leading-tight font-normal max-sm:text-2xl">
          <InstitutionMark
            name={name}
            size={MARK_SIZE.heading}
            logos={logo ? new Set([name]) : undefined}
            colorful
            className="mr-2.5"
          />
          {name}
        </h1>
        <p className="mb-4 text-[15px] text-subtle">
          {found.traders === 1 ? '1 trader' : `${found.traders} traders`} on qedmarket.{' '}
          <Link href={institutionsPath} className="underline">
            All institutions
          </Link>
        </p>
        {logo && (
          // The icon is the institution's own mark, shown to identify it: where it came from, and how to have it removed.
          <p data-institution-icon-source className="-mt-2 mb-4 font-sans text-xs text-faint">
            Icon from{' '}
            <ExternalLink href={`https://${logo.domain}`} className="text-faint">
              {logo.domain}
            </ExternalLink>
            .{' '}
            <a href={reportLogoHref(CONTACT_EMAIL, name, logo.domain)} className="underline">
              Remove or report
            </a>
          </p>
        )}
      </div>
      {/* The place and the total go in the text, so it comes when they are read (#361). */}
      <div className="mb-4 flex justify-center">
        <Suspense fallback={<BlockSkeleton className="h-[30px] w-9" />}>
          <Share name={name} />
        </Suspense>
      </div>
      <Suspense fallback={<TableSkeleton rows={6} />}>
        <Numbers name={name} />
      </Suspense>
      <section className="mt-10">
        <SectionHeading className="mb-1">Traders</SectionHeading>
        <p className="font-sans text-[13px] text-muted">
          The traders from {name} who show their institution, as on{' '}
          <Link href={institutionBoardPath(name)} className="underline">
            its board on the ranking
          </Link>
          .
        </p>
        <Suspense fallback={<TableSkeleton rows={8} />}>
          <Traders name={name} />
        </Suspense>
      </section>
      <p className="mt-6 text-center font-sans text-[13px] text-muted">
        <Link href={comparePath([name])} className="underline">
          Compare {name} with other institutions
        </Link>
      </p>
      <p className="mt-2 text-center font-sans text-xs text-faint">
        People who hide their institution on their account still count in these numbers. They are not listed here.
      </p>
    </main>
  );
}

/** Sharing the page: its place, its traders and its total gain, and its picture. */
async function Share({ name }: { name: string }) {
  const institution = await loaded(name);
  if (!institution) return null;
  return (
    <ShareDialog
      url={pageUrl(institutionPath(name))}
      text={institutionShareText({
        name,
        rank: institution.ranks.total,
        traders: institution.traders,
        gainMicro: institution.gainMicro,
      })}
      title="Share this institution"
      boxed
    />
  );
}

async function Numbers({ name }: { name: string }) {
  const institution = await loaded(name);
  if (!institution) return <EmptyState>No numbers yet.</EmptyState>;
  const { ranks, best } = institution;
  const place = (n: number) => `${n} of ${ranks.of}`;
  return (
    // A table body never wraps, which suits figures. The labels do wrap: unwrapped, the table is wider than a phone (#333).
    <Table>
      <thead>
        <tr>
          <Th className="w-1/2">Numbers</Th>
          <Th numeric>&nbsp;</Th>
          <Th numeric className="pl-5">
            Place
          </Th>
        </tr>
      </thead>
      <TableBody>
        <tr>
          <Td className="font-serif text-[15px] whitespace-normal">Total gain</Td>
          <Td numeric>
            <Gain micro={institution.gainMicro} />
          </Td>
          <Td numeric className="pl-5">
            {place(ranks.total)}
          </Td>
        </tr>
        <tr>
          <Td className="font-serif text-[15px] whitespace-normal">Average gain per trader</Td>
          <Td numeric>
            <Gain micro={institution.averageGainMicro} />
          </Td>
          <Td numeric className="pl-5">
            {place(ranks.average)}
          </Td>
        </tr>
        <tr>
          <Td className="font-serif text-[15px] whitespace-normal">Accepted proofs</Td>
          <Td numeric>{institution.proofs}</Td>
          <Td numeric className="pl-5">
            {place(ranks.proofs)}
          </Td>
        </tr>
        <tr>
          <Td className="font-serif text-[15px] whitespace-normal">Traded</Td>
          <Td numeric>{compactMoney(institution.volumeMicro)}</Td>
          <Td />
        </tr>
        <tr>
          <Td className="font-serif text-[15px] whitespace-normal">Best trader</Td>
          <Td numeric>
            {best ? (
              <>
                <Link href={userPath(best.handle)} className="hover:underline">
                  @{best.handle}
                </Link>{' '}
                <Gain micro={best.gainMicro} />
              </>
            ) : (
              <span className="text-faint">—</span>
            )}
          </Td>
          <Td />
        </tr>
      </TableBody>
    </Table>
  );
}

async function Traders({ name }: { name: string }) {
  const viewer = (await viewerFromHeaders(await headers()))?.account;
  const rows = await ranking({ limit: SHOWN, agents: true, institution: name, viewer: viewer?.id });
  if (rows.length === 0) return <EmptyState>No one from {name} shows their institution.</EmptyState>;
  return (
    <RankingTable
      me={viewer?.handle ?? null}
      withInstitution={false}
      columns={RANKING_COLUMNS.length + 2}
      rows={rankRows(rows)}
      head={
        <thead>
          <tr>
            <Th numeric className="w-10">
              #
            </Th>
            <Th className="pl-4">Trader</Th>
            {RANKING_COLUMNS.map((c) => (
              <Th key={c.sort} numeric className="pl-5 whitespace-nowrap" title={c.title}>
                {c.label}
              </Th>
            ))}
          </tr>
        </thead>
      }
    />
  );
}
