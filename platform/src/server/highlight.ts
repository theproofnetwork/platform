import { createHighlighterCore, type HighlighterCore } from 'shiki/core';
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript';
import type { StatementToken } from '@/lib/statement';

/**
 * Lean syntax highlighting for the statement on a problem's page (issue #77),
 * with Shiki and the official Lean 4 grammar (the VS Code extension's), done
 * on the server: the browser gets coloured tokens, no highlighter. Shiki's
 * JavaScript regex engine, not the WebAssembly one, so it runs on Workers too.
 * Fine-grained imports keep the other languages and themes out of the bundle.
 */
let highlighter: Promise<HighlighterCore> | null = null;

function load(): Promise<HighlighterCore> {
  highlighter ??= createHighlighterCore({
    themes: [import('@shikijs/themes/github-light')],
    langs: [import('@shikijs/langs/lean4'), import('@shikijs/langs/python'), import('@shikijs/langs/javascript')],
    engine: createJavaScriptRegexEngine({ forgiving: true }),
  });
  return highlighter;
}

/** Each line's tokens with their colour; `null` if highlighting fails (the page shows plain text). */
/** Lines longer than this are shown plain: each token costs markup, and a huge line would multiply the page. */
export const MAX_HIGHLIGHT_LINE = 2000;
/** And a statement longer than this in all is shown plain too (#78's review): tokens cost several times the text. */
export const MAX_HIGHLIGHT_TOTAL = 20_000;

export async function highlightStatement(code: string, language = 'lean4'): Promise<StatementToken[][] | null> {
  if (!['lean4', 'python', 'javascript'].includes(language)) return null;
  if (code.length > MAX_HIGHLIGHT_TOTAL || code.split('\n').some((line) => line.length > MAX_HIGHLIGHT_LINE))
    return null;
  try {
    const h = await load();
    const { tokens } = h.codeToTokens(code, { lang: language, theme: 'github-light' });
    return tokens.map((line) =>
      line.map((t) => ({
        text: t.content,
        color: t.color ?? null,
        // Shiki's FontStyle: 1 italic, 2 bold.
        italic: ((t.fontStyle ?? 0) & 1) === 1,
        bold: ((t.fontStyle ?? 0) & 2) === 2,
      })),
    );
  } catch {
    return null;
  }
}

export const highlightLean = highlightStatement;
