import Link from 'next/link';
import { ORIGINAL_MEANS, OriginalLink } from '@/components/OurCopy';
import { Fine, Panel, ScrollArea } from '@/components/ui';
import { day } from '@/lib/format';
import { problemPath } from '@/lib/paths';
import { visibleText } from '@/lib/source-view';
import { repoName } from '@/lib/submissions';
import type { SavedChallengeSource } from '@/server/challenge-source';

/**
 * A challenge's saved source (#148): the module file the platform kept from its copy of the repository, with line
 * numbers and the theorem's declaration marked, under where and when the copy was taken; the original on GitHub
 * beside it, second. Everything in the file is the repository's, so untrusted: React escapes it, nothing is
 * rendered as HTML or Markdown, and bidirectional control characters are shown as their code points.
 */
export function SavedSource({ saved }: { saved: SavedChallengeSource }) {
  const { git, source, theoremLines } = saved;
  const lines = source === null ? [] : visibleText(source).replace(/\r\n?/g, '\n').split('\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  const marked = (n: number) => theoremLines !== null && n >= theoremLines.start && n <= theoremLines.end;
  return (
    <main className="mx-auto max-w-[960px]">
      <div className="mt-1 font-mono text-[13px] text-muted">
        {saved.problem ? (
          <Link href={problemPath(saved.problem)} className="hover:underline">
            ← {saved.problem.title}
          </Link>
        ) : (
          'A challenge'
        )}
      </div>
      <h1 className="mt-1 text-[28px] leading-tight font-normal max-sm:text-2xl">
        Source of {saved.title}
        {saved.path && <span className="ml-3 font-mono text-[15px] text-muted">{saved.path}</span>}
      </h1>
      <div className="mt-2 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 font-sans text-[13px]">
        <span>
          {source !== null && git ? (
            <>
              Saved copy, checked by the platform:{' '}
              <span className="font-mono">
                {repoName(git.repoUrl)}@{git.commit.slice(0, 7)}
              </span>
              , taken {day(saved.takenAt)}
            </>
          ) : (
            'The source of this challenge isn’t stored on qedmarket yet.'
          )}
        </span>
        {saved.originalUrl && <OriginalLink href={saved.originalUrl} />}
      </div>

      {source === null ? (
        <Panel className="mt-6">
          No saved copy of this challenge’s file is kept, so it can’t be shown here.
          {saved.originalUrl && <> The original source on GitHub may have changed or been deleted since.</>}
        </Panel>
      ) : (
        <figure className="mt-4">
          <div className="border border-frame bg-card">
            <ScrollArea>
              <pre className="py-3 font-mono text-[13px] leading-[1.6]">
                <code className="grid grid-cols-[auto_1fr]">
                  {lines.map((line, i) => (
                    <span key={i} id={`L${i + 1}`} className="contents" data-theorem={marked(i + 1) ? '' : undefined}>
                      <span
                        aria-hidden
                        className={`pr-3 pl-3.5 text-right select-none ${marked(i + 1) ? 'bg-accent/10 text-subtle' : 'text-faint'}`}
                      >
                        {i + 1}
                      </span>
                      <span className={`pr-3.5 whitespace-pre ${marked(i + 1) ? 'bg-accent/10' : ''}`}>
                        {line || ' '}
                      </span>
                    </span>
                  ))}
                </code>
              </pre>
            </ScrollArea>
          </div>
          <figcaption>
            <Fine>
              {theoremLines
                ? `Lines ${theoremLines.start}–${theoremLines.end}, marked, are the statement checked. `
                : ''}
              Shown as plain text from the platform’s copy; bidirectional control characters are shown as their code
              points.
              {saved.cut && ' The saved file is cut at 512 KiB; the rest isn’t kept.'} {ORIGINAL_MEANS}
            </Fine>
            {saved.bundleSha256 && (
              <Fine>
                The copy’s bundle sha256: <span className="font-mono break-all">{saved.bundleSha256}</span>
              </Fine>
            )}
          </figcaption>
        </figure>
      )}
    </main>
  );
}
