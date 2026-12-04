import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Statement } from '@/app/problems/[slug]/Statement';
import type { Statement as StatementJson } from '@/lib/statement';
import { takeSnapshot } from '@/server/snapshots/git';

/**
 * #385: "view full source (N lines)". What the number counts, on a repository with fixed files and checked against
 * git itself, and what the page says it counts.
 */

const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@t',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@t',
  GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
  GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
};
const git = (dir: string, ...args: string[]) =>
  execFileSync('git', ['-C', dir, ...args], { env })
    .toString()
    .trim();

let work: string;
beforeAll(() => {
  work = mkdtempSync(path.join(tmpdir(), 'pe-385-'));
});
afterAll(() => rmSync(work, { recursive: true, force: true }));

const THEOREM = 'theorem x : True := trivial\n\n-- end\n';
/** The files of the repository, and the lines each should count; the limit for a counted file is 100 bytes here. */
const FILES: Record<string, { content: string; lines: number }> = {
  'A.lean': { content: THEOREM, lines: 3 },
  // The same blob at a second path counts again, as `git grep` finds it twice.
  'dir/copy.lean': { content: THEOREM, lines: 3 },
  // The last line counts without a final newline (`wc -l` would say 0).
  README: { content: 'no final newline', lines: 1 },
  // A CRLF ending is one line break, as for a LF one.
  'crlf.txt': { content: 'a\r\nb\r\n', lines: 2 },
  empty: { content: '', lines: 0 },
  // A NUL in the first 8000 bytes makes it binary, as git tells.
  'binary.bin': { content: 'PNG\0\0\nmore\n', lines: 0 },
  // Over the limit of the test (the real one is 1 MiB): data, not source.
  'big.txt': { content: 'x\n'.repeat(60), lines: 0 },
};

describe('#385: what "view full source (N lines)" counts', () => {
  it('F-385-AC1: the text files of the commit, as `git grep -I -c ""` counts them, less the files over the size limit', async () => {
    const dir = path.join(work, 'repo');
    mkdirSync(dir, { recursive: true });
    git(dir, 'init', '-q', '-b', 'main');
    for (const [file, { content }] of Object.entries(FILES)) {
      mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      writeFileSync(path.join(dir, file), content);
    }
    git(dir, 'add', '-A');
    // A link and a submodule are no text files, and count nothing; made without a symlink, which Windows may refuse.
    const link = execFileSync('git', ['-C', dir, 'hash-object', '-w', '--stdin'], { env, input: 'README' })
      .toString()
      .trim();
    git(dir, 'update-index', '--add', '--cacheinfo', `120000,${link},link`);
    git(dir, 'update-index', '--add', '--cacheinfo', `160000,${'a'.repeat(40)},vendor/sub`);
    git(dir, 'commit', '-q', '-m', 'files');
    const commit = git(dir, 'rev-parse', 'HEAD');

    const taken = await takeSnapshot(
      { repoUrl: pathToFileURL(dir).href, commit },
      { allowLocal: true, limits: { maxCountedFileBytes: 100 } },
    );
    try {
      const expected = Object.values(FILES).reduce((sum, f) => sum + f.lines, 0);
      expect(expected).toBe(9);
      expect(taken.lineCount).toBe(expected);

      // git's own count of the same files: the text ones (-I), those not over the limit, regular files.
      const counted = Object.keys(FILES).filter((f) => f !== 'big.txt');
      const grep = git(dir, 'grep', '-I', '-c', '', commit, '--', ...counted);
      const byGit = grep.split('\n').reduce((sum, row) => sum + Number(row.slice(row.lastIndexOf(':') + 1)), 0);
      expect(byGit).toBe(expected);
      expect(taken.submodule).toBe('vendor/sub');
    } finally {
      await taken.cleanup();
    }
  });
});

describe('#385: what the page says it counts', () => {
  const statement: StatementJson = {
    code: 'theorem x : True := trivial',
    startLine: 3,
    endLine: 3,
    truncated: false,
    found: true,
    module: 'Challenges',
    commit: 'a'.repeat(40),
    url: `https://github.com/o/r/blob/${'a'.repeat(40)}/Challenges.lean#L3-L3`,
    totalLines: 184_539,
    copiedAt: '2026-10-01T00:00:00.000Z',
    bundleSha256: 'b'.repeat(64),
    filePath: 'Challenges.lean',
  };
  const link = (s: Partial<StatementJson>) =>
    renderToStaticMarkup(
      createElement(Statement, { statement: { ...statement, ...s }, explorer: '/problems/7/source/Challenges.lean' }),
    ).match(/→ view full source[^<]*/)![0];

  it('F-385-AC2: the repository’s lines say so, the module’s (an old challenge) do not', () => {
    expect(link({ linesOf: 'repository' })).toBe('→ view full source (185k lines in the repository)');
    expect(link({ linesOf: 'repository', totalLines: 1 })).toBe('→ view full source (1 line in the repository)');
    expect(link({ linesOf: 'module', totalLines: 40 })).toBe('→ view full source (40 lines)');
    expect(link({ totalLines: 40 })).toBe('→ view full source (40 lines)');
  });

  it('F-385-AC3: no count, no brackets', () => {
    expect(link({ linesOf: 'repository', totalLines: 0 })).toBe('→ view full source');
  });
});
