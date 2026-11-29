import Link from 'next/link';
import type { ReactNode } from 'react';
import { CopyNote, ORIGINAL_MEANS, OriginalLink } from '@/components/OurCopy';
import { EmptyState, Fine, Panel, ScrollArea, SectionHeading, Table, TableBody, Td, Th } from '@/components/ui';
import {
  asText,
  sizeLabel,
  sourceApiPath,
  sourceFileApiPath,
  sourcePagePath,
  visiblePath,
  visibleText,
  WHY_NOT_SHOWN,
} from '@/lib/source-view';
import type { SourceListing } from '@/server/sources';

/** At most this many lines of a file are shown; the rest is in its download. */
export const MAX_SHOWN_LINES = 20_000;

/** The original of a file on GitHub at the commit, or null when the repository isn't on GitHub. */
function githubBlob(locator: { repoUrl: string; commit: string }, path: string): string | null {
  if (!/^https:\/\/github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(locator.repoUrl)) return null;
  return `${locator.repoUrl}/blob/${locator.commit}/${path.split('/').map(encodeURIComponent).join('/')}`;
}

/**
 * The source page of a challenge or a submission (#148): qedmarket's own copy of its repository at the pinned
 * commit, taken with the snapshot every run uses. The file list, and the picked file as plain text with line
 * numbers. Everything in it is the repository's, so untrusted: React escapes it, nothing is rendered as HTML or
 * Markdown, and characters that would change how it reads (bidirectional controls) are shown as code points.
 */
export function SourceBrowser({
  listing,
  picked,
  title,
  back,
}: {
  listing: SourceListing;
  /** The file asked for and its bytes, or `missing` when it isn't one the copy shows. */
  picked: { path: string; bytes: Uint8Array } | { path: string; missing: true } | null;
  title: ReactNode;
  back: ReactNode;
}) {
  const { of, id, locator, files } = listing;
  return (
    <main className="mx-auto max-w-[1000px]">
      <div className="mt-1 font-mono text-[13px] text-muted">{back}</div>
      <h1 className="mt-1 text-[28px] leading-tight font-normal max-sm:text-2xl">{title}</h1>
      {locator && (
        <CopyNote
          of={of}
          commit={locator.commit}
          snapshot={listing.snapshot}
          takenAt={new Date(listing.takenAt).toISOString()}
          className="max-w-[75ch] text-[13px]"
        />
      )}
      {locator && (
        <p className="mt-1 font-sans text-[13px]">
          <OriginalLink href={`${locator.repoUrl}/tree/${locator.commit}`}>original on GitHub</OriginalLink>
        </p>
      )}

      {!listing.sourcesSha256 ? (
        <Panel className="mt-6">
          This {of === 'challenge' ? 'challenge' : 'submission'}’s repository was copied before qedmarket kept a
          browsable copy of its files, so they can’t be shown here. The original on GitHub may have changed or been
          deleted since.
        </Panel>
      ) : !files ? (
        <Panel className="mt-6">The copy of these files can’t be read right now. Try again in a minute.</Panel>
      ) : (
        <div className="mt-6 grid gap-6 lg:grid-cols-[minmax(0,300px)_minmax(0,1fr)]">
          <FileList listing={listing} picked={picked?.path ?? null} />
          <div className="min-w-0">
            {picked ? (
              <FileView of={of} id={id} locator={locator} picked={picked} />
            ) : (
              <EmptyState>Pick a file to read it.</EmptyState>
            )}
          </div>
        </div>
      )}

      <Fine className="mt-6">
        As JSON:{' '}
        <a href={sourceApiPath(of, id)} className="underline">
          GET /api/v1/{of === 'challenge' ? 'challenges' : 'submissions'}/{id.slice(0, 8)}…/source
        </a>
        {listing.archiveUrl && (
          <>
            {' · '}
            <a href={listing.archiveUrl} className="underline" download>
              download every text file (.tar)
            </a>
          </>
        )}
      </Fine>
    </main>
  );
}

function FileList({ listing, picked }: { listing: SourceListing; picked: string | null }) {
  const files = listing.files ?? [];
  return (
    <section aria-labelledby="files" className="min-w-0 font-sans text-[13px]">
      <SectionHeading as="h2" id="files" className="mb-1">
        Files ({files.length.toLocaleString('en')})
      </SectionHeading>
      <ScrollArea axis="y" scrollClassName="max-h-[70vh]">
        <Table>
          <thead>
            <tr>
              <Th>File</Th>
              <Th className="text-right">Size</Th>
            </tr>
          </thead>
          <TableBody>
            {files.map((f, i) => (
              <tr key={i} aria-current={f.path === picked ? 'true' : undefined}>
                <Td className="font-mono text-[12.5px] break-all">
                  {f.shown ? (
                    <Link
                      href={sourcePagePath(listing.of, listing.id, f.path)}
                      className={f.path === picked ? 'font-semibold text-ink' : 'hover:underline'}
                    >
                      {visiblePath(f.path)}
                    </Link>
                  ) : (
                    <span className="text-muted">
                      {visiblePath(f.path)}{' '}
                      <span className="font-sans text-xs text-faint">
                        ({f.why ? WHY_NOT_SHOWN[f.why] : 'not shown'})
                      </span>
                    </span>
                  )}
                </Td>
                <Td className="text-right whitespace-nowrap text-muted">{sizeLabel(f.bytes)}</Td>
              </tr>
            ))}
          </TableBody>
        </Table>
      </ScrollArea>
      {listing.unlisted > 0 && (
        <Fine>{listing.unlisted.toLocaleString('en')} more files aren’t listed: the list has a limit.</Fine>
      )}
      <Fine>Binary files, links and files over 1 MiB are listed but not kept.</Fine>
    </section>
  );
}

function FileView({
  of,
  id,
  locator,
  picked,
}: {
  of: SourceListing['of'];
  id: string;
  locator: SourceListing['locator'];
  picked: { path: string; bytes: Uint8Array } | { path: string; missing: true };
}) {
  const original = locator && githubBlob(locator, picked.path);
  if ('missing' in picked) {
    return (
      <Panel>
        <span className="font-mono break-all">{visiblePath(picked.path)}</span> isn’t one of the files this copy shows.
      </Panel>
    );
  }
  const lines = visibleText(asText(picked.bytes)).replace(/\r\n?/g, '\n').split('\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  const shown = lines.slice(0, MAX_SHOWN_LINES);
  return (
    <figure className="min-w-0">
      <figcaption className="mb-1.5 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 font-sans text-xs text-muted">
        <span className="font-mono text-[13px] break-all text-ink">{visiblePath(picked.path)}</span>
        <span className="flex gap-3">
          <span>{sizeLabel(picked.bytes.length)}</span>
          <a href={sourceFileApiPath(of, id, picked.path)} className="underline" download>
            download
          </a>
          {original && <OriginalLink href={original}>original on GitHub</OriginalLink>}
        </span>
      </figcaption>
      <div className="border border-frame bg-card">
        <ScrollArea>
          <pre className="py-3 font-mono text-[13px] leading-[1.6]">
            <code className="grid grid-cols-[auto_1fr]">
              {shown.map((line, i) => (
                <span key={i} id={`L${i + 1}`} className="contents">
                  <span aria-hidden className="pr-3 pl-3.5 text-right text-faint select-none">
                    {i + 1}
                  </span>
                  <span className="pr-3.5 whitespace-pre">{line || ' '}</span>
                </span>
              ))}
            </code>
          </pre>
        </ScrollArea>
      </div>
      {lines.length > shown.length && (
        <Fine>
          The first {MAX_SHOWN_LINES.toLocaleString('en')} of {lines.length.toLocaleString('en')} lines; download the
          file for the rest.
        </Fine>
      )}
      <Fine>
        Shown as plain text from qedmarket’s copy. Bidirectional control characters are shown as their code points.{' '}
        {original && ORIGINAL_MEANS}
      </Fine>
    </figure>
  );
}
