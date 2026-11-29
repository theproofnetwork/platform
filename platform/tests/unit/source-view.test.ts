/** #148: who sees a submission's files, how names and text are made safe to read, and "view full source". */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Statement } from '@/app/problems/[slug]/Statement';
import {
  canSeeSubmissionSource,
  challengeExplorerPath,
  explorerPath,
  problemSourcePath,
  submissionSourcePath,
  visiblePath,
  visibleText,
} from '@/lib/source-view';
import type { Statement as StatementJson } from '@/lib/statement';
import { readSources } from '@/verify-worker/sources';

describe('#148: a submission’s files', () => {
  it('I148: are everyone’s once it passed, before only its submitter’s and admins’', () => {
    const s = { status: 'queued', accountId: 'a' };
    expect(canSeeSubmissionSource(s, null)).toBe(false);
    expect(canSeeSubmissionSource(s, { accountId: 'b', admin: false })).toBe(false);
    expect(canSeeSubmissionSource(s, { accountId: 'a', admin: false })).toBe(true);
    expect(canSeeSubmissionSource(s, { accountId: 'b', admin: true })).toBe(true);
    expect(canSeeSubmissionSource({ ...s, status: 'passed' }, null)).toBe(true);
    expect(canSeeSubmissionSource({ ...s, status: 'rejected' }, null)).toBe(false);
  });
});

describe('#148: text from a repository', () => {
  it('I148: shows control and bidirectional characters in names as code points', () => {
    expect(visiblePath('a\nb‮c\u0000d')).toBe('a⟨U+000A⟩b⟨U+202E⟩c⟨U+0000⟩d');
    expect(visiblePath('ünï ✓/x.lean')).toBe('ünï ✓/x.lean');
  });

  it('I148: shows bidirectional controls in a file as code points, and keeps tabs and newlines', () => {
    expect(visibleText('a\tb\nif ⁦x⁩')).toBe('a\tb\nif ⟨U+2066⟩x⟨U+2069⟩');
  });

  it('I148: links a file by its path, each segment encoded', () => {
    expect(problemSourcePath({ number: 7 }, 'a b/<x>&y.lean')).toBe('/problems/7/source/a%20b/%3Cx%3E%26y.lean');
    expect(problemSourcePath({ number: 7 })).toBe('/problems/7/source');
    expect(problemSourcePath({ number: 7 }, 'A.lean', 'c1')).toBe('/problems/7/source/A.lean?challenge=c1');
    expect(submissionSourcePath('s', 'dir/x%.lean')).toBe('/submissions/s/source/dir/x%25.lean');
    const one = [{ challenge: { id: 'c1' } }];
    expect(challengeExplorerPath({ number: 7 }, one, 'c1', 'A.lean')).toBe('/problems/7/source/A.lean');
    expect(challengeExplorerPath({ number: 7 }, [...one, { challenge: { id: 'c2' } }], 'c2', 'A.lean')).toBe(
      '/problems/7/source/A.lean?challenge=c2',
    );
  });

  it('I148: takes a path from its segments as the route gives them, and refuses `..`, `.`, empty and odd ones', () => {
    expect(explorerPath(undefined)).toBe('');
    expect(explorerPath(['dir', 'a%20b.lean'])).toBe('dir/a b.lean');
    expect(explorerPath(['x%25.lean'])).toBe('x%.lean');
    for (const bad of [['..'], ['a', '..'], ['%2E%2E'], ['.'], [''], ['a%2Fb'], ['a%5Cb'], ['a%00'], ['%']])
      expect(explorerPath(bad), bad.join('/')).toBeNull();
  });
});

describe('#148: "view full source"', () => {
  const statement: StatementJson = {
    code: 'theorem x : True := trivial',
    startLine: 3,
    endLine: 3,
    truncated: false,
    found: true,
    module: 'Challenges',
    commit: 'a'.repeat(40),
    url: `https://github.com/o/r/blob/${'a'.repeat(40)}/Challenges.lean#L3-L3`,
    totalLines: 12,
    copiedAt: '2026-10-01T00:00:00.000Z',
    bundleSha256: 'b'.repeat(64),
    filePath: 'Challenges.lean',
  };
  const explorer = '/problems/7/source/Challenges.lean';

  it('I148: "qedmarket’s copy" opens the explorer at the theorem, "view full source" at the copy’s root; GitHub second', () => {
    const html = renderToStaticMarkup(createElement(Statement, { statement, explorer }));
    // The module's caption, shown when the theorem wasn't found, links the copy too.
    const whole = renderToStaticMarkup(
      createElement(Statement, { statement: { ...statement, found: false }, explorer }),
    );
    expect(whole).toContain(`href="${explorer}#L3">qedmarket’s copy of 1 Oct 2026</a>`);
    expect(html).toContain(
      // The whole repository, which its line count counts (#158); the theorem is "qedmarket’s copy".
      `<a class="text-ink hover:underline" href="${explorer.replace(/\/source\/[^?#]*/, '/source')}">→ view full source (12 lines)</a>`,
    );
    expect(html.indexOf('view full source')).toBeLessThan(html.indexOf('original source ↗'));
  });
});

describe('#148: the verification Worker reading a copy for the web Worker', () => {
  const store = { endpoint: 'https://acct.r2.example', bucket: 'b', accessKeyId: 'AK', secretAccessKey: 'SK' };
  const sha = 'd'.repeat(64);

  it('I148: asks the store for the range of snapshots/<sha256>.files.tar only', async () => {
    const asked: { url: string; range: string | null }[] = [];
    const send = (async (url: string, init?: RequestInit) => {
      asked.push({ url, range: new Headers(init?.headers).get('range') });
      return new Response(new Uint8Array([1, 2, 3]), { status: 206 });
    }) as unknown as typeof fetch;
    expect(await readSources(store, sha, 10, 13, send)).toEqual(new Uint8Array([1, 2, 3]));
    expect(new URL(asked[0].url).pathname).toBe(`/b/snapshots/${sha}.files.tar`);
    expect(asked[0].range).toBe('bytes=10-12');
  });

  it('I148: refuses what isn’t a hash, a backwards or too large range, and says null for a missing copy', async () => {
    const send = (async () => new Response(null, { status: 404 })) as unknown as typeof fetch;
    expect(await readSources(store, '../x', 0, 1, send)).toBeNull();
    expect(await readSources(store, sha, 5, 5, send)).toBeNull();
    expect(await readSources(store, sha, 0, 50_000_000, send)).toBeNull();
    expect(await readSources(store, sha, 0, 10, send)).toBeNull();
  });
});
