import Link from 'next/link';
import type { ReactNode } from 'react';
import { OriginalLink } from '@/components/OurCopy';
import { Fine, Panel, ScrollArea, Table, TableBody, Td, Th } from '@/components/ui';
import { day } from '@/lib/format';
import { asText, sizeLabel, sourceFileApiPath, visiblePath, visibleText, WHY_NOT_SHOWN } from '@/lib/source-view';
import { repoName } from '@/lib/submissions';
import type { ExplorerView } from '@/server/explorer';

/** At most this many lines of a file are shown; the rest is in its raw file. */
export const MAX_SHOWN_LINES = 20_000;

/** The original of a path on GitHub at the commit: a file's blob, a directory's tree. */
function githubUrl(locator: { repoUrl: string; commit: string }, path: string, dir: boolean): string | null {
  if (!/^https:\/\/github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(locator.repoUrl)) return null;
  const at = path
    .split('/')
    .filter(Boolean)
    .map((s) => encodeURIComponent(s))
    .join('/');
  return `${locator.repoUrl}/${dir ? 'tree' : 'blob'}/${locator.commit}${at ? `/${at}` : ''}`;
}

/**
 * The file explorer of the platform's saved copy of a repository (#148): a plain directory index, like a web
 * server's "Index of /". A breadcrumb of the path; for a directory, its entries with their sizes; for a file, its
 * text with line numbers (the theorem's lines marked) and a raw link. Everything in it is the repository's, so
 * untrusted: React escapes it, nothing is rendered as HTML or Markdown, and control characters in names and
 * bidirectional controls in files are shown as code points.
 */
export function FileExplorer({
  view,
  href,
  back,
}: {
  view: ExplorerView;
  /** The explorer's page for a path in the repository ('' for the root). */
  href: (path: string) => string;
  back: ReactNode;
}) {
  const { listing, node } = view;
  const { locator } = listing;
  const parts = node.path === '' ? [] : node.path.split('/');
  const root = locator ? `${repoName(locator.repoUrl)}@${locator.commit.slice(0, 7)}` : 'repository';
  const original = locator && githubUrl(locator, node.path, node.kind === 'dir');
  return (
    <main className="mx-auto max-w-[960px] font-sans text-sm">
      <div className="mt-1 font-mono text-[13px] text-muted">{back}</div>
      <h1 className="mt-2 font-mono text-[17px] font-normal break-all">
        Index of{' '}
        <Link href={href('')} className="hover:underline">
          {root}
        </Link>
        /
        {parts.map((p, i) => {
          const to = parts.slice(0, i + 1).join('/');
          const last = i === parts.length - 1;
          return (
            <span key={to}>
              {last ? (
                visiblePath(p)
              ) : (
                <Link href={href(to)} className="hover:underline">
                  {visiblePath(p)}
                </Link>
              )}
              {!last || node.kind === 'dir' ? '/' : ''}
            </span>
          );
        })}
      </h1>
      <p className="mt-1 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-[13px] text-muted">
        <span>
          qedmarket’s copy of <span className="font-mono">{root}</span>, {day(new Date(listing.takenAt).toISOString())}
        </span>
        {original && <OriginalLink href={original} />}
      </p>
      {listing.stored === 'module' && (
        <Fine>Only the module file is stored for this copy so far{listing.moduleCut ? ', cut at 512 KiB' : ''}.</Fine>
      )}

      <div className="mt-4">
        {listing.stored === 'none' ? (
          <Panel>Nothing of this repository is stored here yet.</Panel>
        ) : listing.stored === 'unreadable' ? (
          <Panel>The saved copy can’t be read right now. Try again in a minute.</Panel>
        ) : node.kind === 'dir' ? (
          <Directory node={node} href={href} unlisted={listing.unlisted} />
        ) : (
          <File view={view} node={node} />
        )}
      </div>

      {listing.archiveUrl && (
        <Fine className="mt-6">
          <a href={listing.archiveUrl} className="underline" download>
            download (.tar)
          </a>
        </Fine>
      )}
    </main>
  );
}

function Directory({
  node,
  href,
  unlisted,
}: {
  node: Extract<ExplorerView['node'], { kind: 'dir' }>;
  href: (path: string) => string;
  unlisted: number;
}) {
  const parent = node.path.includes('/') ? node.path.slice(0, node.path.lastIndexOf('/')) : '';
  return (
    <>
      <Table className="font-mono text-[13px]">
        <thead>
          <tr>
            <Th>Name</Th>
            <Th numeric>Size</Th>
          </tr>
        </thead>
        <TableBody>
          {node.path !== '' && (
            <tr>
              <Td>
                <Link href={href(parent)} className="hover:underline">
                  ../
                </Link>
              </Td>
              <Td numeric />
            </tr>
          )}
          {node.entries.map((e) => (
            <tr key={e.name}>
              <Td className="break-all">
                {e.dir ? (
                  <Link href={href(e.path)} className="hover:underline">
                    {visiblePath(e.name)}/
                  </Link>
                ) : e.why ? (
                  <span className="text-muted">
                    {visiblePath(e.name)} <span className="font-sans text-xs">({WHY_NOT_SHOWN[e.why]}, not kept)</span>
                  </span>
                ) : (
                  <Link href={href(e.path)} className="hover:underline">
                    {visiblePath(e.name)}
                  </Link>
                )}
              </Td>
              <Td numeric className="whitespace-nowrap text-muted">
                {e.bytes === null ? '-' : sizeLabel(e.bytes)}
              </Td>
            </tr>
          ))}
        </TableBody>
      </Table>
      {node.entries.length === 0 && <Fine>No files are stored.</Fine>}
      {unlisted > 0 && <Fine>{unlisted.toLocaleString('en')} more files aren’t listed: the list has a limit.</Fine>}
    </>
  );
}

function File({ view, node }: { view: ExplorerView; node: Extract<ExplorerView['node'], { kind: 'file' }> }) {
  const { listing } = view;
  if (!node.content) {
    return (
      <Panel>
        {node.why
          ? `This file isn’t kept in the saved copy: ${WHY_NOT_SHOWN[node.why]}.`
          : 'This file can’t be read right now.'}{' '}
        It is {sizeLabel(node.bytes)}.
      </Panel>
    );
  }
  const lines = visibleText(asText(node.content)).replace(/\r\n?/g, '\n').split('\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  const shown = lines.slice(0, MAX_SHOWN_LINES);
  const marked = (n: number) => node.marked !== null && n >= node.marked.start && n <= node.marked.end;
  return (
    <figure className="min-w-0">
      <figcaption className="mb-1.5 flex flex-wrap items-baseline gap-x-3 text-xs text-muted">
        <span>
          {lines.length.toLocaleString('en')} {lines.length === 1 ? 'line' : 'lines'} · {sizeLabel(node.bytes)}
        </span>
        <a href={sourceFileApiPath(listing.of, listing.id, node.path)} className="underline">
          raw
        </a>
      </figcaption>
      <div className="border border-frame bg-card">
        <ScrollArea>
          <pre className="py-3 font-mono text-[13px] leading-[1.6]">
            <code className="grid grid-cols-[auto_1fr]">
              {shown.map((line, i) => (
                <span key={i} className="contents" data-marked={marked(i + 1) ? '' : undefined}>
                  {/* The line's anchor is on its number, a grid cell with a box: a `contents` span has none to
                      scroll to. Kept clear of the top edge. */}
                  <a
                    id={`L${i + 1}`}
                    href={`#L${i + 1}`}
                    aria-hidden
                    tabIndex={-1}
                    className={`scroll-mt-24 pr-3 pl-3.5 text-right select-none ${marked(i + 1) ? 'bg-accent/10 text-subtle' : 'text-faint'}`}
                  >
                    {i + 1}
                  </a>
                  <span className={`pr-3.5 whitespace-pre ${marked(i + 1) ? 'bg-accent/10' : ''}`}>{line || ' '}</span>
                </span>
              ))}
            </code>
          </pre>
        </ScrollArea>
      </div>
      {lines.length > shown.length && (
        <Fine>The first {MAX_SHOWN_LINES.toLocaleString('en')} lines; the raw file has the rest.</Fine>
      )}
    </figure>
  );
}
