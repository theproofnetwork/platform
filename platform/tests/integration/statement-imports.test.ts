/**
 * #227: the imports of a challenge's module, with the file each has in the saved copy. The copy's own file tree
 * decides (`loadSaved`), never GitHub: `import Foo.Bar` is linked when `Foo/Bar.lean` is in the copy, and Mathlib,
 * Lean and anything the copy lacks stay plain. A copy that is gone or unreadable leaves the statement box as it was.
 */
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { challenges } from '@/db/schema';
import { challengeImports } from '@/server/challenge-source';
import { setSourcesReader } from '@/server/sources';
import { buildArchive, type TreeFile } from '@/server/snapshots/source-archive';
import { dirStore } from '@/server/snapshots/store';
import { highlightedStatements } from '@/server/statements';
import { closePool, db, makeChallenge, resetDatabase } from './helpers';

const file = (p: string, content: string): TreeFile => {
  const c = Buffer.from(content);
  return { mode: '100644', path: Buffer.from(p), size: c.length, content: c };
};

const MODULE = `import Mathlib.Tactic
import Prove2Me.Definitions.Foo
import Prove2Me.Definitions.Gone
import Lean

namespace Challenges

/-- Collatz. -/
theorem collatz : True := trivial

end Challenges
`;

// In `git ls-tree` order.
const FILES: TreeFile[] = [
  file('Challenges.lean', MODULE),
  file('Prove2Me/Definitions/Foo.lean', 'def foo := 1\n'),
  file('README.md', '# Challenges\n'),
];

let dir: string;
let sha: string;
let broken = false;
let fetched: string[] = [];

beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'pxs-imports-'));
  const store = dirStore(dir);
  const archive = buildArchive(FILES);
  sha = createHash('sha256').update(archive).digest('hex');
  const tmp = path.join(dir, 'a.tar');
  await writeFile(tmp, archive);
  await store.putSources(sha, tmp);
  setSourcesReader(async (s, start, end) => {
    if (broken) throw new Error('the store is down');
    return store.readSources(s, start, end);
  });
});
beforeEach(async () => {
  broken = false;
  fetched = [];
  await resetDatabase();
  // Nothing is read from GitHub.
  vi.stubGlobal('fetch', async (url: string) => {
    fetched.push(String(url));
    throw new Error(`fetched ${url}`);
  });
}, 60_000);
afterEach(() => vi.unstubAllGlobals());
afterAll(async () => {
  setSourcesReader(null);
  rmSync(dir, { recursive: true, force: true });
  await closePool();
});

/** A challenge with this kept module file and this browsable copy. */
async function kept(source: string | null, copy: string | null) {
  const challenge = await makeChallenge('collatz');
  const [row] = await db
    .update(challenges)
    .set({ source, sourcesSha256: copy })
    .where(eq(challenges.id, challenge.id))
    .returning();
  return row;
}

describe('F-227-AC3: the imports of a challenge’s module', () => {
  it('F-227-AC3: a module of the saved copy has its file, Mathlib, Lean and a missing one have none', async () => {
    const challenge = await kept(MODULE, sha);
    expect(await challengeImports(challenge, { db })).toEqual([
      { module: 'Mathlib.Tactic', path: null },
      { module: 'Prove2Me.Definitions.Foo', path: 'Prove2Me/Definitions/Foo.lean' },
      { module: 'Prove2Me.Definitions.Gone', path: null },
      { module: 'Lean', path: null },
    ]);
    expect(fetched).toEqual([]);
  });

  it('F-227-AC3: when only the module file was kept, the copy holds no other file, so nothing is linked', async () => {
    const challenge = await kept(MODULE, null);
    const imports = await challengeImports(challenge, { db });
    expect(imports.map((i) => i.module)).toEqual([
      'Mathlib.Tactic',
      'Prove2Me.Definitions.Foo',
      'Prove2Me.Definitions.Gone',
      'Lean',
    ]);
    expect(imports.every((i) => i.path === null)).toBe(true);
  });

  it('F-227-AC3: a copy that can’t be read leaves the imports plain instead of failing', async () => {
    const challenge = await kept(MODULE, sha);
    broken = true;
    const imports = await challengeImports(challenge, { db });
    expect(imports).toHaveLength(4);
    expect(imports.every((i) => i.path === null)).toBe(true);
  });

  it('F-227-AC3: a challenge with no kept module file has no imports', async () => {
    expect(await challengeImports(await kept(null, sha), { db })).toEqual([]);
  });

  it('F-227-AC3: the page’s statements carry them, next to the statement and its highlighting', async () => {
    const challenge = await kept(MODULE, sha);
    const statements = await highlightedStatements([challenge.id]);
    const statement = statements[challenge.id];
    if ('kind' in statement) throw new Error('expected a legacy Lean statement');
    expect(statement.found).toBe(true);
    expect(statement.code).toContain('theorem collatz');
    expect(statement.imports?.filter((i) => i.path).map((i) => i.path)).toEqual(['Prove2Me/Definitions/Foo.lean']);
    expect(fetched).toEqual([]);
  });
});
