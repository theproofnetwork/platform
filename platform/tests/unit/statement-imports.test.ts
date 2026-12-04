/**
 * #227: the statement box links the modules the challenge imports that its saved copy holds (`import A.B` is the
 * file `A/B.lean` of the copy, in the source viewer); Mathlib and Lean, which the copy doesn't, stay plain text.
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Statement } from '@/app/problems/[slug]/Statement';
import { challengeExplorerPath } from '@/lib/source-view';
import { leanImports, resolveImports, type Statement as StatementJson } from '@/lib/statement';

describe('F-227-AC3: the modules a Lean file imports', () => {
  it('F-227-AC3: lists them in order, each once, from the header only', () => {
    const source = `import Mathlib.Tactic
import Prove2Me.Definitions.Foo
import Mathlib.Tactic

namespace Challenge
theorem t : True := trivial
-- import Later.Comment
import Not.AnImport
`;
    expect(leanImports(source)).toEqual(['Mathlib.Tactic', 'Prove2Me.Definitions.Foo']);
  });

  it('F-227-AC3: skips comments, nested block comments, `prelude`, `module` and the import modifiers', () => {
    const source = `/-
Copyright. import Hidden.InComment
/- nested import Hidden.InNested -/
-/
module
-- import Hidden.OnALine
public import A.B
meta import C
import all D.E /- a trailing note -/
import runtime F
import G import H--no space
`;
    expect(leanImports(source)).toEqual(['A.B', 'C', 'D.E', 'F', 'G', 'H']);
    expect(leanImports('prelude\nimport Init.Core\r\nimport Lean\r\n')).toEqual(['Init.Core', 'Lean']);
  });

  it('F-227-AC3: leaves out a name that is not a plain dotted identifier, and finds none in a file without imports', () => {
    expect(leanImports('import «odd name»\nimport Fine\nimport ../escape\nimport A..B')).toEqual(['Fine']);
    expect(leanImports('namespace X\nend X')).toEqual([]);
    expect(leanImports('')).toEqual([]);
    expect(leanImports('/- never closed')).toEqual([]);
  });

  it('F-227-AC3: `Foo.Bar` is the file `Foo/Bar.lean`, and only a file the copy lists counts', () => {
    const source = 'import A.B\nimport Mathlib\nimport A.Missing\nimport Lean.Elab';
    expect(resolveImports(source, ['README.md', 'A/B.lean', 'A/B/C.lean', 'Mathlib.lean/x'])).toEqual([
      { module: 'A.B', path: 'A/B.lean' },
      { module: 'Mathlib', path: null },
      { module: 'A.Missing', path: null },
      { module: 'Lean.Elab', path: null },
    ]);
    // The case matters, as it does for Lean on a case-sensitive file system.
    expect(resolveImports('import a.b', ['A/B.lean'])).toEqual([{ module: 'a.b', path: null }]);
  });
});

const statement: StatementJson = {
  code: 'theorem t : True := trivial',
  startLine: 7,
  endLine: 7,
  truncated: false,
  found: true,
  url: null,
  module: 'Challenge',
  commit: 'a'.repeat(40),
  totalLines: 8,
  copiedAt: '2026-10-01T09:00:00.000Z',
  bundleSha256: 'b'.repeat(64),
  filePath: 'Challenge.lean',
};
const problem = { number: 100 };
const markets = [{ challenge: { id: 'c' } }];
const fileHref = (path: string) => challengeExplorerPath(problem, markets, 'c', path);
const render = (s: StatementJson, hrefs = true) =>
  renderToStaticMarkup(
    createElement(Statement, {
      statement: s,
      explorer: fileHref(s.filePath),
      ...(hrefs ? { fileHref } : {}),
    }),
  );

describe('F-227-AC3: the statement box', () => {
  it('F-227-AC3: `import A.B` links A/B.lean in the source viewer, and `import Mathlib` is plain text', () => {
    const html = render({
      ...statement,
      imports: resolveImports('import Mathlib\nimport A.B\n', ['Challenge.lean', 'A/B.lean']),
    });
    expect(html).toContain('Imports:');
    expect(html).toMatch(/<a [^>]*href="\/problems\/100\/source\/A\/B\.lean"[^>]*>A\.B<\/a>/);
    expect(html).toMatch(/<span class="font-mono break-all">Mathlib<\/span>/);
    // Nothing links Mathlib, and nothing but the file and the statement's own links are links.
    expect(html).not.toMatch(/<a [^>]*>Mathlib<\/a>/);
    expect(html).not.toContain('source/Mathlib');
  });

  it('F-227-AC3: without an import of the copy there is no line: `import Mathlib` alone says nothing to follow', () => {
    const only = { ...statement, imports: resolveImports('import Mathlib\nimport Lean', ['Challenge.lean']) };
    expect(render(only)).not.toContain('Imports:');
    expect(render(statement)).not.toContain('Imports:');
    expect(render({ ...statement, imports: [] })).not.toContain('Imports:');
  });

  it('F-227-AC3: the file is named in the explorer of the challenge, when the problem has several', () => {
    const both = (path: string) => challengeExplorerPath(problem, [...markets, { challenge: { id: 'd' } }], 'c', path);
    const html = renderToStaticMarkup(
      createElement(Statement, {
        statement: { ...statement, imports: [{ module: 'A.B', path: 'A/B.lean' }] },
        explorer: both('Challenge.lean'),
        fileHref: both,
      }),
    );
    expect(html).toContain('href="/problems/100/source/A/B.lean?challenge=c"');
  });

  it('F-227-AC3: without a way to link a file, the imports are not shown', () => {
    const html = render({ ...statement, imports: [{ module: 'A.B', path: 'A/B.lean' }] }, false);
    expect(html).not.toContain('Imports:');
    expect(html).not.toContain('A/B.lean');
  });
});
