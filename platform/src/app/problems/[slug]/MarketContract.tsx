'use client';

import type { ReactNode } from 'react';
import type { MarketJson } from '@/components/market-types';
import { CopyNote, ORIGINAL_HINT, ORIGINAL_MEANS, OriginalLink } from '@/components/OurCopy';
import { Dialog, DialogContent, DialogTitle, DialogTrigger, Fine } from '@/components/ui';
import { money } from '@/lib/format';
import { sourcePagePath } from '@/lib/source-view';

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
        <p className="mb-4 text-muted">{market.question}</p>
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
  return (
    <div className="space-y-5">
      <Section title="Terms">
        <p className="mb-2 leading-relaxed">
          Resolves <b>YES</b> if a submission made by the due date passes the verifier below on the challenge below, and{' '}
          <b>NO</b> once none made by then can pass. Trading stops at the due date; the market stays closed until every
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
          <Row label="Collateral">{money(market.collateralMicro)}</Row>
          <Row label="Liquidity b">
            <Mono>{market.b}</Mono>
          </Row>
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
                <Ext href={git.repoUrl}>{git.repoUrl.replace(/^https:\/\//, '')}</Ext>{' '}
                <Original>original on GitHub</Original>
              </Row>
              <Row label="Commit">
                <Mono>{git.commit}</Mono>{' '}
                <OriginalLink href={`${git.repoUrl}/commit/${git.commit}`}>on GitHub</OriginalLink>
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
          {challenge.sources && (
            <Row label="Files">
              <a href={sourcePagePath('challenge', challenge.id)} className="underline">
                our copy
              </a>
            </Row>
          )}
          {challenge.sourceUrl && (
            <Row label="Source">
              <OriginalLink href={challenge.sourceUrl}>the module, original on GitHub</OriginalLink>
            </Row>
          )}
        </Rows>
        {git && (
          <CopyNote of="challenge" commit={git.commit} snapshot={challenge.snapshot} takenAt={challenge.createdAt} />
        )}
      </Section>

      <Section title="Verifier">
        <Rows>
          <Row label="Name">
            {verifier.name} <Mono className="text-muted">({verifier.slug})</Mono>
          </Row>
          <Row label="Repository">
            <Ext href={vgit.repoUrl}>{vgit.repoUrl.replace(/^https:\/\//, '')}</Ext>{' '}
            <Original>original on GitHub</Original>
          </Row>
          <Row label="Commit">
            <Mono>{vgit.commit}</Mono>{' '}
            <OriginalLink href={`${vgit.repoUrl}/commit/${vgit.commit}`}>on GitHub</OriginalLink>
          </Row>
          <Row label="Content sha256">
            <Mono>{vgit.sha256}</Mono>
          </Row>
          <Row label="Folder">
            <Mono>{verifier.locator.folder}</Mono>{' '}
            <OriginalLink href={`${vgit.repoUrl}/tree/${vgit.commit}/${verifier.locator.folder}`}>
              on GitHub
            </OriginalLink>
          </Row>
          <Row label="Image">
            <Mono>{verifier.locator.image}</Mono>
          </Row>
        </Rows>
        <Fine className="leading-relaxed">
          What runs is the image, pinned by its digest; the repository is its source. {ORIGINAL_MEANS}
        </Fine>
      </Section>

      <p className="text-xs text-faint">
        The title and description never decide anything; only what is pinned here does. As JSON:{' '}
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
  const subject = `Contract problem: ${market.question}`;
  const body = [
    'What is wrong with this contract?',
    '',
    '',
    '',
    '---',
    `Market: ${market.id}`,
    `Page: ${market.url}`,
    `Question: ${market.question}`,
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

/** What a link next to it opens. */
function Original({ children }: { children: ReactNode }) {
  return <span className="text-xs text-muted">({children})</span>;
}

function Mono({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <span className={`font-mono text-[12.5px] break-all ${className}`}>{children}</span>;
}

/** A link to the original on GitHub. Hrefs come from the server's own locators (https GitHub URLs), never free text. */
function Ext({ href, mono = false, children }: { href: string; mono?: boolean; children: ReactNode }) {
  const safe = /^https:\/\/[^\s<>]+$/.test(href);
  const body = mono ? <Mono>{children}</Mono> : <span className="break-all">{children}</span>;
  return safe ? (
    <a href={href} target="_blank" rel="noopener noreferrer" className="underline" title={ORIGINAL_HINT}>
      {body}
    </a>
  ) : (
    body
  );
}
