import type { ReactNode } from 'react';
import { ScrollArea } from '@/components/ui';
import { linesLabel, type Statement as StatementJson } from '@/lib/statement';

/**
 * Highlighted by Shiki on the server (`server/highlight.ts`, issue #77); plain without it.
 *
 * The exact statement the market is checked against: the theorem's
 * declaration from the challenge's Lean module at its pinned commit, cut to a
 * few lines, with a link to the rest on GitHub. Display only; the verifier
 * checks the real file. `action` sits inside the frame, at its bottom right
 * (the problem page's "Submit a proof", issue #68).
 */
export function Statement({ statement, action }: { statement: StatementJson; action?: ReactNode }) {
  const lines = statement.code.split('\n');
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
                    {statement.tokens?.[i]
                      ? statement.tokens[i].map((t, k) => (
                          <span
                            key={k}
                            style={{
                              color: t.color ?? undefined,
                              fontStyle: t.italic ? 'italic' : undefined,
                              fontWeight: t.bold ? 600 : undefined,
                            }}
                          >
                            {t.text}
                          </span>
                        ))
                      : line || ' '}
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
      <figcaption className="mt-1.5 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 font-sans text-xs text-muted">
        <span>
          {statement.found ? 'The statement checked' : 'The challenge’s module'}:{' '}
          <span className="font-mono">{statement.module}</span> at{' '}
          <span className="font-mono">{statement.commit.slice(0, 7)}</span>
        </span>
        <a href={statement.url} target="_blank" rel="noopener noreferrer" className="text-ink hover:underline">
          → view full source{statement.totalLines ? ` (${linesLabel(statement.totalLines)})` : ''}
        </a>
      </figcaption>
    </figure>
  );
}
