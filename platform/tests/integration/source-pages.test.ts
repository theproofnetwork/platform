/**
 * #148: a challenge's and a submission's files from qedmarket's own browsable copy, on their source pages and
 * through `GET …/source`: readable after the GitHub repository is gone, plain text only, hostile names and
 * contents escaped, binary and large files listed but not shown, and an undecided submission's only for its
 * submitter and admins. And a fetch node's copy reaching the challenge.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push() {}, refresh() {} }),
  usePathname: () => '/',
  notFound: () => {
    throw new Error('not found');
  },
}));
const viewer = vi.hoisted(() => ({ current: null as null | { account: { id: string }; isAdmin: boolean } }));
vi.mock('next/headers', () => ({ headers: async () => new Headers() }));
vi.mock('@/server/auth', async (original) => ({
  ...(await original<typeof import('@/server/auth')>()),
  viewerFromHeaders: async () => viewer.current,
}));

import ChallengeSourcePage from '@/app/challenges/[id]/source/page';
import SubmissionSourcePage from '@/app/submissions/[id]/source/page';
import * as challengeFile from '@/app/api/v1/challenges/[id]/source/file/route';
import * as challengeArchive from '@/app/api/v1/challenges/[id]/source/archive/route';
import { challenges, submissions, type Submission } from '@/db/schema';
import { FetchLease } from '@/lib/contract';
import { createHash } from 'node:crypto';
import { createChallenge } from '@/server/challenges';
import { setSnapshotter } from '@/server/snapshots';
import { queueSnapshotter } from '@/server/snapshots/queue';
import { buildArchive, type TreeFile } from '@/server/snapshots/source-archive';
import { dirStore } from '@/server/snapshots/store';
import { setSourcesReader } from '@/server/sources';
import { handle, registerNode, type Deps } from '@/verify-worker/app';
import { api, personWithToken } from './api-client';
import { closePool, db, makeChallenge, makeTrader, makeVerifier, resetDatabase } from './helpers';

const HOSTILE = '<script>alert(1)</script>\n</pre><img src=x onerror=alert(2)>\nlet ‮evil = 1\n';
const NAME = 'Evil<img src=x onerror=alert(3)>.lean';
const file = (p: string, content: string | Buffer, mode = '100644'): TreeFile => {
  const c = Buffer.from(content);
  return { mode, path: Buffer.from(p), size: c.length, content: c };
};
const FILES: TreeFile[] = [
  file('Challenges.lean', 'theorem collatz : True := trivial\n'),
  file('Main.lean', HOSTILE),
  file(NAME, 'x\n'),
  file('logo.png', Buffer.from([0x89, 0x50, 0, 0])),
  { mode: '100644', path: Buffer.from('data.csv'), size: 5_000_000, content: null },
];

let dir: string;
let sha: string;
let archive: Buffer;

beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'pxs-store-'));
  const store = dirStore(dir);
  archive = buildArchive(FILES);
  sha = createHash('sha256').update(archive).digest('hex');
  const tmp = path.join(dir, 'a.tar');
  await writeFile(tmp, archive);
  await store.putSources(sha, tmp);
  setSourcesReader((s, start, end) => store.readSources(s, start, end));
});
beforeEach(async () => {
  viewer.current = null;
  await resetDatabase();
  // GitHub is gone: anything fetched fails the page.
  vi.stubGlobal('fetch', async (url: string) => {
    throw new Error(`fetched ${url}`);
  });
}, 60_000);
afterEach(() => vi.unstubAllGlobals());
afterAll(async () => {
  setSourcesReader(null);
  setSnapshotter(null);
  rmSync(dir, { recursive: true, force: true });
  await closePool();
});

async function challengeWithCopy(copy: string | null = sha) {
  const c = await makeChallenge('collatz');
  const [row] = await db.update(challenges).set({ sourcesSha256: copy }).where(eq(challenges.id, c.id)).returning();
  return row;
}

async function submissionWithCopy(status: Submission['status'], accountId?: string) {
  const c = await challengeWithCopy();
  const owner = accountId ?? (await makeTrader('alice')).id;
  const [row] = await db
    .insert(submissions)
    .values({
      challengeId: c.id,
      verifierId: c.verifierId,
      accountId: owner,
      repoUrl: 'https://github.com/alice/proof',
      commit: 'f'.repeat(40),
      sha256: '6'.repeat(64),
      bundleSha256: '5'.repeat(64),
      sourcesSha256: sha,
      params: {},
      status,
    })
    .returning();
  return row;
}

const page = async (id: string, search: Record<string, string> = {}) =>
  renderToStaticMarkup(
    await ChallengeSourcePage({ params: Promise.resolve({ id }), searchParams: Promise.resolve(search) }),
  );
const subPage = async (id: string, search: Record<string, string> = {}) =>
  renderToStaticMarkup(
    await SubmissionSourcePage({ params: Promise.resolve({ id }), searchParams: Promise.resolve(search) }),
  );

describe('#148: a challenge’s source page', () => {
  it('I148: is readable from our copy with GitHub gone, every file listed, binary and large ones not shown', async () => {
    const c = await challengeWithCopy();
    const html = await page(c.id);
    expect(html).toContain('Files (5)');
    expect(html).toContain('Challenges.lean');
    expect(html).toContain('theorem collatz : True := trivial');
    expect(html).toContain('logo.png <span class="font-sans text-xs text-faint">(binary)</span>');
    expect(html).toContain('data.csv <span class="font-sans text-xs text-faint">(larger than 1 MiB)</span>');
    expect(html).toContain('Verification uses qedmarket’s own copy of this repository at commit');
    expect(html).toContain('original on GitHub ↗');
    expect(html).toContain('download every text file (.tar)');
  });

  it('I148: shows a hostile file as escaped plain text, and a hostile name escaped, never as HTML', async () => {
    const c = await challengeWithCopy();
    const html = await page(c.id, { path: 'Main.lean' });
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('&lt;/pre&gt;&lt;img src=x onerror=alert(2)&gt;');
    expect(html).not.toContain('<script>');
    expect(html).not.toMatch(/<img[^>]*onerror/);
    // The bidirectional override is shown, not obeyed.
    expect(html).toContain('let ⟨U+202E⟩evil = 1');
    expect(html).not.toContain('‮');
    expect(html).toContain('Evil&lt;img src=x onerror=alert(3)&gt;.lean');
    // Its link carries the name in the query, encoded.
    expect(html).toContain(`href="/challenges/${c.id}/source?path=Evil%3Cimg+src%3Dx+onerror%3Dalert%283%29%3E.lean"`);
  });

  it('I148: a file it doesn’t show, asked for by name, isn’t read', async () => {
    const c = await challengeWithCopy();
    const html = await page(c.id, { path: 'logo.png' });
    expect(html).toContain('isn’t one of the files this copy');
  });

  it('I148: a challenge from before browsable copies says so and keeps the GitHub link, labelled', async () => {
    const c = await challengeWithCopy(null);
    const html = await page(c.id);
    expect(html).toContain('was copied before qedmarket kept a browsable copy of its files');
    expect(html).toContain('The original on GitHub may have changed or been deleted since.');
    expect(html).toContain(`href="https://github.com/example/challenges/tree/${'a'.repeat(40)}"`);
  });
});

describe('#148: GET …/source', () => {
  it('I148: lists the files, and a file is its exact bytes as plain text to save', async () => {
    const c = await challengeWithCopy();
    const listing = await api('GET', `/challenges/${c.id}/source`);
    expect(listing.status).toBe(200);
    expect(listing.body.sourcesSha256).toBe(sha);
    expect(listing.body.files.map((f: { path: string; shown: boolean }) => [f.path, f.shown])).toEqual([
      ['Challenges.lean', true],
      ['Main.lean', true],
      [NAME, true],
      ['logo.png', false],
      ['data.csv', false],
    ]);
    const res = await challengeFile.GET(
      new Request(`http://test.local/api/v1/challenges/${c.id}/source/file?path=Main.lean`),
      { params: Promise.resolve({ id: c.id }) },
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(HOSTILE);
    expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('content-security-policy')).toContain('sandbox');
    expect(res.headers.get('content-disposition')).toBe(`attachment; filename="Main.lean"; filename*=UTF-8''Main.lean`);

    const named = await challengeFile.GET(
      new Request(`http://test.local/api/v1/challenges/${c.id}/source/file?${new URLSearchParams({ path: NAME })}`),
      { params: Promise.resolve({ id: c.id }) },
    );
    expect(named.headers.get('content-disposition')).toMatch(
      /^attachment; filename="Evil_img_src_x_onerror_alert_3__.lean"; filename\*=UTF-8''Evil%3Cimg/,
    );

    const binary = await challengeFile.GET(
      new Request(`http://test.local/api/v1/challenges/${c.id}/source/file?path=logo.png`),
      { params: Promise.resolve({ id: c.id }) },
    );
    expect(binary.status).toBe(404);
  });

  it('I148: the whole copy downloads as the tar it is', async () => {
    const c = await challengeWithCopy();
    const res = await challengeArchive.GET(new Request(`http://test.local/api/v1/challenges/${c.id}/source/archive`), {
      params: Promise.resolve({ id: c.id }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/x-tar');
    expect(Buffer.from(await res.arrayBuffer()).equals(archive)).toBe(true);
  });

  it('I148: a submission carries where its copy is', async () => {
    const sub = await submissionWithCopy('passed');
    const res = await api('GET', `/submissions/${sub.id}`);
    expect(res.body.sources).toEqual({
      sha256: sha,
      page: `http://test.local/submissions/${sub.id}/source`,
      url: `http://test.local/api/v1/submissions/${sub.id}/source`,
    });
  });
});

describe('#148: a submission’s files', () => {
  it('I148: once it passed, everyone may read them', async () => {
    const s = await submissionWithCopy('passed');
    expect((await api('GET', `/submissions/${s.id}/source`)).status).toBe(200);
    const html = await subPage(s.id, { path: 'Main.lean' });
    expect(html).toContain('Files of the proof by @alice');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('taken on');
  });

  it('I148: undecided, only its submitter and admins may', async () => {
    const alice = await personWithToken('alice');
    const s = await submissionWithCopy('queued', alice.account.id);
    const bob = await personWithToken('bob');
    const admin = await personWithToken('root', ['read', 'admin']);
    expect((await api('GET', `/submissions/${s.id}/source`)).status).toBe(403);
    expect((await api('GET', `/submissions/${s.id}/source`, { token: bob.token })).body.error.code).toBe(
      'source_private',
    );
    expect((await api('GET', `/submissions/${s.id}/source`, { token: alice.token })).status).toBe(200);
    expect((await api('GET', `/submissions/${s.id}/source`, { token: admin.token })).status).toBe(200);

    const hidden = await subPage(s.id);
    expect(hidden).toContain('Until then only its submitter and admins can read them.');
    expect(hidden).not.toContain('Main.lean');
    viewer.current = { account: { id: alice.account.id }, isAdmin: false };
    expect(await subPage(s.id)).toContain('Main.lean');
  });
});

describe('#148: a fetch node’s browsable copy', () => {
  const ref = { repoUrl: 'https://github.com/example/copy', commit: 'c'.repeat(40) };
  let deps: Deps;
  let token: string;
  let stored: Record<string, number>;
  const post = (p: string, auth: string, body: unknown = {}) =>
    handle(
      new Request(`https://verify.test${p}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${auth}` },
        body: JSON.stringify(body),
      }),
      deps,
    );
  const fetched = { kind: 'fetched', sha256: 'a'.repeat(64), bundleSha256: 'b'.repeat(64), bytes: 10, keptFile: null };
  const take = (report: unknown) => {
    setSnapshotter(
      queueSnapshotter({
        db: () => db,
        waitMs: 9_000,
        everyMs: 3_000,
        sleep: async () => {
          const res = await post('/v1/fetches', token);
          if (res.status !== 200) return;
          const l = FetchLease.parse(await res.json());
          const upload = await post(`/v1/fetches/${l.fetchId}/upload`, l.token, {
            leaseNo: l.leaseNo,
            of: 'sources',
            file: { sha256: 'd'.repeat(64), bytes: 1234 },
          });
          expect(((await upload.json()) as { url: string }).url).toContain(`/snapshots/${'d'.repeat(64)}.files.tar`);
          await post(`/v1/fetches/${l.fetchId}/report`, l.token, { leaseNo: l.leaseNo, report });
        },
      }),
    );
  };

  beforeEach(async () => {
    stored = {};
    const store = { endpoint: 'https://acct.r2.example', bucket: 'b', accessKeyId: 'AK', secretAccessKey: 'SK' };
    const send = (async (url: string) => {
      const key = new URL(url).pathname.replace(/^\/b\//, '');
      return key in stored
        ? new Response(null, { headers: { 'content-length': String(stored[key]) } })
        : new Response(null, { status: 404 });
    }) as unknown as typeof fetch;
    deps = { db, secret: 's'.repeat(40), store, now: () => new Date(), send };
    token = await registerNode(
      db,
      'fetch-1',
      new Date(Date.now() + 1e7),
      { cpus: 2, memoryMb: 1000, diskMb: 1000 },
      'fetch',
    );
  });

  async function create() {
    const verifier = await makeVerifier();
    const creator = await makeTrader('creator');
    const { challenge } = await createChallenge(
      {
        title: 'Copy',
        verifierId: verifier.id,
        locator: { git: ref, params: { module: 'Challenges', theorem: 'Challenges.collatz' } },
        createdBy: creator.id,
      },
      db,
    );
    return challenge;
  }

  it('I148: comes through to the challenge when the node stored it', async () => {
    stored[`snapshots/${'b'.repeat(64)}.bundle`] = 10;
    stored[`snapshots/${'d'.repeat(64)}.files.tar`] = 1234;
    take({ ...fetched, sources: { sha256: 'd'.repeat(64), bytes: 1234 } });
    expect((await create()).sourcesSha256).toBe('d'.repeat(64));
  });

  it('I148: is left out when it isn’t stored, and the fetch still counts', async () => {
    stored[`snapshots/${'b'.repeat(64)}.bundle`] = 10;
    take({ ...fetched, sources: { sha256: 'd'.repeat(64), bytes: 1234 } });
    const c = await create();
    expect(c.bundleSha256).toBe('b'.repeat(64));
    expect(c.sourcesSha256).toBeNull();
  });

  it('I148: is absent from an old node’s report, which is still taken', async () => {
    stored[`snapshots/${'b'.repeat(64)}.bundle`] = 10;
    take(fetched);
    expect((await create()).sourcesSha256).toBeNull();
  });
});
