'use client';

import type { ReactNode } from 'react';
import type { MarketJson } from '@/components/market-types';
import { CopyNote, OriginalLink } from '@/components/OurCopy';
import { Dialog, DialogContent, DialogTitle, DialogTrigger, Fine } from '@/components/ui';
import { money } from '@/lib/format';
import { imagePackageUrl } from '@/lib/image-link';
import { makerUi } from '@/lib/maker-ui';
import { problemSourcePath } from '@/lib/source-view';
import { TitleText } from '@/components/TitleText';
import { plainTitle } from '@/lib/title-math';

/**
 * A market's contract (issue #62): its terms and everything it is pinned to,
 * behind a small link under the trade box (after acceptodds). All of it is on
 * the market's wire form already (`GET /markets/{id}`); nothing is fetched.
 */
export function MarketContract({ market }: { market: MarketJson }) {
  return (
    <Dialog>
      <DialogTrigger className="cursor-pointer underline decoration-dotted underline-offset-2 hover:text-ink">
        Contract
      </DialogTrigger>
      <DialogContent className="w-[min(640px,calc(100vw-32px))]">
        <DialogTitle className="mb-1 pr-8 text-base font-semibold">Contract</DialogTitle>
        <p className="mb-4 text-muted">
          <TitleText title={market.question} />
        </p>
        <ContractBody market={market} />
      </DialogContent>
    </Dialog>
  );
}

/** The contract's sections; exported for tests. */
export function ContractBody({ market }: { market: MarketJson }) {
  const { challenge, verifier } = market;
  const git = challenge.locator.git;
  const vgit = verifier.locator.git;
  // The challenge repository's rows link our saved copy first and GitHub's original second (#227): the original
  // can be changed or deleted by its owner (#148), the copy can't.
  const copy = problemSourcePath(market.problem, '', challenge.id);
  const imagePage = imagePackageUrl(verifier.locator.image);
  // The size parameter is the market maker's (issue #408): a type with none has no such row.
  const { sizeLabel } = makerUi(market.maker);
  return (
    <div className="space-y-5">
      <Section title="Terms">
        <p className="mb-2 leading-relaxed">
          Resolves <b>YES</b> if a submission made by the due date passes the verifier below on the challenge below, and{' '}
          <b>NO</b> once none made by then can pass. Trading stops at the due date. The market stays closed until every
          submission made in time has a verdict.
        </p>
        <Rows>
          <Row label="Market">
            <Mono>{market.id}</Mono>
          </Row>
          <Row label="Kind">
            <Mono>{market.kind}</Mono>
          </Row>
          <Row label="Due">
            <Mono>{utc(market.dueAt)}</Mono>
          </Row>
          <Row label="Created">
            <Mono>{utc(market.createdAt)}</Mono>
          </Row>
          <Row label="Collateral">
            {money(market.collateralMicro)}
            {market.gifted && ` (${money(market.sponsoredCollateralMicro)} from the platform)`}
          </Row>
          {sizeLabel && (
            <Row label={`${sizeLabel[0].toUpperCase()}${sizeLabel.slice(1)}`}>
              <Mono>{market.b}</Mono>
            </Row>
          )}
        </Rows>
      </Section>

      <Section title="Challenge">
        <Rows>
          <Row label="Slug">
            <Mono>{challenge.slug}</Mono>
          </Row>
          {Object.entries(challenge.locator.params).map(([k, v]) => (
            <Row key={k} label={k}>
              <Mono>{typeof v === 'string' ? v : JSON.stringify(v)}</Mono>
            </Row>
          ))}
          {git && (
            <>
              <Row label="Repository">
                <Mono>{git.repoUrl.replace(/^https:\/\//, '')}</Mono>{' '}
                <CopyAndOriginal copy={copy} original={git.repoUrl} />
              </Row>
              <Row label="Commit">
                <Mono>{git.commit}</Mono>{' '}
                <CopyAndOriginal copy={copy} original={`${git.repoUrl}/commit/${git.commit}`} />
              </Row>
            </>
          )}
          {challenge.snapshot && (
            <>
              <Row label="Our copy">taken {utc(challenge.createdAt)}</Row>
              <Row label="Tree sha256">
                <Mono>{challenge.snapshot.sha256}</Mono>
              </Row>
              <Row label="Bundle sha256">
                <Mono>{challenge.snapshot.bundleSha256}</Mono>
              </Row>
            </>
          )}
          {git && (
            <Row label="Source">
              <a href={problemSourcePath(market.problem, '', challenge.id)} className="underline">
                saved copy
              </a>
              {challenge.sourceUrl && (
                <>
                  {' · '}
                  <OriginalLink href={challenge.sourceUrl} />
                </>
              )}
            </Row>
          )}
        </Rows>
        {git && (
          <CopyNote
            of="challenge"
            commit={git.commit}
            snapshot={challenge.snapshot}
            takenAt={challenge.createdAt}
            href={problemSourcePath(market.problem, '', challenge.id)}
          />
        )}
      </Section>

      <Section title="Verifier">
        <Rows>
          <Row label="Name">
            {verifier.name} <Mono className="text-muted">({verifier.slug})</Mono>
          </Row>
          <Row label="Repository">
            <Mono>{vgit.repoUrl.replace(/^https:\/\//, '')}</Mono> <OriginalLink href={vgit.repoUrl} />
          </Row>
          <Row label="Commit">
            <Mono>{vgit.commit}</Mono> <OriginalLink href={`${vgit.repoUrl}/commit/${vgit.commit}`} />
          </Row>
          <Row label="Content sha256">
            <Mono>{vgit.sha256}</Mono>
          </Row>
          <Row label="Folder">
            <Mono>{verifier.locator.folder}</Mono>{' '}
            <OriginalLink href={`${vgit.repoUrl}/tree/${vgit.commit}/${verifier.locator.folder}`} />
          </Row>
          <Row label="Image">
            <Mono>{verifier.locator.image}</Mono>
            {/* The package page, for an image on ghcr.io; other registries have none we know (#227). */}
            {imagePage && (
              <>
                {' '}
                <OriginalLink href={imagePage}>package page</OriginalLink>
              </>
            )}
          </Row>
        </Rows>
        <Fine className="leading-relaxed">
          What runs is the image, pinned by its digest. The repository is its source.
        </Fine>
      </Section>

      <p className="text-xs text-faint">
        The title and description never decide anything. Only what is pinned here does. As JSON:{' '}
        <a href={`/api/v1/markets/${market.id}`} className="underline">
          GET /api/v1/markets/{market.id.slice(0, 8)}…
        </a>
      </p>
      <p className="text-right text-xs text-faint">
        <a href={reportHref(market)} className="underline hover:text-ink">
          report a problem
        </a>
      </p>
    </div>
  );
}

export const CONTRACTS_EMAIL = 'contracts@qedmarket.com';

/**
 * A mail to us about this market's contract, prefilled with what identifies
 * it, so a report names the exact terms it is about.
 */
export function reportHref(market: MarketJson): string {
  const { challenge, verifier } = market;
  const subject = `Contract problem: ${plainTitle(market.question)}`;
  const body = [
    'What is wrong with this contract?',
    '',
    '',
    '',
    '---',
    `Market: ${market.id}`,
    `Page: ${market.url}`,
    `Question: ${plainTitle(market.question)}`,
    `Due: ${utc(market.dueAt)}`,
    `Challenge: ${challenge.slug}${challenge.locator.git ? ` @ ${challenge.locator.git.commit}` : ''}`,
    `Verifier: ${verifier.slug} @ ${verifier.locator.git.commit}`,
  ].join('\n');
  return `mailto:${CONTRACTS_EMAIL}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
}

/** An instant as UTC, to the second: "2027-01-31 23:59:59 UTC". */
function utc(iso: string): string {
  return `${new Date(iso).toISOString().slice(0, 19).replace('T', ' ')} UTC`;
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h3 className="mb-1.5 text-xs font-semibold tracking-wide text-muted uppercase">{title}</h3>
      {children}
    </section>
  );
}

/** Label and value side by side; stacked on a phone, where hashes need the whole width. */
function Rows({ children }: { children: ReactNode }) {
  return <dl className="grid grid-cols-[8.5rem_1fr] gap-x-4 gap-y-1 narrow:grid-cols-1">{children}</dl>;
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-muted narrow:mt-1.5">{label}</dt>
      <dd className="min-w-0">{children}</dd>
    </>
  );
}

/** "saved copy · original source ↗": our copy first, GitHub's original second, as the Source row has them (#227). */
function CopyAndOriginal({ copy, original }: { copy: string; original: string }) {
  return (
    <>
      <a href={copy} className="underline">
        saved copy
      </a>
      {' · '}
      <OriginalLink href={original} />
    </>
  );
}

function Mono({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <span className={`font-mono text-[12.5px] break-all ${className}`}>{children}</span>;
}
