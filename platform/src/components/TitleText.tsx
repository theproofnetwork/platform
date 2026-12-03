import katex from 'katex';
import { Fragment } from 'react';
import { titleParts } from '@/lib/title-math';

/** The same bounds as a description's formulas (`components/Markdown.tsx`): a title can't grow without end. */
const KATEX = { displayMode: false, throwOnError: true, trust: false, maxSize: 20, maxExpand: 500 } as const;

/**
 * A problem's title with its `$…$` maths drawn by KaTeX (#265), wherever a page shows a title. A title without maths
 * is just its text, as before; a formula KaTeX can't read is shown as written, dollars included, never as an error.
 * KaTeX runs with `trust: false`, as in descriptions, so a title can't link or style anything.
 */
export function TitleText({ title }: { title: string }) {
  const parts = titleParts(title);
  if (!parts.some((p) => 'tex' in p)) return <>{title}</>;
  return (
    <>
      {parts.map((p, i) => {
        if ('text' in p) return <Fragment key={i}>{p.text}</Fragment>;
        let html: string;
        try {
          html = katex.renderToString(p.tex, KATEX);
        } catch {
          return <Fragment key={i}>{'$' + p.tex + '$'}</Fragment>;
        }
        // KaTeX's own markup, from a formula it parsed with `trust: false`: no links, scripts or raw HTML get through.
        return <span key={i} className="title-math" dangerouslySetInnerHTML={{ __html: html }} />;
      })}
    </>
  );
}
