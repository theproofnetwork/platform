/**
 * #148 review of #158: reading the browsable copy as production does (through the verification Worker, or S3), the
 * downloads' file names, a copy that can't be stored, and the seed's line count.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { disposition } from '@/server/api/source-handlers';
import { countedLines, fakeReadme, gitSnapshotter } from '@/server/snapshots';
import { buildArchive } from '@/server/snapshots/source-archive';
import { dirStore, type SnapshotStore } from '@/server/snapshots/store';
import { openArchive, readArchived, setSourcesReader } from '@/server/sources';

const SHA = 'a'.repeat(64);
const archive = buildArchive([
  { mode: '100644', path: Buffer.from('empty'), size: 0, content: Buffer.alloc(0) },
  { mode: '100644', path: Buffer.from('A.lean'), size: 2, content: Buffer.from('a\n') },
]);

afterEach(() => setSourcesReader(null));

describe('#148: an empty file of the copy', () => {
  // As `verify-worker/sources.ts` answers: no range of no bytes.
  const worker = async (_: string, start: number, end: number) =>
    end <= start ? null : new Uint8Array(archive.subarray(start, end));
  // As S3 answers `bytes=N-(N-1)`: it ignores the range and sends everything.
  const s3 = async (_: string, start: number, end: number) =>
    end - 1 < start ? new Uint8Array(archive) : new Uint8Array(archive.subarray(start, end));

  for (const [name, reader] of [
    ['through the Worker', worker],
    ['from S3', s3],
  ] as const) {
    it(`I148: is read as empty ${name}, and a file with bytes as itself`, async () => {
      setSourcesReader(reader);
      const opened = (await openArchive(SHA))!;
      expect((await readArchived(opened, 'empty'))?.bytes).toEqual(new Uint8Array(0));
      expect(Buffer.from((await readArchived(opened, 'A.lean'))!.bytes).toString()).toBe('a\n');
    });
  }
});

describe('#148: a downloaded file’s name', () => {
  it('I148: is cut by characters, never inside one, so an emoji at the cut is no error', () => {
    const name = `${'x'.repeat(199)}😀😀.lean`;
    const header = disposition(name);
    expect(header).toContain(`filename*=UTF-8''${'x'.repeat(199)}${encodeURIComponent('😀')}`);
    expect(header).not.toContain(encodeURIComponent('😀😀'));
  });
});

describe('#148: a browsable copy that can’t be stored', () => {
  const work = mkdtempSync(path.join(tmpdir(), 'pxr-'));
  afterAll(() => rmSync(work, { recursive: true, force: true }));

  it('I148: leaves the snapshot taken, without a copy', async () => {
    const repo = path.join(work, 'repo');
    mkdirSync(repo);
    const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', repo, ...args], { env })
        .toString()
        .trim();
    git('init', '-q', '-b', 'main');
    writeFileSync(path.join(repo, 'A.lean'), 'a\n');
    git('add', '-A');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'x');
    const commit = git('rev-parse', 'HEAD');
    const dir = dirStore(path.join(work, 'store'));
    const failing: SnapshotStore = {
      ...dir,
      putSources: async () => {
        throw new Error('the store refused it');
      },
    };
    const taken = await gitSnapshotter(failing, { allowLocal: true }).take({ repoUrl: `file://${repo}`, commit });
    expect(taken.snapshot.commit).toBe(commit);
    expect(taken.sources).toBeNull();
  });
});

describe('#148: the seed’s line count', () => {
  /** As a fetch node counts (`inspect.pl`): its newlines, and one more when it doesn't end in one. */
  const asNode = (text: string) => (text === '' ? 0 : text.split('\n').length - 1 + (text.endsWith('\n') ? 0 : 1));

  it('I148: counts as a fetch node does, the README of the copy included', () => {
    const readme = fakeReadme({ repoUrl: 'https://github.com/x/y', commit: 'c'.repeat(40) });
    for (const text of [readme, 'a\nb\n', 'a\nb', '', '\n', 'a\n\n'])
      expect(countedLines(text), JSON.stringify(text)).toBe(asNode(text));
    expect(countedLines(readme)).toBe(3);
  });
});
