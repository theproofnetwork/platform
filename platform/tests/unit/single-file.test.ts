import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DEFAULT_MODULE,
  importsProblem,
  leanImports,
  MATHLIB,
  MAX_FILE_BYTES,
  moduleProblem,
  packageFiles,
  readLeanFile,
  singleFileOptions,
  theoremsIn,
} from '@/lib/single-file';
import { buildNewMarket, type CreateVerifier } from '@/lib/create-market';
import { archiveFromBundle, takeSnapshot } from '@/server/snapshots/git';
import { generateRepository } from '@/server/snapshots/single-file';
import { storeSnapshot } from '@/verify-worker/snapshots';

/**
 * A challenge from one Lean file (#137): the platform writes the package around it and stores it as an ordinary
 * snapshot. Lean can't run here, so AC1 is checked as far as the platform goes: git reads the bundle as the verifier
 * does, and it is the same snapshot as a fetch of the same files from a real repository.
 */

const LEAN = 'v4.34.0-rc2';
const mathlib = MATHLIB[LEAN][0];
const FILE = `-- Goldbach, as a challenge.\nimport Mathlib\n\n/-! A module docstring, after the header. -/\n\nnamespace Challenge\n\n/-- Goldbach. -/\ntheorem target : ∀ n : ℕ, 2 < n → Even n → ∃ p q, p.Prime ∧ q.Prime ∧ p + q = n := by\n  sorry\n\nend Challenge\n`;
const PLAIN = 'theorem target : 1 + 1 = 2 := by\n  sorry\n';

let work: string;
const gitEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@t',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@t',
};
const git = (dir: string, ...args: string[]) =>
  execFileSync('git', ['-C', dir, ...args], { env: gitEnv })
    .toString()
    .trim();

beforeAll(() => {
  work = mkdtempSync(path.join(tmpdir(), 'single-file-test-'));
});
afterAll(() => rmSync(work, { recursive: true, force: true }));

/** Reads a bundle as the Lean verifier does (`px.clone`): into a fresh repository, the commit made shallow, fsck on. */
function cloneAsVerifier(bundle: Uint8Array, commit: string, name: string): string {
  const file = path.join(work, `${name}.bundle`);
  writeFileSync(file, bundle);
  const repo = path.join(work, name);
  execFileSync('git', ['init', '-q', '--object-format=sha1', repo], { env: gitEnv });
  writeFileSync(path.join(repo, '.git', 'shallow'), `${commit}\n`);
  git(repo, '-c', 'fetch.fsckObjects=true', 'fetch', '-q', '--no-tags', file, '+refs/*:refs/px/*');
  git(repo, 'cat-file', '-e', `${commit}^{commit}`);
  return repo;
}

describe('F-137-AC1: a single-file challenge becomes an ordinary snapshot', () => {
  for (const [label, text, with_] of [
    ['with Mathlib', FILE, mathlib],
    ['without dependencies', PLAIN, null],
  ] as const) {
    it(`F-137-AC1 ${label}: git takes the bundle strictly, at its commit, with the package around the file`, async () => {
      const files = packageFiles({ module: DEFAULT_MODULE, text, lean: LEAN, mathlib: with_ });
      const made = await generateRepository(files);
      expect(made.snapshot.commit).toMatch(/^[0-9a-f]{40}$/);
      expect(Buffer.from(made.bundle).subarray(0, 16).toString()).toBe('# v2 git bundle\n');

      const repo = cloneAsVerifier(made.bundle, made.snapshot.commit, `as-verifier-${with_ ? 'm' : 'n'}`);
      // A root commit: nothing is missing, so a strict fsck passes even without the shallow file.
      git(repo, 'fsck', '--strict', '--no-dangling');
      expect(git(repo, 'rev-parse', 'refs/px/heads/snapshot')).toBe(made.snapshot.commit);
      expect(git(repo, 'rev-list', '--parents', '-n', '1', made.snapshot.commit)).toBe(made.snapshot.commit);
      expect(git(repo, 'ls-tree', '-r', '--name-only', made.snapshot.commit).split('\n')).toEqual([
        'Challenge.lean',
        'lake-manifest.json',
        'lakefile.toml',
        'lean-toolchain',
      ]);
      for (const [file, content] of Object.entries(files)) {
        expect(git(repo, 'show', `${made.snapshot.commit}:${file}`)).toBe(content.trimEnd());
      }
      // The commit's tree digest and browsable copy, as the platform reads them back from a stored bundle.
      const back = await archiveFromBundle(
        path.join(work, `as-verifier-${with_ ? 'm' : 'n'}.bundle`),
        made.snapshot.commit,
      );
      expect(back.digest).toBe(made.snapshot.sha256);
      expect(Buffer.compare(back.archive, Buffer.from(made.sources.bytes))).toBe(0);
    });
  }

  it('F-137-AC1: is the same snapshot as a fetch of the same files from a real repository', async () => {
    const moduleName = 'Goldbach.Statement';
    const files = packageFiles({ module: moduleName, text: FILE, lean: LEAN, mathlib });
    const made = await generateRepository(files);

    const dir = path.join(work, 'real');
    mkdirSync(dir);
    git(dir, 'init', '-q', '-b', 'main');
    for (const [file, content] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      writeFileSync(path.join(dir, file), content);
    }
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'by hand');
    const commit = git(dir, 'rev-parse', 'HEAD');
    const taken = await takeSnapshot(
      { repoUrl: `file://${dir}`, commit },
      { allowLocal: true, keepFile: 'Goldbach/Statement.lean' },
    );
    try {
      // The same tree, so the same digest; the same files, so the same browsable copy and line count.
      expect(git(dir, 'rev-parse', `${commit}^{tree}`)).toBe(
        git(cloneAsVerifier(made.bundle, made.snapshot.commit, 'tree'), 'rev-parse', `${made.snapshot.commit}^{tree}`),
      );
      expect(made.snapshot.sha256).toBe(taken.snapshot.sha256);
      expect(Buffer.compare(Buffer.from(made.sources.bytes), readFileSync(taken.sources.path))).toBe(0);
      expect(made.sources.sha256).toBe(taken.sources.sha256);
      expect(made.lineCount).toBe(taken.lineCount);
      expect(taken.keptFile).toBe(FILE);
    } finally {
      await taken.cleanup();
    }
  });

  it('F-137-AC1: the same file gives the same commit; another file or Mathlib another', async () => {
    const make = (text: string, m: typeof mathlib | null) =>
      generateRepository(packageFiles({ module: DEFAULT_MODULE, text, lean: LEAN, mathlib: m }));
    const [a, b, c, d] = await Promise.all([
      make(FILE, mathlib),
      make(FILE, mathlib),
      make(PLAIN, mathlib),
      make(FILE, null),
    ]);
    expect(a.snapshot).toEqual(b.snapshot);
    expect(new Set([a.snapshot.commit, c.snapshot.commit, d.snapshot.commit]).size).toBe(3);
  });

  it('F-137-AC1: writes a package as the verifier requires one: pinned https dependencies, its Lean', () => {
    const files = packageFiles({ module: 'Foo.Bar', text: FILE, lean: LEAN, mathlib });
    expect(Object.keys(files).sort()).toEqual([
      'Foo/Bar.lean',
      'lake-manifest.json',
      'lakefile.toml',
      'lean-toolchain',
    ]);
    expect(files['lean-toolchain']).toBe('leanprover/lean4:v4.34.0-rc2\n');
    expect(files['lakefile.toml']).toContain(`rev = "${mathlib.commit}"`);
    expect(files['lakefile.toml']).toContain('roots = ["Foo.Bar"]');
    const manifest = JSON.parse(files['lake-manifest.json']);
    expect(manifest.name).toBe('challenge');
    // The rules of the verifier's `px.packages`.
    const names = manifest.packages.map((p: { name: string }) => p.name);
    expect(new Set(names).size).toBe(names.length);
    for (const p of manifest.packages) {
      expect(p.type).toBe('git');
      expect(p.url).toMatch(/^https:\/\/[a-z0-9.-]+\/[A-Za-z0-9._~%/-]+$/);
      expect(p.rev).toMatch(/^[0-9a-f]{40}$/);
    }
    expect(manifest.packages[0]).toMatchObject({ name: 'mathlib', rev: mathlib.commit, inherited: false });
    expect(manifest.packages.slice(1).every((p: { inherited: boolean }) => p.inherited)).toBe(true);
    const none = JSON.parse(
      packageFiles({ module: 'A', text: PLAIN, lean: LEAN, mathlib: null })['lake-manifest.json'],
    );
    expect(none.packages).toEqual([]);
  });

  it('is offered for a verifier with a Lean module and theorem and a declared Lean, with Mathlib if known', () => {
    const fields = {
      module: { type: 'string' as const, label: 'M', format: 'lean_module' as const, maxLength: 200, optional: false },
      theorem: { type: 'string' as const, label: 'T', format: 'lean_name' as const, maxLength: 200, optional: false },
    };
    expect(singleFileOptions({ source: 'required', fields, versions: { lean: LEAN } })).toEqual({
      lean: LEAN,
      mathlib: [{ commit: mathlib.commit, label: mathlib.label }],
    });
    expect(singleFileOptions({ source: 'required', fields, versions: { lean: 'v4.99.0' } })).toEqual({
      lean: 'v4.99.0',
      mathlib: [],
    });
    expect(singleFileOptions({ source: 'required', fields, versions: {} })).toBeNull();
    expect(singleFileOptions({ source: 'none', fields, versions: { lean: LEAN } })).toBeNull();
    expect(
      singleFileOptions({ source: 'required', fields: { module: fields.module }, versions: { lean: LEAN } }),
    ).toBeNull();
  });
});

describe('F-137-AC2: what one file can’t be is refused with a clear error', () => {
  it('F-137-AC2: an oversized file, as text or as bytes', () => {
    const big = `${'-- x\n'.repeat(MAX_FILE_BYTES / 5)}theorem t : True := trivial\n`;
    for (const input of [big, new TextEncoder().encode(big)]) {
      const read = readLeanFile(input);
      expect(read).toEqual({ problem: { code: 'file_too_large', message: expect.stringMatching(/at most 256 KB/) } });
    }
    // Counted in bytes: 100k three-byte characters are 300 KB.
    expect(readLeanFile('∀'.repeat(100_000))).toMatchObject({ problem: { code: 'file_too_large' } });
    expect(readLeanFile(PLAIN)).toEqual({ text: PLAIN });
  });

  it('F-137-AC2: a file that isn’t UTF-8', () => {
    const latin1 = Uint8Array.from([...Buffer.from('theorem caf'), 0xe9, ...Buffer.from(' : True := trivial\n')]);
    expect(readLeanFile(latin1)).toEqual({
      problem: { code: 'file_not_utf8', message: 'The file isn’t UTF-8 text. Save it as UTF-8 and try again.' },
    });
    expect(readLeanFile('theorem t : True := trivial -- \ud800\n')).toMatchObject({
      problem: { code: 'file_not_utf8' },
    });
    expect(readLeanFile(new TextEncoder().encode('theorem café : True := trivial\n'))).toEqual({
      text: 'theorem café : True := trivial\n',
    });
    expect(readLeanFile('a\0b')).toMatchObject({ problem: { code: 'invalid_file' } });
    expect(readLeanFile('  \n')).toMatchObject({ problem: { code: 'invalid_file' } });
  });

  it('F-137-AC2: a file that needs other modules of its own', () => {
    const multi = 'import Mathlib\nimport Challenge.Defs\n\ntheorem t : True := trivial\n';
    expect(importsProblem(multi, mathlib)).toEqual({
      code: 'file_not_one_module',
      message:
        'The file imports Challenge.Defs, which is neither Lean’s own nor in Mathlib and its dependencies. A single-file challenge is one module; for several, use a repository.',
    });
    expect(importsProblem('import Mathlib\n', null)).toEqual({
      code: 'file_not_one_module',
      message: 'The file imports Mathlib: choose a Mathlib version, or remove the import.',
    });
    expect(importsProblem(FILE, mathlib)).toBeNull();
    expect(importsProblem('import Lean.Elab\nimport Std\n' + PLAIN, null)).toBeNull();
    expect(importsProblem('import «Odd Name»\n', null)).toMatchObject({ code: 'invalid_file' });
    expect(importsProblem('/- never closed\nimport Mathlib\n', mathlib)).toMatchObject({ code: 'invalid_file' });
  });

  it('a module name that is Lean’s, a dependency’s or the lakefile’s', () => {
    expect(moduleProblem('Challenge', mathlib)).toBeNull();
    expect(moduleProblem('Goldbach.Statement', mathlib)).toBeNull();
    expect(moduleProblem('Mathlib.Mine', mathlib)).toMatch(/dependency/);
    expect(moduleProblem('Mathlib', null)).toBeNull();
    expect(moduleProblem('Lean.Mine', null)).toMatch(/Lean’s/);
    expect(moduleProblem('lakefile', null)).toMatch(/lakefile/);
    expect(moduleProblem('not a name', null)).toMatch(/identifier/);
  });
});

describe('reading a file', () => {
  it('reads the header as Lean does: comments, module, prelude, modifiers; it ends at the first command', () => {
    const text = [
      '-- a comment',
      '/- a /- nested -/ comment -/',
      'module',
      '',
      'public import Mathlib.Data.Nat.Prime.Basic',
      'meta import Lean.Elab',
      'public meta import all Batteries',
      'import Aesop -- trailing',
      '/-- The doc of the first declaration. -/',
      'import NotInTheHeader',
      'theorem t : True := trivial',
    ].join('\n');
    expect(leanImports(text)).toEqual({
      imports: ['Mathlib.Data.Nat.Prime.Basic', 'Lean.Elab', 'Batteries', 'Aesop'],
    });
    expect(leanImports('prelude\nimport Init.Core\n')).toEqual({ imports: ['Init.Core'] });
    expect(leanImports('theorem import_x : True := trivial\n')).toEqual({ imports: [] });
  });

  it('suggests the theorems it declares, by full name', () => {
    const text = [
      'namespace A',
      'theorem one : True := trivial',
      'section',
      '@[simp] protected lemma two : True := trivial',
      'end',
      'namespace B.C',
      'theorem three : True := trivial',
      'theorem _root_.four : True := trivial',
      'end B.C',
      'end A',
      '/- theorem hidden : True := trivial -/',
      'theorem five : True := trivial',
    ].join('\n');
    expect(theoremsIn(text)).toEqual(['A.one', 'A.two', 'A.B.C.three', 'four', 'five']);
  });
});

describe('storing a generated snapshot (the verification Worker)', () => {
  const store = {
    endpoint: 'https://acct.r2.cloudflarestorage.com',
    bucket: 'b',
    accessKeyId: 'k',
    secretAccessKey: 's',
  };
  const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

  it('puts each file under the sha256 of its bytes, never over another, and refuses a name that isn’t its bytes', async () => {
    const made = await generateRepository(packageFiles({ module: 'A', text: PLAIN, lean: LEAN, mathlib: null }));
    const sent: { url: string; headers: Record<string, string> }[] = [];
    const send = (async (url: string, init: RequestInit) => {
      sent.push({ url, headers: init.headers as Record<string, string> });
      return new Response(null, { status: sent.length === 1 ? 200 : 412 });
    }) as unknown as typeof fetch;
    const bundle = { sha256: made.snapshot.bundleSha256, bytes: made.bundle };
    await storeSnapshot(store, bundle, made.sources, send);
    expect(sent.map((s) => new URL(s.url).pathname)).toEqual([
      `/b/snapshots/${made.snapshot.bundleSha256}.bundle`,
      `/b/snapshots/${made.sources.sha256}.files.tar`,
    ]);
    expect(sent[0].headers).toMatchObject({
      'if-none-match': '*',
      'x-amz-checksum-sha256': Buffer.from(made.snapshot.bundleSha256, 'hex').toString('base64'),
    });
    expect(made.sources.sha256).toBe(sha(made.sources.bytes));
    await expect(storeSnapshot(store, { ...bundle, sha256: 'f'.repeat(64) }, made.sources, send)).rejects.toThrow(
      /sha256/,
    );
    const huge = new Uint8Array(2_000_000);
    await expect(storeSnapshot(store, { sha256: sha(huge), bytes: huge }, made.sources, send)).rejects.toThrow(/size/);
    const failing = (async () => new Response(null, { status: 500 })) as unknown as typeof fetch;
    await expect(storeSnapshot(store, bundle, made.sources, failing)).rejects.toThrow(/500/);
  });
});

describe('the create form with one file', () => {
  const fields = {
    module: { type: 'string' as const, label: 'M', format: 'lean_module' as const, maxLength: 200, optional: false },
    theorem: { type: 'string' as const, label: 'T', format: 'lean_name' as const, maxLength: 200, optional: false },
  };
  const verifier: CreateVerifier = {
    id: 'v',
    slug: 'lean',
    name: 'Lean',
    description: null,
    source: 'required',
    fields,
    checks: true,
    state: 'ready',
    card: {
      slug: 'lean',
      name: 'Lean',
      repoUrl: 'https://github.com/x/y',
      commit: 'c'.repeat(40),
      folder: 'v',
      official: true,
      versions: { lean: LEAN },
    },
    singleFile: singleFileOptions({ source: 'required', fields, versions: { lean: LEAN } }),
  };
  const form = (text: string, m: string) => ({
    title: 'Goldbach',
    description: '',
    verifier,
    repo: '',
    commit: '',
    inputs: { module: 'Challenge', theorem: 'Challenge.target' },
    file: { text, mathlib: m },
  });

  it('sends the file in place of a repository', () => {
    const built = buildNewMarket(form(FILE, mathlib.commit), '2999-01-01T00:00', '');
    expect(built).toMatchObject({
      body: {
        newChallenge: {
          locator: { params: { module: 'Challenge', theorem: 'Challenge.target' } },
          file: { text: FILE, mathlib: mathlib.commit },
        },
      },
    });
    expect('body' in built && built.body.newChallenge?.locator.git).toBeUndefined();
  });

  it('F-137-AC2: says before sending what the API would refuse', () => {
    expect(buildNewMarket(form(FILE, ''), '2999-01-01T00:00', '')).toEqual({
      problem: 'The file imports Mathlib: choose a Mathlib version, or remove the import.',
    });
    expect(buildNewMarket(form('x'.repeat(MAX_FILE_BYTES + 1), ''), '2999-01-01T00:00', '')).toMatchObject({
      problem: expect.stringMatching(/at most 256 KB/),
    });
  });
});
