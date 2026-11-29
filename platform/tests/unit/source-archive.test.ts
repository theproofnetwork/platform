/**
 * #148: the browsable copy of a repository (`server/snapshots/source-archive.ts`), taken with the snapshot. The
 * local snapshotter and a fetch node (`executor/src/inspect.pl`, run here without its sandbox) make the same bytes;
 * it is a tar that unpacks cleanly; binary, large and oddly named files are listed but not kept.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  chmodSync,
  existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { takeSnapshot, type TakenSnapshot } from '@/server/snapshots/git';
import { ARCHIVE, buildArchive, indexSpan, parseIndex, type TreeFile } from '@/server/snapshots/source-archive';

const repoRoot = path.resolve(__dirname, '../../..');
const gitEnv = {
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
  execFileSync('git', ['-C', dir, ...args], { env: gitEnv })
    .toString()
    .trim();

const HOSTILE = '<script>alert(1)</script>\n<img src=x onerror=alert(2)>\n';
const LONG_DIR = Array.from({ length: 5 }, (_, i) => `${String(i)}${'d'.repeat(240)}`).join('/');

let work: string;
let repo: string;
let commit: string;
let taken: TakenSnapshot;
let archive: Buffer;

beforeAll(async () => {
  work = mkdtempSync(path.join(tmpdir(), 'pxa-'));
  repo = path.join(work, 'repo');
  mkdirSync(path.join(repo, 'dir'), { recursive: true });
  git(repo, 'init', '-q', '-b', 'snapshot');
  const put = (name: string | Buffer, content: string | Buffer) =>
    writeFileSync(
      Buffer.isBuffer(name) ? Buffer.concat([Buffer.from(`${repo}/`), name]) : path.join(repo, name),
      content,
    );
  put('Main.lean', HOSTILE);
  put('dir/<img src=x onerror=alert(3)>.lean', 'theorem x : True := trivial\n');
  put('new\nline "quoted" \\ back.txt', 'a\tb\n');
  put('rtl-‮gnp.lean', 'x\n');
  put('ünïcödé ✓.md', '# ✓\n');
  put('empty', '');
  // A name starting with a byte-order mark: the index keeps it, in Perl and in TypeScript (#158's review).
  put('\ufeffbom.lean', 'b\n');
  put('run.sh', '#!/bin/sh\necho hi\n');
  chmodSync(path.join(repo, 'run.sh'), 0o755);
  put('binary.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 1, 2]));
  put('huge.txt', 'x\n'.repeat(600_000));
  const lateNul = Buffer.concat([Buffer.from('y\n'.repeat(5000)), Buffer.from([0])]);
  put('late-nul.txt', lateNul);
  put(Buffer.from([0x62, 0x61, 0x64, 0xff, 0x2e, 0x74, 0x78, 0x74]), 'not utf-8 name\n');
  mkdirSync(path.join(repo, LONG_DIR), { recursive: true });
  put(`${LONG_DIR}/deep.txt`, 'deep\n');
  symlinkSync('Main.lean', path.join(repo, 'link'));
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'first');
  commit = git(repo, 'rev-parse', 'HEAD');
  taken = await takeSnapshot({ repoUrl: `file://${repo}`, commit }, { allowLocal: true });
  archive = readFileSync(taken.sources.path);
});

afterAll(async () => {
  await taken?.cleanup();
  rmSync(work, { recursive: true, force: true });
});

function index(bytes: Buffer) {
  const span = indexSpan(bytes.subarray(0, 512))!;
  return { span, index: parseIndex(bytes.subarray(span.start, span.end))! };
}

describe('#148: the browsable copy', () => {
  it('I148: a fetch node’s inspect.pl makes the same bytes as the local snapshotter', () => {
    const bundle = path.join(work, 'bundle');
    git(repo, 'bundle', 'create', '-q', bundle, 'snapshot');
    const out = path.join(work, 'out');
    mkdirSync(out);
    const script = readFileSync(path.join(repoRoot, 'executor/src/inspect.pl'), 'utf8')
      .replaceAll('/in/bundle', bundle)
      .replaceAll('/out/', `${out}/`);
    const file = path.join(work, 'inspect.pl');
    writeFileSync(file, script);
    const ran = spawnSync('perl', [file, 'https://github.com/example/x', commit, ''], {
      env: { ...gitEnv, HOME: work },
    });
    expect(ran.status, ran.stderr.toString()).toBe(0);
    const perl = readFileSync(path.join(out, 'sources'));
    expect(perl.equals(archive)).toBe(true);
  });

  it('I148: lists every file, keeps the text ones, and says why the rest aren’t kept', () => {
    const { index: idx } = index(archive);
    const by = Object.fromEntries(idx.files.map((f) => [f.path, f]));
    expect(by['Main.lean']).toMatchObject({ mode: '100644', bytes: HOSTILE.length });
    expect('at' in by['Main.lean']).toBe(true);
    expect('at' in by['dir/<img src=x onerror=alert(3)>.lean']).toBe(true);
    expect('at' in by['new\nline "quoted" \\ back.txt']).toBe(true);
    expect('at' in by['rtl-‮gnp.lean']).toBe(true);
    expect('at' in by['ünïcödé ✓.md']).toBe(true);
    expect('at' in by['empty']).toBe(true);
    expect('at' in by['\ufeffbom.lean']).toBe(true);
    expect(by['run.sh']).toMatchObject({ mode: '100755' });
    expect('at' in by['late-nul.txt']).toBe(true);
    expect(by['binary.png']).toMatchObject({ why: 'binary', bytes: 8 });
    expect(by['huge.txt']).toMatchObject({ why: 'large', bytes: 1_200_000 });
    expect(by['link']).toMatchObject({ why: 'link', mode: '120000' });
    expect(by['bad?.txt']).toMatchObject({ why: 'name' });
    const deep = idx.files.find((f) => f.path.endsWith('deep.txt') || f.path.length === ARCHIVE.maxPathBytes);
    expect(deep).toMatchObject({ why: 'name' });
    expect(idx.unlisted).toBe(0);
  });

  it('I148: a file is read from its offset, exactly', () => {
    const { span, index: idx } = index(archive);
    const main = idx.files.find((f) => f.path === 'Main.lean')!;
    if (!('at' in main)) throw new Error('not archived');
    const start = span.dataStart + main.at;
    expect(archive.subarray(start, start + main.bytes).toString()).toBe(HOSTILE);
  });

  it('I148: unpacks with tar, safely: the text files and the index, nothing else', () => {
    const into = path.join(work, 'unpacked');
    mkdirSync(into);
    const tar = spawnSync('tar', ['-xf', taken.sources.path, '-C', into]);
    expect(tar.status, tar.stderr.toString()).toBe(0);
    expect(tar.stderr.toString()).toBe('');
    expect(readFileSync(path.join(into, 'Main.lean'), 'utf8')).toBe(HOSTILE);
    expect(readFileSync(path.join(into, 'new\nline "quoted" \\ back.txt'), 'utf8')).toBe('a\tb\n');
    expect(readFileSync(path.join(into, 'qedmarket-index.json'), 'utf8')).toContain('"version":1');
    for (const absent of ['binary.png', 'huge.txt', 'link']) expect(existsSync(path.join(into, absent))).toBe(false);
  });

  it('I148: is the same for the same tree, whoever takes it', () => {
    const again = buildArchive([{ mode: '100644', path: Buffer.from('a'), size: 2, content: Buffer.from('a\n') }]);
    const twice = buildArchive([{ mode: '100644', path: Buffer.from('a'), size: 2, content: Buffer.from('a\n') }]);
    expect(again.equals(twice)).toBe(true);
    expect(again.length % 512).toBe(0);
  });

  it('I148: stops keeping files at 20 MB, and listing them at the index’s limit', () => {
    const mb = Buffer.alloc(1_000_000, 0x61);
    const files: TreeFile[] = Array.from({ length: 22 }, (_, i) => ({
      mode: '100644',
      path: Buffer.from(`f${i}`),
      size: mb.length,
      content: mb,
    }));
    const capped = index(buildArchive(files)).index;
    const kept = capped.files.filter((f) => 'at' in f).length;
    expect(kept).toBeGreaterThan(17);
    expect(kept).toBeLessThan(20);
    expect(capped.files.filter((f) => 'why' in f && f.why === 'capped').length).toBe(22 - kept);

    const many: TreeFile[] = Array.from({ length: 40_000 }, (_, i) => ({
      mode: '100644',
      path: Buffer.from(`some/longer/path/to/file-${i}.bin`),
      size: 2_000_000,
      content: null,
    }));
    const listed = index(buildArchive(many)).index;
    expect(listed.unlisted).toBeGreaterThan(0);
    expect(listed.files.length + listed.unlisted).toBe(40_000);
  });

  it('I148: an archive that isn’t one, or an index that isn’t one, is refused', () => {
    expect(indexSpan(Buffer.alloc(512))).toBeNull();
    expect(
      parseIndex(Buffer.from('{"version":1,"files":[{"path":"x","mode":"100644","bytes":1,"at":-1}],"unlisted":0}')),
    ).toBeNull();
    expect(parseIndex(Buffer.from('<html>'))).toBeNull();
  });
});
