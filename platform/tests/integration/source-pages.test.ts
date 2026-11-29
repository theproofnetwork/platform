/**
 * #148: the file explorer of the platform's saved copy, `/problems/<number>/source/<path>` and
 * `/submissions/<id>/source/<path>`, and `GET …/source`: a plain directory index readable after the GitHub
 * repository is gone (nothing is fetched), plain text only, hostile names and contents escaped, `..` and other odd
 * paths refused, binary and large files listed but not shown, the module file alone when only it was kept, and an
 * undecided submission's files only for its submitter and admins. And a fetch node's copy reaching the challenge.
 */
import { createHash } from 'node:crypto';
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
  redirect: (to: string) => {
    throw new Error(`redirect ${to}`);
  },
}));
const viewer = vi.hoisted(() => ({ current: null as null | { account: { id: string }; isAdmin: boolean } }));
vi.mock('next/headers', () => ({ headers: async () => new Headers() }));
vi.mock('@/server/auth', async (original) => ({
  ...(await original<typeof import('@/server/auth')>()),
  viewerFromHeaders: async () => viewer.current,
}));

import ProblemSourcePage from '@/app/problems/[slug]/source/[[...path]]/page';
import SubmissionSourcePage from '@/app/submissions/[id]/source/[[...path]]/page';
import ChallengeSourceRedirect from '@/app/challenges/[id]/source/page';
import * as challengeFile from '@/app/api/v1/challenges/[id]/source/file/route';
import * as challengeArchive from '@/app/api/v1/challenges/[id]/source/archive/route';
import { challenges, markets, problems, submissions, type Submission } from '@/db/schema';
import { FetchLease } from '@/lib/contract';
import { createChallenge } from '@/server/challenges';
import { setSnapshotter } from '@/server/snapshots';
import { queueSnapshotter } from '@/server/snapshots/queue';
import { buildArchive, type TreeFile } from '@/server/snapshots/source-archive';
import { dirStore } from '@/server/snapshots/store';
import { setSourcesReader } from '@/server/sources';
import { handle, registerNode, type Deps } from '@/verify-worker/app';
import { api, personWithToken } from './api-client';
import { closePool, db, makeMarket, makeTrader, makeVerifier, resetDatabase } from './helpers';

const MODULE = 'namespace Challenges\n\n/-- Collatz. -/\ntheorem collatz : True := trivial\n\nend Challenges\n';
const HOSTILE = '<script>alert(1)</script>\n</pre><img src=x onerror=alert(2)>\nlet ‮evil = 1\n';
const NAME = 'Evil<img src=x onerror=alert(3)>.lean';
const file = (p: string, content: string | Buffer, mode = '100644'): TreeFile => {
  const c = Buffer.from(content);
  return { mode, path: Buffer.from(p), size: c.length, content: c };
};
// In `git ls-tree` order.
const FILES: TreeFile[] = [
  file('Challenges.lean', MODULE),
  file('Main.lean', HOSTILE),
  file(`deep/${NAME}`, 'x\n'),
  file('deep/er/Inner.lean', 'inner\n'),
  file('logo.png', Buffer.from([0x89, 0x50, 0, 0])),
  { mode: '100644', path: Buffer.from('data.csv'), size: 5_000_000, content: null },
];

let dir: string;
let sha: string;
let archive: Buffer;
let fetched: string[] = [];
/** Every range read from the store. */
let reads: [number, number][] = [];

beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'pxs-store-'));
  const store = dirStore(dir);
  archive = buildArchive(FILES);
  sha = createHash('sha256').update(archive).digest('hex');
  const tmp = path.join(dir, 'a.tar');
  await writeFile(tmp, archive);
  await store.putSources(sha, tmp);
  setSourcesReader((s, start, end) => {
    reads.push([start, end]);
    return store.readSources(s, start, end);
  });
});
beforeEach(async () => {
  viewer.current = null;
  fetched = [];
  await resetDatabase();
  // GitHub is gone: anything fetched is recorded, and fails.
  vi.stubGlobal('fetch', async (url: string) => {
    fetched.push(String(url));
    throw new Error(`fetched ${url}`);
  });
}, 60_000);
afterEach(() => {
  vi.unstubAllGlobals();
});
afterAll(async () => {
  setSourcesReader(null);
  setSnapshotter(null);
  rmSync(dir, { recursive: true, force: true });
  await closePool();
});

/** A problem whose one market is on a challenge with this copy and this kept module file. */
async function problemWith(copy: string | null, source: string | null = null) {
  const creator = await makeTrader('creator');
  const m = await makeMarket(creator.id, 'collatz');
  const [c] = await db
    .update(challenges)
    .set({ sourcesSha256: copy, source })
    .where(eq(challenges.id, m.challenge.id))
    .returning();
  const [market] = await db.select().from(markets).where(eq(markets.challengeId, c.id));
  const [problem] = await db.select().from(problems).where(eq(problems.id, market.problemId));
  return { challenge: c, number: String(problem.number) };
}

const explorer = async (slug: string, segments?: string[], search: Record<string, string> = {}) =>
  renderToStaticMarkup(
    await ProblemSourcePage({
      params: Promise.resolve({ slug, path: segments }),
      searchParams: Promise.resolve(search),
    }),
  );

async function submissionWithCopy(status: Submission['status'], accountId?: string) {
  const { challenge: c } = await problemWith(sha);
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

const subExplorer = async (id: string, segments?: string[]) =>
  renderToStaticMarkup(await SubmissionSourcePage({ params: Promise.resolve({ id, path: segments }) }));

describe('#148: a problem’s file explorer', () => {
  it('I148: lists the copy’s root like a directory index: folders first, sizes, nothing fetched', async () => {
    const { number } = await problemWith(sha);
    const html = await explorer(number);
    expect(html).toContain('Index of <a class="hover:underline" href="/problems/');
    expect(html).toContain('>example/challenges@aaaaaaa</a>/');
    expect(html).toContain('qedmarket’s copy of <span class="font-mono">example/challenges@aaaaaaa</span>,');
    expect(html.indexOf('deep/</a>')).toBeLessThan(html.indexOf('Challenges.lean</a>'));
    expect(html).toContain(`href="/problems/${number}/source/deep"`);
    expect(html).toContain(`href="/problems/${number}/source/Main.lean"`);
    expect(html).toContain('logo.png <span class="font-sans text-xs">(binary, not kept)</span>');
    expect(html).toContain('data.csv <span class="font-sans text-xs">(larger than 1 MiB, not kept)</span>');
    expect(html).not.toContain('../');
    expect(html).toContain('download (.tar)');
    expect(html).toContain('original source ↗');
    expect(fetched).toEqual([]);
  });

  it('I148: lists a nested directory with a way up, and escapes hostile names in text and links', async () => {
    const { number } = await problemWith(sha);
    const html = await explorer(number, ['deep']);
    expect(html).toContain(`<a class="hover:underline" href="/problems/${number}/source">../</a>`);
    expect(html).toContain(`href="/problems/${number}/source/deep/er">er/</a>`);
    expect(html).toContain('Evil&lt;img src=x onerror=alert(3)&gt;.lean');
    expect(html).not.toMatch(/<img[^>]*onerror/);
    expect(html).toContain(`href="/problems/${number}/source/deep/Evil%3Cimg%20src%3Dx%20onerror%3Dalert(3)%3E.lean"`);
    const deeper = await explorer(number, ['deep', 'er']);
    expect(deeper).toContain(`<a class="hover:underline" href="/problems/${number}/source/deep">../</a>`);
    expect(deeper).toContain('Inner.lean');
  });

  it('I148: shows a file as escaped plain text with line numbers and a raw link', async () => {
    const { number, challenge } = await problemWith(sha);
    const html = await explorer(number, ['Main.lean']);
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('&lt;/pre&gt;&lt;img src=x onerror=alert(2)&gt;');
    expect(html).not.toContain('<script>');
    expect(html).not.toMatch(/<img[^>]*onerror/);
    // The bidirectional override is shown, not obeyed.
    expect(html).toContain('let ⟨U+202E⟩evil = 1');
    expect(html).not.toContain('‮');
    // The anchor of a line is on its number, an element with a box, kept clear of the top.
    expect(html).toMatch(
      /<span class="contents"><a id="L3" href="#L3" aria-hidden="true" tabindex="-1" class="scroll-mt-24 /,
    );
    expect(html).not.toMatch(/<span [^>]*id="L3"/);
    expect(html).toContain(
      `href="/api/v1/challenges/${challenge.id}/source/file?path=Main.lean" class="underline">raw</a>`,
    );
  });

  it('I148: reads the copy’s index once for a file: its header, the index, then the file', async () => {
    const { number } = await problemWith(sha);
    reads = [];
    await explorer(number, ['Main.lean']);
    expect(reads).toHaveLength(3);
  });

  it('I148: marks the theorem’s lines in the module file', async () => {
    const { number } = await problemWith(sha);
    const html = await explorer(number, ['Challenges.lean']);
    expect(html).toContain('<span class="contents" data-marked=""><a id="L3" href="#L3"');
    expect(html).toContain('<span class="contents" data-marked=""><a id="L4" href="#L4"');
    expect(html).not.toContain('<span class="contents" data-marked=""><a id="L1" href="#L1"');
  });

  it('I148: refuses `..`, empty, encoded-slash and malformed segments, and paths that aren’t there (404)', async () => {
    const { number } = await problemWith(sha);
    for (const bad of [
      ['..'],
      ['deep', '..', '..'],
      ['%2E%2E'],
      ['a%2Fb'],
      ['deep%2F..'],
      [''],
      ['.'],
      ['%'],
      ['nope'],
    ])
      await expect(explorer(number, bad), bad.join('/')).rejects.toThrow('not found');
    await expect(explorer(number, ['Main.lean', 'x'])).rejects.toThrow('not found');
  });

  it('I148: a file the copy doesn’t keep is named, not shown', async () => {
    const { number } = await problemWith(sha);
    expect(await explorer(number, ['logo.png'])).toContain('This file isn’t kept in the saved copy: binary.');
  });

  it('I148: with only the kept module file, lists that one and says so', async () => {
    const { number } = await problemWith(null, MODULE);
    const root = await explorer(number);
    expect(root).toContain('Only the module file is stored for this copy so far.');
    expect(root).toContain(`href="/problems/${number}/source/Challenges.lean"`);
    expect(root.match(/<tr>/g)?.length).toBe(2);
    const html = await explorer(number, ['Challenges.lean']);
    expect(html).toContain('theorem collatz : True := trivial');
    expect(html).toContain('<span class="contents" data-marked=""><a id="L4" href="#L4"');
    await expect(explorer(number, ['Main.lean'])).rejects.toThrow('not found');
  });

  it('I148: with nothing stored (no copy, no kept file), says so at the root and fetches nothing', async () => {
    const { number } = await problemWith(null, null);
    const html = await explorer(number);
    expect(html).toContain('Nothing of this repository is stored here yet.');
    expect(html).toContain('original source ↗');
    expect(html).not.toContain('<table');
    await expect(explorer(number, ['Challenges.lean'])).rejects.toThrow('not found');
    expect(fetched).toEqual([]);
  });

  it('I148: says when the kept module file was cut at 512 KiB', async () => {
    const { number } = await problemWith(null, `${MODULE}${'-- x\n'.repeat(110_000)}`);
    expect(await explorer(number)).toContain('Only the module file is stored for this copy so far, cut at 512 KiB.');
  });

  it('I148: a challenge’s explorer by id redirects to its problem’s', async () => {
    const { number, challenge } = await problemWith(sha);
    await expect(ChallengeSourceRedirect({ params: Promise.resolve({ id: challenge.id }) })).rejects.toThrow(
      `redirect /problems/${number}/source`,
    );
  });
});

describe('#148: GET …/source', () => {
  it('I148: lists the files, and a file is its exact bytes as plain text to save', async () => {
    const { challenge: c } = await problemWith(sha);
    const listing = await api('GET', `/challenges/${c.id}/source`);
    expect(listing.status).toBe(200);
    expect(listing.body.stored).toBe('archive');
    expect(listing.body.files.map((f: { path: string; shown: boolean }) => [f.path, f.shown])).toEqual([
      ['Challenges.lean', true],
      ['Main.lean', true],
      [`deep/${NAME}`, true],
      ['deep/er/Inner.lean', true],
      ['logo.png', false],
      ['data.csv', false],
    ]);
    const get = (p: string) =>
      challengeFile.GET(
        new Request(`http://test.local/api/v1/challenges/${c.id}/source/file?${new URLSearchParams({ path: p })}`),
        { params: Promise.resolve({ id: c.id }) },
      );
    const res = await get('Main.lean');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(HOSTILE);
    expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('content-security-policy')).toContain('sandbox');
    expect(res.headers.get('content-disposition')).toBe(`attachment; filename="Main.lean"; filename*=UTF-8''Main.lean`);
    expect((await get(`deep/${NAME}`)).headers.get('content-disposition')).toMatch(
      /^attachment; filename="Evil_img_src_x_onerror_alert_3__.lean"; filename\*=UTF-8''Evil%3Cimg/,
    );
    expect((await get('logo.png')).status).toBe(404);
    expect((await get('../etc/passwd')).status).toBe(404);
  });

  it('I148: serves the kept module file when only it is stored', async () => {
    const { challenge: c } = await problemWith(null, MODULE);
    const listing = await api('GET', `/challenges/${c.id}/source`);
    expect(listing.body).toMatchObject({ stored: 'module', moduleCut: false, archiveUrl: null });
    expect(listing.body.files).toHaveLength(1);
    const res = await challengeFile.GET(
      new Request(`http://test.local/api/v1/challenges/${c.id}/source/file?path=Challenges.lean`),
      { params: Promise.resolve({ id: c.id }) },
    );
    expect(await res.text()).toBe(MODULE);
  });

  it('I148: the whole copy downloads as the tar it is', async () => {
    const { challenge: c } = await problemWith(sha);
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
    const html = await subExplorer(s.id, ['Main.lean']);
    expect(html).toContain('the submission by @alice');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('>alice/proof@fffffff</a>/');
    await expect(subExplorer(s.id, ['..'])).rejects.toThrow('not found');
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

    const hidden = await subExplorer(s.id);
    expect(hidden).toContain('Until then only its submitter and admins can read them.');
    expect(hidden).not.toContain('Main.lean');
    viewer.current = { account: { id: alice.account.id }, isAdmin: false };
    expect(await subExplorer(s.id)).toContain('Main.lean');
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
