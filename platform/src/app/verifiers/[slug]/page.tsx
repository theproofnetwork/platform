import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { Suspense } from 'react';
import { ListSkeleton } from '@/components/Skeleton';
import { AccountHandle } from '@/components/AccountHandle';
import { ProblemCard } from '@/components/cards/Cards';
import { OfficialVerifierTick } from '@/components/cards/VerifierMark';
import { OriginalLink } from '@/components/OurCopy';
import { Button, EmptyState, Fine, KeyValue, Panel, SectionHeading } from '@/components/ui';
import { verifierShortName } from '@/lib/cards';
import type { Fields } from '@/lib/contract/parameters';
import { day, money } from '@/lib/format';
import { userPath, verifierPath } from '@/lib/paths';
import { fieldKind, verifierMarketsQuery } from '@/lib/verifier-fields';
import { toolLabel } from '@/lib/verifier-versions';
import { cardsFor } from '@/server/cards';
import { findVerifier, listMarkets, presentVerifierPage } from '@/server/views';

export const dynamic = 'force-dynamic';

type Props = { params: Promise<{ slug: string }> };

/** Markets shown on the page; the rest are a click away on the market list. */
const MARKETS_SHOWN = 4;

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const v = await findVerifier(decodeURIComponent((await params).slug));
  return v ? { title: `${v.name} · qedmarket` } : {};
}

/**
 * A verifier's page (issue #77, the verifier card's "details"; reworked in #78): beside its name, when and by whom
 * it was registered, and its markets' count and volume; what it checks with, the fields challenges and submissions
 * give it, and what it is pinned to; its other versions; its trending markets, with a link to all of them. What
 * `GET /api/v1/verifiers/{id}` returns.
 */
export default async function VerifierPage({ params }: Props) {
  const found = await findVerifier(decodeURIComponent((await params).slug));
  if (!found) notFound();
  const v = await presentVerifierPage(found);
  const official = v.official;
  const tree = `${v.locator.git.repoUrl}/tree/${v.locator.git.commit}/${v.locator.folder}`;

  const allMarkets = `/?${new URLSearchParams({ q: verifierMarketsQuery(v.name), status: 'all' })}`;
  // The verifier to use instead of a deprecated one (issue #154), usually one of its other versions.
  const successorId = v.deprecated?.successorId;
  const successor = successorId
    ? (v.otherVersions.find((o) => o.id === successorId) ?? (await findVerifier(successorId)))
    : null;

  return (
    <main>
      <div className="mt-2 flex flex-wrap items-baseline justify-between gap-x-6 gap-y-2">
        <h1 className="flex items-center gap-2 text-[30px] leading-tight font-normal max-sm:text-2xl">
          {verifierShortName(v.name)}
          {official && <OfficialVerifierTick className="size-6" />}
        </h1>
        {/* When and by whom it was released, and what trades on it (#78). */}
        <dl
          aria-label="About this verifier"
          className="flex flex-wrap gap-x-5 gap-y-1 font-sans text-[13px] text-muted [&_dd]:text-ink"
        >
          <div className="flex gap-1.5">
            <dt>Released</dt>
            <dd>{day(v.createdAt)}</dd>
          </div>
          <div className="flex gap-1.5">
            <dt>by</dt>
            <dd>
              {v.creator ? (
                <Link href={userPath(v.creator.handle)} className="hover:underline">
                  <AccountHandle handle={v.creator.handle} official={v.creator.official} />
                </Link>
              ) : (
                'qedmarket'
              )}
            </dd>
          </div>
          <div className="flex gap-1.5">
            <dt>Markets</dt>
            <dd className="font-mono">{v.marketCount.toLocaleString('en')}</dd>
          </div>
          <div className="flex gap-1.5">
            <dt>Volume</dt>
            <dd className="font-mono">{money(v.volumeMicro, 0)}</dd>
          </div>
        </dl>
      </div>
      <p className="mt-1 font-mono text-[13px] text-muted">
        {v.name} · {official ? 'official, by qedmarket' : 'third-party'} · {v.state}
        {v.stateReason && `: ${v.stateReason}`}
        {v.deprecated && ' · deprecated'}
      </p>
      {v.deprecated && (
        <Panel className="mt-4 font-sans text-[13px] leading-relaxed">
          <strong className="font-semibold">Deprecated</strong> since {day(v.deprecated.at)}
          {v.deprecated.reason && `: ${v.deprecated.reason.replace(/\.$/, '')}`}. It takes no new challenges or markets;
          its markets go on as before.
          {successor && (
            <>
              {' '}
              Use{' '}
              <Link href={verifierPath(successor.slug)} className="text-accent underline">
                {successor.name} ({successor.slug})
              </Link>{' '}
              instead.
            </>
          )}
        </Panel>
      )}
      {v.description && <p className="mt-4 text-[15px] leading-[1.6]">{v.description}</p>}

      <Panel className="mt-6 space-y-3">
        {/*
          What it checks with at its commit, as declared when it was registered (issue #79). A third
          party's are its own word, and said so: only the official look is the platform's (#95's review).
        */}
        {Object.keys(v.versions).length > 0 && (
          <div>
            {Object.entries(v.versions).map(([tool, version]) => (
              <KeyValue key={tool} label={toolLabel(tool)} className="py-0.5">
                <span className="text-right">
                  <span className="font-mono">{version}</span>
                  {!official && <span className="ml-2 font-sans text-xs text-muted">declared by its author</span>}
                </span>
              </KeyValue>
            ))}
          </div>
        )}
        <FieldList
          title="A challenge gives"
          repository={v.parameters.challenge.source === 'required'}
          fields={v.parameters.challenge.fields}
        />
        {v.challengePresentation?.rules && (
          <div>
            <p className="text-muted">Challenge rules</p>
            <p>{v.challengePresentation.rules.text}</p>
            {v.challengePresentation.rulesUrl && (
              <a href={v.challengePresentation.rulesUrl} className="text-xs text-accent underline">
                Rule documentation
              </a>
            )}
          </div>
        )}
        {Object.entries(v.submissionMethods).map(([id, method]) => (
          <div key={id}>
            <FieldList
              title={method.legacy && method.source === 'repository' ? 'A submission gives' : method.presentation.label}
              repository={method.source === 'repository'}
              upload={method.source === 'upload'}
              fields={method.fields}
            />
            {method.presentation.instructions && <Fine>{method.presentation.instructions}</Fine>}
            {method.docsUrl && (
              <a href={method.docsUrl} className="text-xs text-accent underline">
                Method documentation
              </a>
            )}
          </div>
        ))}
        <div className="border-t border-rule-soft pt-3">
          <KeyValue label="Repository" className="py-0.5">
            <span className="text-right">
              <span className="break-all">{v.locator.git.repoUrl}</span> <OriginalLink href={tree} />
            </span>
          </KeyValue>
          <KeyValue label="Folder" className="py-0.5">
            <span className="font-mono">{v.locator.folder}</span>
          </KeyValue>
          <KeyValue label="Commit" className="py-0.5">
            <span className="font-mono break-all text-right">{v.locator.git.commit}</span>
          </KeyValue>
          <KeyValue label="Image" className="py-0.5">
            <span className="font-mono break-all text-right">{v.locator.image}</span>
          </KeyValue>
          <Fine className="leading-relaxed">
            What runs is the image, pinned by its digest. The repository is its source.
          </Fine>
        </div>
      </Panel>
      <p className="mt-2 text-right font-sans text-[13px]">
        <a href={`/api/v1/verifiers/${v.id}`} className="text-accent underline">
          As JSON
        </a>
      </p>

      {v.otherVersions.length > 0 && (
        <section aria-labelledby="versions" className="mt-8">
          <SectionHeading as="h2" id="versions" className="mb-2">
            Other versions
          </SectionHeading>
          <ul className="divide-y divide-rule-soft border-y border-rule-soft font-sans text-[13px]">
            {v.otherVersions.map((o) => (
              <li key={o.id} className="flex flex-wrap items-baseline gap-x-4 gap-y-0.5 py-2">
                <Link href={verifierPath(o.slug)} className="font-serif text-[15px] text-ink hover:underline">
                  {o.name}
                </Link>
                <span className="font-mono text-xs text-muted">{o.locator.git.commit.slice(0, 7)}</span>
                <span className="font-mono text-xs text-subtle">
                  {Object.entries(o.versions)
                    .map(([tool, version]) => `${toolLabel(tool)} ${version}`)
                    .join(' · ')}
                </span>
                <span className="flex-1" />
                <span className="text-muted">
                  {day(o.createdAt)} ·{' '}
                  {o.deprecated && o.state !== 'blocked'
                    ? 'deprecated'
                    : o.state === 'ready'
                      ? 'takes markets'
                      : o.state}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {/* Its markets stream in when read (#289); the rest of the page is the verifier's own, already found. */}
      <Suspense
        fallback={
          <section aria-labelledby="markets" className="mt-8">
            <MarketsHeading trending={false} allMarkets={allMarkets} count={v.marketCount} />
            <ListSkeleton />
          </section>
        }
      >
        <Markets id={v.id} allMarkets={allMarkets} count={v.marketCount} />
      </Suspense>
    </main>
  );
}

function MarketsHeading({ trending, allMarkets, count }: { trending: boolean; allMarkets: string; count: number }) {
  return (
    <div className="mb-2 flex flex-wrap items-baseline justify-between gap-x-4">
      <SectionHeading as="h2" id="markets">
        {trending ? 'Trending markets' : 'Markets'}
      </SectionHeading>
      <Button asChild variant="quiet" className="font-serif text-sm">
        <Link href={allMarkets}>All its markets ({count.toLocaleString('en')}) →</Link>
      </Button>
    </div>
  );
}

/** Its trending markets, one per problem; when none trends, the busiest lately. */
async function Markets({ id, allMarkets, count }: { id: string; allMarkets: string; count: number }) {
  const filter = { status: 'open', verifier: id, grouped: true, summary: true, limit: MARKETS_SHOWN } as const;
  let top = await listMarkets({ ...filter, sort: 'trending' });
  const trending = top.items.length > 0;
  if (!trending) top = await listMarkets({ ...filter, sort: 'active' });
  const cards = new Map((await cardsFor(top.items)).map((c) => [c.focus, c]));
  return (
    <section aria-labelledby="markets" className="mt-8">
      <MarketsHeading trending={trending} allMarkets={allMarkets} count={count} />
      {top.items.length === 0 ? (
        <EmptyState>No open market uses it.</EmptyState>
      ) : (
        <ul className="grid gap-3 md:grid-cols-2">
          {top.items.map((m) => {
            const card = cards.get(m.id);
            return (
              card && (
                <li key={m.id} className="[&>article]:h-full">
                  <ProblemCard card={card} size="wide" />
                </li>
              )
            );
          })}
        </ul>
      )}
    </section>
  );
}

/** The fields a challenge or a submission gives the verifier: each one's label, name and what it takes. */
function FieldList({
  title,
  repository,
  upload = false,
  fields,
}: {
  title: string;
  repository: boolean;
  upload?: boolean;
  fields: Fields;
}) {
  const entries = Object.entries(fields);
  return (
    <div>
      <div className="text-muted">{title}</div>
      <ul className="mt-1 space-y-1">
        {repository && (
          <li className="flex flex-wrap justify-between gap-x-3">
            <span>Repository</span>
            <span className="text-right text-muted">a public GitHub repository at a commit</span>
          </li>
        )}
        {upload && <li className="text-muted">An uploaded proof file</li>}
        {entries.map(([name, field]) => (
          <li key={name} className="flex flex-wrap justify-between gap-x-3">
            <span>
              {field.label} <span className="font-mono text-xs text-muted">{name}</span>
              {field.optional && <span className="ml-1 text-xs text-muted">(optional)</span>}
            </span>
            <span className="text-right text-muted">{fieldKind(field)}</span>
            {field.description && <span className="w-full text-xs text-subtle">{field.description}</span>}
          </li>
        ))}
        {!repository && !upload && entries.length === 0 && <li className="text-muted">nothing</li>}
      </ul>
    </div>
  );
}
