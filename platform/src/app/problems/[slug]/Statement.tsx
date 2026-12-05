import type { ChallengePresentationView } from '@/lib/contract';
import Link from 'next/link';
import { Fragment, type ReactNode } from 'react';
import { OriginalLink } from '@/components/OurCopy';
import { CodeBlock, ScrollArea } from '@/components/ui';
import { day } from '@/lib/format';
import {
  linesLabel,
  type MarketStatement,
  type Statement as StatementJson,
  type StatementToken,
} from '@/lib/statement';

/**
 * Highlighted by Shiki on the server (`server/highlight.ts`, issue #77); plain without it.
 *
 * The exact statement the market is checked against: the theorem's
 * declaration from the challenge's Lean module at its pinned commit, as
 * qedmarket's own copy has it (#148), cut to a few lines, with a link to the
 * original on GitHub, which may have changed or been deleted since. Display
 * only; the verifier checks the real file, from the same copy. `action` sits inside the frame, at its bottom right
 * (the problem page's "Submit a proof", issue #68).
 *
 * When the module imports files of the saved copy (its own definitions, #227), they are listed under the box and
 * linked, each to its file in the copy's explorer; the other imports (Mathlib, Lean) are listed as plain text beside
 * them. A module that imports nothing of the copy gets no such line: `import Mathlib` alone says nothing a reader
 * can follow.
 */
export function Statement({
  statement,
  explorer,
  fileHref,
  original,
  action,
}: {
  statement: MarketStatement;
  explorer?: string;
  fileHref?: (path: string) => string;
  original?: string | null;
  action?: ReactNode;
}) {
  if (!('kind' in statement)) {
    return (
      <LeanStatement
        statement={statement}
        explorer={explorer ?? fileHref?.(statement.filePath) ?? statement.url ?? ''}
        fileHref={fileHref}
        action={action}
      />
    );
  }
  const location = statement.location;
  const saved = location && fileHref?.(location.path);
  return (
    <figure className="mt-6 max-w-[760px] border border-frame bg-card">
      <figcaption className="px-3.5 py-2 font-sans text-sm text-muted">{statement.label}</figcaption>
      <CodeBlock className="border-y border-frame bg-card px-3.5 py-3 text-[13px] leading-[1.6]">
        <code>
          {statement.code.split('\n').map((line, i) => (
            <Fragment key={i}>
              {i > 0 && '\n'}
              {statement.tokens?.[i] ? <Tokens line={statement.tokens[i]} /> : line}
            </Fragment>
          ))}
          {statement.truncated && '\n…'}
        </code>
      </CodeBlock>
      {(saved || original || action) && (
        <div className="flex flex-wrap justify-end gap-3 px-3.5 py-2 font-sans text-xs text-muted">
          {saved && (
            <Link href={location.startLine ? `${saved}#L${location.startLine}` : saved} className="underline">
              View pinned source
            </Link>
          )}
          {original && <OriginalLink href={original} />}
          {action}
        </div>
      )}
    </figure>
  );
}

function Tokens({ line }: { line: StatementToken[] }) {
  return line.map((token, i) => (
    <span
      key={i}
      style={{
        color: token.color ?? undefined,
        fontStyle: token.italic ? 'italic' : undefined,
        fontWeight: token.bold ? 600 : undefined,
      }}
    >
      {token.text}
    </span>
  ));
}

function LeanStatement({
  statement,
  explorer,
  fileHref,
  action,
}: {
  statement: StatementJson;
  /** The module file in the saved copy's file explorer (`problemSourcePath`), without the line anchor. */
  explorer: string;
  /** Any other file of the saved copy in its explorer, for the imports; without it they are plain text. */
  fileHref?: (path: string) => string;
  action?: ReactNode;
}) {
  const lines = statement.code.split('\n');
  const at = `${explorer}#L${statement.startLine}`;
  const imports = statement.imports ?? [];
  const importsShown = !!fileHref && imports.some((i) => i.path !== null);
  return (
    <figure className="mt-6 max-w-[760px]">
      <div className="border border-frame bg-card">
        <ScrollArea>
          <pre className="py-3 font-mono text-[13px] leading-[1.6]">
            <code className="grid grid-cols-[auto_1fr]">
              {lines.map((line, i) => (
                <span key={i} className="contents">
                  <span aria-hidden className="pr-3 pl-3.5 text-right text-faint select-none">
                    {statement.startLine + i}
                  </span>
                  <span className="pr-3.5 whitespace-pre">
                    {statement.tokens?.[i] ? <Tokens line={statement.tokens[i]} /> : line || ' '}
                  </span>
                </span>
              ))}
            </code>
          </pre>
        </ScrollArea>
        {statement.truncated && !action && (
          <div className="border-t border-frame px-3.5 py-1.5 font-mono text-[13px] text-faint">…</div>
        )}
        {action && (
          <div className="flex items-center justify-between gap-3 px-3.5 pt-2 pb-3">
            <span className="font-mono text-[13px] text-faint">{statement.truncated && '…'}</span>
            {action}
          </div>
        )}
      </div>
      <figcaption className="mt-1.5 font-sans text-xs text-muted">
        {importsShown && (
          <p className="mb-1 leading-relaxed">
            Imports:{' '}
            {imports.map((imp, i) => (
              <Fragment key={imp.module}>
                {i > 0 && ', '}
                {imp.path ? (
                  <Link
                    href={fileHref(imp.path)}
                    className="font-mono break-all underline decoration-dotted underline-offset-2 hover:text-ink"
                  >
                    {imp.module}
                  </Link>
                ) : (
                  <span className="font-mono break-all">{imp.module}</span>
                )}
              </Fragment>
            ))}
          </p>
        )}
        <div className="flex flex-wrap items-baseline justify-end gap-x-4 gap-y-1">
          {/* Only when the theorem wasn't found and the box shows the whole module (#158); an extracted statement
              speaks for itself. */}
          {!statement.found && (
            <span className="mr-auto">
              The challenge’s module: <span className="font-mono">{statement.module}</span> at{' '}
              <span className="font-mono">{statement.commit.slice(0, 7)}</span>, from{' '}
              <Link href={at} className="underline decoration-dotted underline-offset-2 hover:text-ink">
                qedmarket’s copy of {day(statement.copiedAt)}
              </Link>
            </span>
          )}
          <span className="flex flex-wrap items-baseline gap-x-3">
            {/* The module file in the copy's file explorer, at the theorem (#158); the tree is one level up. The
                count is the repository's text files (#78), which the link's file is one of: said so (#385). */}
            <Link href={at} className="text-ink hover:underline max-sm:py-2">
              → view full source
              {statement.totalLines
                ? ` (${linesLabel(statement.totalLines)}${statement.linesOf === 'repository' ? ' in the repository' : ''})`
                : ''}
            </Link>
            {statement.url && <OriginalLink href={statement.url} className="max-sm:py-2" />}
          </span>
        </div>
      </figcaption>
    </figure>
  );
}

/**
 * In place of the statement when no file of the challenge was kept (#148): its names, and that its source isn't
 * stored here. Nothing is fetched from GitHub to fill the gap; the original is linked, said so.
 */
export function SourceNotStored({
  params,
  sourceUrl,
  generic = false,
  snapshotHref,
}: {
  /** The challenge's field values: the module and the theorem it names. */
  params: Record<string, unknown>;
  /** The module on GitHub at the commit, if there is one. */
  sourceUrl: string | null;
  generic?: boolean;
  snapshotHref?: string;
}) {
  const names = Object.entries(params);
  return (
    <div className="mt-6 max-w-[760px] border border-frame bg-card px-3.5 py-3 font-sans text-[13px]">
      {names.length > 0 && (
        <dl className="mb-2 grid grid-cols-[auto_1fr] gap-x-4 gap-y-0.5">
          {names.map(([k, v]) => (
            <div key={k} className="contents">
              <dt className="text-muted">{k}</dt>
              <dd className="min-w-0 font-mono break-all">{typeof v === 'string' ? v : JSON.stringify(v)}</dd>
            </div>
          ))}
        </dl>
      )}
      {generic ? (
        snapshotHref && (
          <Link href={snapshotHref} className="text-muted underline">
            View pinned source
          </Link>
        )
      ) : (
        <p className="text-muted">
          The source of this challenge isn’t stored on qedmarket, so it can’t be shown here.
          {sourceUrl && (
            <>
              {' '}
              The <OriginalLink href={sourceUrl} /> on GitHub may have changed or been deleted since.
            </>
          )}
        </p>
      )}
    </div>
  );
}

export function VerifierRules({ presentation }: { presentation?: ChallengePresentationView }) {
  if (!presentation?.rules) return null;
  return (
    <section aria-label="Verifier rules" className="mt-3 max-w-[760px] font-sans text-sm text-muted">
      <p>{presentation.rules.text}</p>
      {presentation.rulesUrl && (
        <a className="underline hover:text-ink" href={presentation.rulesUrl}>
          Verifier rules
        </a>
      )}
    </section>
  );
}
