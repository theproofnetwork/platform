/**
 * The statement a market is checked against, as Lean source: the challenge's
 * module file at its pinned commit, cut down to the theorem's declaration.
 * Pure functions; `server/challenge-source.ts` reads the file the snapshot kept.
 *
 * The excerpt is for people to read. It never decides anything: the verifier
 * compares the real statement (F-004).
 */

/** At most this many lines of the declaration are shown. */
export const STATEMENT_MAX_LINES = 14;

/** `owner/repo` of a GitHub repository URL, or null for anything else. */
function githubRepo(repoUrl: string): string | null {
  const m = /^https:\/\/github\.com(?::443)?\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/*$/.exec(repoUrl);
  return m ? `${m[1]}/${m[2]}` : null;
}

/** The file of a Lean module in its package, e.g. `Challenges/Collatz.lean`. */
export function modulePath(module: string): string {
  return `${module.split('.').join('/')}.lean`;
}

/** The module's page on GitHub at the commit, optionally at a range of lines. */
export function blobUrl(
  git: { repoUrl: string; commit: string },
  module: string,
  lines?: { start: number; end: number },
): string | null {
  return blobFileUrl(git, modulePath(module), lines);
}

/** A file in a pinned repository, with an optional line range. */
export function blobFileUrl(
  git: { repoUrl: string; commit: string },
  path: string,
  lines?: { start: number; end?: number },
): string | null {
  const repo = githubRepo(git.repoUrl);
  if (!repo) return null;
  const anchor = lines ? `#L${lines.start}${lines.end === undefined ? '' : `-L${lines.end}`}` : '';
  return `https://github.com/${repo}/blob/${git.commit}/${path.split('/').map(encodeURIComponent).join('/')}${anchor}`;
}

/** A Lean module name as `import` takes it: ASCII identifiers joined by dots (as `LEAN_NAME` in `locators.ts`). */
const MODULE_NAME = /^[A-Za-z_][A-Za-z0-9_'!?]*(?:\.[A-Za-z_][A-Za-z0-9_'!?]*)*$/;

/**
 * The modules a Lean file imports, in order, each once (#227). Only the header counts: the scan stops at the first
 * thing that is not an import, so an `import` in a comment or further down is ignored. Understands line and nested
 * block comments, `prelude`, `module`, and the modifiers `public`, `meta`, `all` and `runtime`. A name that isn't a
 * plain dotted identifier (`«odd name»`) is left out rather than guessed at.
 */
export function leanImports(source: string): string[] {
  const text = source.replace(/\r\n?/g, '\n');
  // A word: up to a space, a line comment or a block comment; a name in «» may hold spaces.
  const word = /(?:«[^»\n]*»|(?!--|\/-)\S)+/y;
  const found: string[] = [];
  let expectName = false;
  let i = 0;
  while (i < text.length) {
    if (/\s/.test(text[i])) {
      i += 1;
    } else if (text.startsWith('--', i)) {
      const eol = text.indexOf('\n', i);
      i = eol === -1 ? text.length : eol;
    } else if (text.startsWith('/-', i)) {
      // Block comments nest in Lean.
      let depth = 0;
      do {
        if (text.startsWith('/-', i)) {
          depth += 1;
          i += 2;
        } else if (text.startsWith('-/', i)) {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      } while (depth > 0 && i < text.length);
    } else {
      word.lastIndex = i;
      const w = word.exec(text)?.[0];
      if (!w) break;
      i += w.length;
      if (expectName) {
        if (w === 'all' || w === 'runtime') continue;
        expectName = false;
        if (MODULE_NAME.test(w) && !found.includes(w)) found.push(w);
      } else if (w === 'import') {
        expectName = true;
      } else if (!['prelude', 'module', 'public', 'meta'].includes(w)) {
        break;
      }
    }
  }
  return found;
}

/** An import of the challenge's module: its name, and its file in the saved copy when the copy has one. */
export interface StatementImport {
  module: string;
  /** The module's file in the saved copy (`Foo.Bar` is `Foo/Bar.lean`); null for Mathlib, Lean and what isn't there. */
  path: string | null;
}

/**
 * Each import of `source` with its file in the saved copy, if it has one. `paths` is the copy's file tree
 * (`Saved.files`): a module is "in" the copy only when its file is listed there exactly, so `Mathlib` or `Lean`,
 * which the copy doesn't hold, stay plain (#227).
 */
export function resolveImports(source: string, paths: Iterable<string>): StatementImport[] {
  const tree = new Set(paths);
  return leanImports(source).map((module) => {
    const path = modulePath(module);
    return { module, path: tree.has(path) ? path : null };
  });
}

export interface Excerpt {
  code: string;
  /** 1-based line numbers in the file, inclusive. */
  startLine: number;
  endLine: number;
  /** Whether the declaration (or, when it wasn't found, the file) goes on past the excerpt. */
  truncated: boolean;
  /** Whether the theorem's declaration was found; otherwise the excerpt is the file's start. */
  found: boolean;
}

/** What the market page shows: the excerpt and where it comes from. */
export interface Statement extends Excerpt {
  /** The excerpt's lines in the original on GitHub at the pinned commit, which may have changed or been deleted since. */
  url: string | null;
  module: string;
  commit: string;
  /** How many lines the repository has at the commit, or, from an old fetch node, the module file (#77, #78). */
  totalLines: number;
  /**
   * What `totalLines` counts (#385): `repository`, every text file at the commit, or `module`, the one file, from a
   * challenge whose snapshot gave no count. The page says which; absent is `module`.
   */
  linesOf?: 'repository' | 'module';
  /** When qedmarket's copy the file comes from was taken (ISO; the challenge's creation, #148). */
  copiedAt: string;
  /** The copy's bundle sha256; null for a challenge from before snapshots. */
  bundleSha256: string | null;
  /** The module's path in the repository, where the file explorer of the saved copy opens it (#148). */
  filePath: string;
  /** The excerpt's lines as coloured tokens (`server/highlight.ts`); absent: shown plain. */
  tokens?: StatementToken[][] | null;
  /** What the module imports, each with its file in the saved copy if it has one (#227); absent: none shown. */
  imports?: StatementImport[];
}

export interface VerifierStatement {
  kind: 'verifier';
  label: string;
  code: string;
  truncated: boolean;
  location: import('./contract').StatementLocation | null;
  tokens: StatementToken[][] | null;
}

export type MarketStatement = Statement | VerifierStatement;

/** A piece of a highlighted line: its text and how it is shown. */
export interface StatementToken {
  text: string;
  /** A hex colour from the theme; null: the text's own. */
  color: string | null;
  italic: boolean;
  bold: boolean;
}

/** How many lines a file has; a final newline ends the last line, it doesn't start another. */
export function lineCount(source: string): number {
  const text = source.replace(/\r\n?/g, '\n').replace(/\n$/, '');
  return text === '' ? 0 : text.split('\n').length;
}

/** "843 lines", "5.2k lines", "1 line". */
export function linesLabel(n: number): string {
  const count = n < 1000 ? String(n) : `${(n / 1000).toFixed(n < 10_000 ? 1 : 0).replace(/\.0$/, '')}k`;
  return `${count} ${n === 1 ? 'line' : 'lines'}`;
}

/** The longest statement kept for search and the API; a longer declaration is cut. */
export const STATEMENT_MAX_CHARS = 10_000;

/**
 * The theorem's whole declaration with its doc comment and attributes, for
 * search and the API (`challenges.statement`, issue #18). Null when the file
 * doesn't declare it: the start of the file is no statement.
 */
export function fullStatement(source: string, theorem: string): string | null {
  const excerpt = excerptDeclaration(source, theorem, Number.POSITIVE_INFINITY);
  if (!excerpt.found) return null;
  const { code } = excerpt;
  if (code.length <= STATEMENT_MAX_CHARS) return code;
  // Never between the two halves of a character outside the BMP (Mathlib's 𝕜, 𝔽).
  const high = code.charCodeAt(STATEMENT_MAX_CHARS - 1);
  return code.slice(0, high >= 0xd800 && high <= 0xdbff ? STATEMENT_MAX_CHARS - 1 : STATEMENT_MAX_CHARS);
}

const MODIFIERS = String.raw`(?:(?:private|protected|noncomputable|nonrec|unsafe|partial)\s+)*`;
const KEYWORD = String.raw`(?:theorem|lemma|def|abbrev|axiom|opaque|instance)`;

function escape(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * The theorem's declaration in `source`, with the doc comment and attributes
 * just above it, up to `maxLines` lines. The declaration ends at the first
 * blank line. A name is matched by any of its dotted suffixes, since a
 * namespace may supply the rest (`Challenges.Collatz.collatz` is declared as
 * `theorem collatz` inside `namespace Challenges.Collatz`).
 *
 * When no declaration is found, the start of the file.
 */
export function excerptDeclaration(source: string, theorem: string, maxLines = STATEMENT_MAX_LINES): Excerpt {
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const parts = theorem.split('.');
  const names = parts.map((_, i) => parts.slice(i).join('.')).map(escape);
  const decl = new RegExp(
    String.raw`^\s*(?:@\[[^\]]*\]\s*)*${MODIFIERS}${KEYWORD}\s+(?:${names.join('|')})(?=[\s:({\[]|$)`,
  );

  const at = lines.findIndex((line) => decl.test(line));
  if (at === -1) {
    const end = Math.min(lines.length, maxLines);
    return {
      code: lines.slice(0, end).join('\n'),
      startLine: 1,
      endLine: end,
      truncated: lines.length > end,
      found: false,
    };
  }

  // Walk back over the doc comment and attribute lines directly above.
  let start = at;
  for (let i = at - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (line === '') break;
    start = i;
    if (line.startsWith('/--')) break;
  }
  if (start < at && !lines[start].trim().startsWith('/--') && !lines[start].trim().startsWith('@[')) {
    // Lines above that aren't a doc comment or attributes belong to something else.
    start = at;
  }

  let declEnd = at;
  while (declEnd + 1 < lines.length && lines[declEnd + 1].trim() !== '') declEnd++;
  const end = Math.min(declEnd, start + maxLines - 1);
  return {
    code: lines.slice(start, end + 1).join('\n'),
    startLine: start + 1,
    endLine: end + 1,
    truncated: end < declEnd,
    found: true,
  };
}
