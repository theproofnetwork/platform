import { eq } from 'drizzle-orm';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { jobs, nodes, runs } from '@/db/verify-schema';
import { lease } from '@/server/compute/queue';
import { subjectOf } from '@/server/compute/submission';
import { copySubmission } from '@/server/submissions';
import SubmissionPage from '@/app/submissions/[id]/page';
import { api, personWithToken } from './api-client';
import { decide } from '../../scripts/stand-in';
import { closePool, db, makeChallenge, makeVerifier, resetDatabase } from './helpers';
import { fakeSnapshotter, setSnapshotter, SnapshotError } from '@/server/snapshots';

// The page reloads itself while a submission is pending; outside Next there is no router to do it with.
vi.mock('next/navigation', async (actual) => ({
  ...(await actual<typeof import('next/navigation')>()),
  useRouter: () => ({ refresh() {} }),
}));

// Only passed submissions are public (#144): the page is read as the submitter.
const as = vi.hoisted(() => ({ viewer: null as { account: { id: string }; isAdmin: boolean } | null }));
vi.mock('next/headers', () => ({ headers: async () => new Headers() }));
vi.mock('@/server/auth', async (actual) => ({
  ...(await actual<typeof import('@/server/auth')>()),
  viewerFromHeaders: async () => as.viewer,
}));

/**
 * Issue #120: one run of the verifier's `verify` entry point decides a
 * submission, and a submission whose run waits or runs is `queued`. Its page
 * says what the API says, not the `verifying` that is no longer used.
 */

beforeEach(async () => {
  await resetDatabase();
}, 60_000);

afterAll(async () => {
  await closePool();
});

const IN_30_DAYS = () => new Date(Date.now() + 30 * 86_400_000).toISOString();

/** The submitter's token: a pending submission is theirs alone to see (#144). */
let submitter = '';

async function submitted() {
  const alice = await personWithToken('alice');
  const bob = await personWithToken('bob');
  as.viewer = { account: bob.account, isAdmin: false };
  submitter = bob.token;
  await makeVerifier('lean');
  const challenge = await makeChallenge('one-run');
  const m = await api('POST', '/markets', {
    token: alice.token,
    body: { challenge: challenge.slug, verifier: 'lean', dueAt: IN_30_DAYS() },
  });
  expect(m.status).toBe(201);
  const sub = await api('POST', `/markets/${m.body.id}/submissions`, {
    token: bob.token,
    body: {
      locator: {
        git: { repoUrl: 'https://github.com/example/solution', commit: 'b'.repeat(40) },
        params: { module: 'Solution' },
      },
    },
  });
  expect([sub.status, sub.body.status]).toEqual([201, 'snapshotting']);
  // Copied now, as the minute's `finishSnapshots` would (#144).
  return (await copySubmission(sub.body.id)) as { id: string; status: string };
}

async function page(id: string): Promise<string> {
  const element = await SubmissionPage({ params: Promise.resolve({ id }), searchParams: Promise.resolve({}) });
  return renderToStaticMarkup(element);
}

/** The status cell of the page: the bold word after "Status". */
const shownStatus = (html: string) => /Status<\/[^>]+>.*?<b[^>]*>([^<]*)<\/b>/s.exec(html)?.[1];

describe('a submission’s status (issue #120)', () => {
  it('I120: one submission has one `verify` run', async () => {
    const sub = await submitted();
    const made = await db
      .select()
      .from(runs)
      .where(eq(runs.subject, subjectOf(sub.id)));
    expect(made.map((r) => r.entrypoint)).toEqual(['verify']);
  });

  it('I120: a queued submission’s page shows `queued`, as the API does, never `verifying`', async () => {
    const sub = await submitted();
    expect(sub.status).toBe('queued');
    const [run] = await db
      .select()
      .from(runs)
      .where(eq(runs.subject, subjectOf(sub.id)));
    expect((await db.select().from(jobs).where(eq(jobs.runId, run.id))).map((j) => j.status)).not.toContain('leased');

    const html = await page(sub.id);
    expect(shownStatus(html)).toBe('queued');
    expect(html).toContain('Its run waits for a machine, or is being verified. One run of the verifier decides it');
    expect(html).not.toMatch(/verifying/i);
  });

  // M1ngXU's review of #147: a 201 is `snapshotting` too, while the repository is copied.
  it('I120: a submission whose copy takes long is stored with 201 as `snapshotting`, with no run yet', async () => {
    setSnapshotter({
      take: async () => {
        throw new SnapshotError('snapshots_busy', 'wait');
      },
    });
    try {
      const sub = await submitted();
      expect(sub.status).toBe('snapshotting');
      expect(
        await db
          .select()
          .from(runs)
          .where(eq(runs.subject, subjectOf(sub.id))),
      ).toEqual([]);
      expect((await api('GET', `/submissions/${sub.id}`, { token: submitter })).body.status).toBe('snapshotting');
      const html = await page(sub.id);
      expect(html).toContain('Its repository is being copied.');
      expect(html).not.toMatch(/verifying/i);
    } finally {
      setSnapshotter(fakeSnapshotter());
    }
  });

  it('I120: while its run is on a machine, the API and the page still say `queued`', async () => {
    const sub = await submitted();
    await db.insert(nodes).values({
      id: 'node-1',
      tokenSha256: 'node-1',
      expiresAt: new Date(Date.UTC(2100, 0)),
      cpus: 64,
      memoryMb: 1_000_000,
      diskMb: 10_000_000,
    });
    const leased = await lease(db, 'node-1');
    expect(leased?.run.subject).toBe(subjectOf(sub.id));

    expect((await api('GET', `/submissions/${sub.id}`, { token: submitter })).body.status).toBe('queued');
    const html = await page(sub.id);
    expect(shownStatus(html)).toBe('queued');
    expect(html).not.toMatch(/verifying/i);
  });
});

describe('why a run failed (#313)', () => {
  it('F-313-AC6: the page shows the end of a failed step’s log apart from the words, as plain text', async () => {
    const sub = await submitted();
    const tail = ['no module Proofs.Main', '<script>alert(1)</script> **bold** [link](https://evil.example)'].join(
      '\n',
    );
    await decide(db, sub.id, {
      verdict: 'couldnt_finish',
      reason: 'verifier_error',
      message: `Step "plan" failed. The end of its log:\n${tail}`,
    });
    const html = await page(sub.id);
    expect(html).toContain('<span class="block text-ink">Step &quot;plan&quot; failed. The end of its log:</span>');
    const block = /<pre[^>]*>([\s\S]*?)<\/pre>/.exec(html)?.[1];
    expect(block).toBe(
      'no module Proofs.Main\n&lt;script&gt;alert(1)&lt;/script&gt; **bold** [link](https://evil.example)',
    );
    expect(html).not.toContain('<script>alert');
    expect(html).not.toContain('href="https://evil.example');
  });

  it('F-313-AC6: shows a message of one line as before, without a block', async () => {
    const sub = await submitted();
    await decide(db, sub.id, { verdict: 'couldnt_finish', reason: 'verifier_error', message: 'Step "plan" failed.' });
    const html = await page(sub.id);
    expect(html).toContain('Step &quot;plan&quot; failed.');
    expect(html).not.toContain('<pre');
  });
});
