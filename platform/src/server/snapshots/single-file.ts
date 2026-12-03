import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Snapshot } from '@/lib/locators';
import { MAX_GENERATED_BYTES } from '@/lib/single-file';
import { SnapshotError } from './errors';
import { buildArchive } from './source-archive';
import { storeFromSpec } from './store';

/**
 * The snapshot of a repository the platform writes itself (#137, a challenge from one Lean file): the same git
 * bundle a fetch node makes of a repository at a commit, built here without git, and stored where a fetched one
 * would be (`snapshots/<bundleSha256>.bundle`, with its browsable copy). Nothing after this can tell it apart: the
 * verifier reads the bundle at the commit, as any.
 *
 * - One commit without parents, by a fixed author at a fixed time, so the same files give the same commit, and the
 *   commit names the challenge as a repository's commit does.
 * - Objects in SHA-1, as nearly every repository: `git index-pack --strict` and `fsck` take them.
 * - The tree digest and the browsable copy as `git.ts` makes them from `git ls-tree -r`; a test checks both against
 *   git and against a snapshot of the same files in a real repository.
 */

/** Who wrote the commit, and when: fixed, so it depends on the files alone. */
const AUTHOR = 'qedmarket <noreply@qedmarket.com> 1767225600 +0000';
const MESSAGE = 'A challenge from one Lean file, packaged by qedmarket\n';

export interface Generated {
  snapshot: Snapshot;
  bundle: Uint8Array;
  sources: { sha256: string; bytes: Uint8Array };
  /** Every file's lines, as a fetch node counts them (#78). */
  lineCount: number;
}

interface GitObject {
  type: 'blob' | 'tree' | 'commit';
  body: Buffer;
  id: Buffer;
}

function gitObject(type: GitObject['type'], body: Buffer): GitObject {
  const id = createHash('sha1').update(`${type} ${body.length}\0`).update(body).digest();
  return { type, body, id };
}

interface Dir {
  files: Map<string, Buffer>;
  dirs: Map<string, Dir>;
}

/** Writes the trees bottom up into `objects`; the files in `ls-tree -r` order into `listed`. */
function writeTree(dir: Dir, prefix: string, objects: GitObject[], listed: { path: string; content: Buffer }[]) {
  const entries = [
    ...[...dir.files].map(([name, content]) => ({ name, dir: null as Dir | null, content })),
    ...[...dir.dirs].map(([name, sub]) => ({ name, dir: sub as Dir | null, content: null as Buffer | null })),
  ];
  // git's order: by name, a directory as if its name ended in "/".
  const key = (e: (typeof entries)[number]) => Buffer.from(e.dir ? `${e.name}/` : e.name);
  entries.sort((a, b) => Buffer.compare(key(a), key(b)));
  const parts: Buffer[] = [];
  for (const e of entries) {
    let id: Buffer;
    if (e.dir) {
      id = writeTree(e.dir, `${prefix}${e.name}/`, objects, listed).id;
      parts.push(Buffer.from(`40000 ${e.name}\0`), id);
    } else {
      const blob = gitObject('blob', e.content!);
      objects.push(blob);
      listed.push({ path: `${prefix}${e.name}`, content: e.content! });
      parts.push(Buffer.from(`100644 ${e.name}\0`), blob.id);
    }
  }
  const tree = gitObject('tree', Buffer.concat(parts));
  objects.push(tree);
  return tree;
}

/** A pack entry's header: the type and the size, 4 bits then 7 at a time. */
function packHeader(type: GitObject['type'], size: number): Buffer {
  const code = { commit: 1, tree: 2, blob: 3 }[type];
  const bytes: number[] = [];
  let byte = (code << 4) | (size & 15);
  let rest = Math.floor(size / 16);
  while (rest > 0) {
    bytes.push(byte | 0x80);
    byte = rest & 0x7f;
    rest = Math.floor(rest / 128);
  }
  bytes.push(byte);
  return Buffer.from(bytes);
}

/** zlib, as a pack stores each object. The web standard: on Workers and in Node alike. */
async function deflate(data: Buffer): Promise<Buffer> {
  const stream = new Blob([new Uint8Array(data)]).stream().pipeThrough(new CompressionStream('deflate'));
  return Buffer.from(await new Response(stream).arrayBuffer());
}

/** A file's lines as a fetch node counts them (`countedLines`): its newlines, one more without a final one. */
function lines(content: Buffer): number {
  if (content.length === 0) return 0;
  let n = 0;
  for (let i = content.indexOf(10); i >= 0; i = content.indexOf(10, i + 1)) n += 1;
  return n + (content[content.length - 1] === 10 ? 0 : 1);
}

/**
 * The repository of `files` (path to text, `/` between folders) as one commit: its snapshot, the bundle, the
 * browsable copy and the line count. Paths are the platform's own (`lib/single-file.ts`), never a creator's.
 */
export async function generateRepository(files: Record<string, string>): Promise<Generated> {
  const root: Dir = { files: new Map(), dirs: new Map() };
  for (const [file, text] of Object.entries(files)) {
    const parts = file.split('/');
    if (parts.some((p) => !/^[A-Za-z0-9_.-]+$/.test(p) || p === '.' || p === '..' || p === '.git')) {
      throw new Error(`not a path of a generated repository: ${file}`);
    }
    let dir = root;
    for (const part of parts.slice(0, -1)) {
      if (!dir.dirs.has(part)) dir.dirs.set(part, { files: new Map(), dirs: new Map() });
      dir = dir.dirs.get(part)!;
    }
    dir.files.set(parts[parts.length - 1], Buffer.from(text, 'utf8'));
  }
  const objects: GitObject[] = [];
  const listed: { path: string; content: Buffer }[] = [];
  const tree = writeTree(root, '', objects, listed);
  const commit = gitObject(
    'commit',
    Buffer.from(`tree ${tree.id.toString('hex')}\nauthor ${AUTHOR}\ncommitter ${AUTHOR}\n\n${MESSAGE}`),
  );
  objects.unshift(commit);

  const count = Buffer.alloc(12);
  count.write('PACK', 0, 'latin1');
  count.writeUInt32BE(2, 4);
  count.writeUInt32BE(objects.length, 8);
  const pack: Buffer[] = [count];
  for (const o of objects) pack.push(packHeader(o.type, o.body.length), await deflate(o.body));
  const body = Buffer.concat(pack);
  const packed = Buffer.concat([body, createHash('sha1').update(body).digest()]);
  const commitId = commit.id.toString('hex');
  const bundle = Buffer.concat([Buffer.from(`# v2 git bundle\n${commitId} refs/heads/snapshot\n\n`), packed]);
  if (bundle.length > MAX_GENERATED_BYTES) throw new Error('the generated repository is too large');

  // The tree digest (`contract/tree-digest.sh`), over the files in `ls-tree -r` order.
  const digest = createHash('sha256');
  for (const f of listed) {
    digest.update(`100644 ${createHash('sha256').update(f.content).digest('hex')} `);
    digest.update(f.path);
    digest.update('\0');
  }
  const archive = buildArchive(
    listed.map((f) => ({ mode: '100644', path: Buffer.from(f.path), size: f.content.length, content: f.content })),
  );
  if (archive.length > MAX_GENERATED_BYTES) throw new Error('the generated repository is too large');
  const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
  return {
    snapshot: { commit: commitId, sha256: digest.digest('hex'), bundleSha256: sha256(bundle) },
    bundle,
    sources: { sha256: sha256(archive), bytes: archive },
    lineCount: listed.reduce((n, f) => n + lines(f.content), 0),
  };
}

/** Stores a generated snapshot's bundle and browsable copy under their sha256s. */
export type SnapshotWriter = (
  bundle: { sha256: string; bytes: Uint8Array },
  sources: { sha256: string; bytes: Uint8Array },
) => Promise<void>;

let writer: SnapshotWriter | null | undefined;

/**
 * Where generated snapshots go: on Workers, through the verification Worker (`worker.ts`), which alone may write
 * the bucket; elsewhere the store of `SNAPSHOT_STORE`. Tests set their own.
 */
export function setSnapshotWriter(w: SnapshotWriter | null | undefined): void {
  writer = w;
}

function getWriter(): SnapshotWriter | null {
  if (writer !== undefined) return writer;
  const spec = process.env.SNAPSHOT_STORE;
  if (!spec || spec === 'queue') return null;
  const store = storeFromSpec(spec);
  writer = async (bundle, sources) => {
    const dir = await mkdtemp(path.join(tmpdir(), 'pxg-'));
    try {
      await writeFile(path.join(dir, 'snapshot.bundle'), bundle.bytes);
      await writeFile(path.join(dir, 'sources.tar'), sources.bytes);
      await store.put(bundle.sha256, path.join(dir, 'snapshot.bundle'));
      await store.putSources(sources.sha256, path.join(dir, 'sources.tar'));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };
  return writer;
}

/** Stores a generated repository's snapshot; a `SnapshotError` when it can't. */
export async function storeGenerated(generated: Generated): Promise<void> {
  const write = getWriter();
  if (!write) {
    throw new SnapshotError('snapshots_unavailable', 'snapshots are not configured on this server (SNAPSHOT_STORE)');
  }
  try {
    await write({ sha256: generated.snapshot.bundleSha256, bytes: generated.bundle }, generated.sources);
  } catch (err) {
    console.error('storing a generated snapshot failed', err);
    throw new SnapshotError('snapshots_unavailable', 'the snapshot could not be stored; try again later');
  }
}
