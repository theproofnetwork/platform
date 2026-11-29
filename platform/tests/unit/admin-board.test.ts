import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AdminBoard, bytes, usd, type AdminBoardData, type AdminBoardQuery } from '@/app/admin/AdminBoard';
import * as A from '@/server/api/admin-schemas';

/** The admin board's page (issue #81), from what the API returns. */

const AT = '2026-11-29T12:00:00.000Z';
const MIN_AGO = (m: number) => new Date(Date.parse(AT) - m * 60_000).toISOString();
const SUB = '11111111-2222-4333-8444-555555555555';
const RUN = '22222222-3333-4444-8555-666666666666';
const JOB = '33333333-4444-4555-8666-777777777777';

const snapshot = {
  kind: 'submission' as const,
  id: SUB,
  title: null,
  status: 'verifying',
  url: `http://test.local/submissions/${SUB}`,
  repoUrl: 'https://github.com/alice/proofs',
  commit: 'e'.repeat(40),
  treeSha256: '5'.repeat(64),
  bundleSha256: '6'.repeat(64),
  bytes: 1234,
  createdAt: MIN_AGO(5),
};

const data: AdminBoardData = {
  overview: A.AdminOverview.parse({
    at: AT,
    nodes: { active: 2, compute: 1, fetch: 1, benched: 0 },
    queue: {
      jobsQueued: 1,
      jobsLeased: 1,
      jobsRetrying: 0,
      runsRunning: 2,
      runsWaiting: 0,
      runsStalled: 0,
      runsDone: 3,
      sinceDays: 7,
    },
    archives: { count: 1, complete: 1, bytes: 25_000_000_000, limitBytes: 100_000_000_000 },
    storage: {
      challenges: { count: 0, bundles: 0, bytes: 0, unknownSize: 0, latest: [] },
      submissions: { count: 1, bundles: 1, bytes: 1234, unknownSize: 0, latest: [snapshot] },
      runFetches: { count: 2, bytes: 4_000_000 },
      fetches: { queued: 1, leased: 0, failed: 0 },
      images: { count: 1, done: 1, copying: 0, failed: 0, bytes: 2_000_000 },
    },
    health: {
      outbox: { open: 1, oldestOpenAt: MIN_AGO(3), stuck: 0, stuckAfterTries: 10, stuckEvents: [] },
      alarms: [
        {
          kind: 'retries_exhausted',
          event: 'run.stalled',
          at: MIN_AGO(30),
          runId: RUN,
          subject: { kind: 'submission', id: SUB, url: `http://test.local/submissions/${SUB}` },
        },
      ],
      waiting: [],
      budget: {
        month: '2026-11',
        spentMicro: '12345678',
        fetchMicro: '2000000',
        capMicro: '80000000',
        fetchCapMicro: '15000000',
        freeQuotaEndsAtMicro: '64000000',
        halfAlarmedAt: null,
      },
    },
  }),
  nodes: A.AdminNodeList.parse({
    items: [
      {
        id: 'compute-1',
        pool: 'compute',
        state: 'busy',
        benched: false,
        resources: { cpus: 2, memoryMb: 8192, diskMb: 50_000 },
        currentJob: { id: JOB, runId: RUN, group: 'build', leaseNo: 2, startedAt: MIN_AGO(4), paidUntil: AT },
        holds: { leasedJobs: 1, jobsDone: 7 },
        failures: 0,
        failedAt: null,
        lastSeenAt: MIN_AGO(1),
        startedAt: MIN_AGO(90),
        expiresAt: AT,
        revokedAt: null,
        endedAt: null,
        bundle: 'node-abc.tgz',
        instanceId: 'i-123',
      },
    ],
    nextCursor: 'Kzk5',
  }),
  jobs: A.AdminJobList.parse({
    items: [
      {
        id: JOB,
        status: 'leased',
        group: 'build',
        account: { id: SUB, handle: 'alice' },
        subject: { kind: 'submission', id: SUB, url: `http://test.local/submissions/${SUB}` },
        resources: { cpus: 2, memoryMb: 8192, diskMb: 50_000 },
        leaseNo: 2,
        failures: 1,
        lastFailure: 'lease_expired',
        failedOn: ['old-node'],
        nodeId: 'compute-1',
        retryAt: null,
        paidUntil: AT,
        quotaExhausted: false,
        archiveKey: 'k',
        chargedMicro: '8000',
        createdAt: MIN_AGO(10),
        startedAt: MIN_AGO(4),
        endedAt: null,
        run: {
          id: RUN,
          entrypoint: 'verify',
          status: 'running',
          outcome: { kind: 'running' },
          createdAt: MIN_AGO(10),
          endedAt: null,
        },
      },
    ],
    nextCursor: null,
  }),
  archives: A.AdminArchiveList.parse({
    items: [
      {
        key: 'archive-key-one-that-is-long',
        bytes: 25_000_000_000,
        complete: true,
        files: 3,
        runs: 4,
        growing: false,
        createdAt: MIN_AGO(600),
        usedAt: MIN_AGO(2),
        grownAt: MIN_AGO(60),
      },
    ],
    nextCursor: null,
  }),
  snapshots: A.AdminSnapshotList.parse({ items: [snapshot], nextCursor: null }),
  images: A.AdminImageList.parse({
    items: [
      {
        digest: '8'.repeat(64),
        name: 'ghcr.io/x/lean@sha256:8',
        status: 'failed',
        failures: 3,
        badCopies: 0,
        bytes: null,
        error: 'manifest unknown',
        leasedUntil: null,
        createdAt: MIN_AGO(20),
        endedAt: null,
      },
    ],
    nextCursor: null,
  }),
};

const query: AdminBoardQuery = { nodes: 'active', jobs: 'open', snapshots: 'submission', cursors: {} };
const render = (q = query) => renderToStaticMarkup(createElement(AdminBoard, { data, query: q }));

describe('the admin board page (issue #81)', () => {
  it('I81: renders every section with its data', () => {
    const html = render();
    for (const heading of ['Health', 'Nodes', 'Runs and jobs', 'Cache entries (archives)', 'Stored content']) {
      expect(html).toContain(heading);
    }
    // Nodes: pool, state, current job, last contact, age, what it holds.
    expect(html).toContain('compute-1');
    expect(html).toContain('build · lease 2');
    expect(html).toContain('1m ago');
    expect(html).toContain('>1h<');
    // Jobs: account, link, failure cause.
    expect(html).toContain('@alice');
    expect(html).toContain(`href="http://test.local/submissions/${SUB}"`);
    expect(html).toContain('lease_expired');
    // Archives against the limit.
    expect(html).toContain('25.0 GB of 100.0 GB (25.0%)');
    // Stored content and images.
    expect(html).toContain('github.com/alice/proofs');
    expect(html).toContain('eeeeeeeeee');
    expect(html).toContain('manifest unknown');
    // Health: alarms and the budget.
    expect(html).toContain('retries_exhausted');
    expect(html).toContain('$12.34 of $80.00');
  });

  it('issue #85 shows the markets waiting for a resubmission, with their alarm', () => {
    const MARKET = '44444444-5555-4666-8777-888888888888';
    const sub = { kind: 'submission' as const, id: SUB, url: `http://test.local/submissions/${SUB}` };
    const overview = A.AdminOverview.parse({
      ...data.overview,
      health: {
        ...data.overview.health,
        alarms: [{ kind: 'resubmit_hold', event: 'market.held', at: MIN_AGO(90), runId: null, subject: sub }],
        waiting: [
          {
            marketId: MARKET,
            url: 'http://test.local/problems/101',
            dueAt: MIN_AGO(24 * 60),
            submission: sub,
            since: MIN_AGO(90),
            until: '2026-12-01T10:30:00.000Z',
            notifiedAt: null,
          },
        ],
      },
    });
    const html = renderToStaticMarkup(createElement(AdminBoard, { data: { ...data, overview }, query }));
    expect(html).toContain('Markets waiting for a resubmission');
    expect(html).toContain('resubmit_hold');
    expect(html).toContain('href="http://test.local/problems/101"');
    expect(html).toContain('2026-12-01 10:30 UTC');
    expect(html).toContain('not yet');
    expect(render()).toContain('No unresolved market waits for a resubmission.');
  });

  it('I81: links to the next page of a list, keeping the others where they are', () => {
    const html = render({ ...query, cursors: { jobs: 'Kzc1' } });
    expect(html).toContain('href="/admin?nodesCursor=Kzk5&amp;jobsCursor=Kzc1"');
    // And to switch a list, which starts it from the top.
    expect(html).toContain('href="/admin?nodes=all&amp;jobsCursor=Kzc1"');
    expect(html).toContain('href="/admin?jobs=ended"');
    expect(html).toContain('href="/admin">First page');
  });

  it('I81: says so when a list is empty', () => {
    const empty = { ...data, jobs: { items: [], nextCursor: null }, nodes: { items: [], nextCursor: null } };
    const html = renderToStaticMarkup(createElement(AdminBoard, { data: empty, query }));
    expect(html).toContain('Nothing queued or running.');
    expect(html).toContain('No nodes.');
  });

  it('I81: formats sizes and real money', () => {
    expect(bytes(null)).toBe('–');
    expect(bytes(999)).toBe('999 B');
    expect(bytes(1_500_000)).toBe('1.5 MB');
    expect(usd('12345678')).toBe('$12.34');
    expect(usd('-50000')).toBe('−$0.05');
  });
});
