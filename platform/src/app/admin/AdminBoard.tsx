import Link from 'next/link';
import type { z } from 'zod';
import { Badge, EmptyState, Fine, SectionHeading, Table, TableBody, TableCaption, Td, Th } from '@/components/ui';
import { ago } from '@/lib/format';
import type * as A from '@/server/api/admin-schemas';

/**
 * The admin board (issue #81): what `GET /api/v1/admin/backend…` returns, in
 * tables. Pure: `page.tsx` reads the data, as the API does, and passes its wire
 * form, so a test can render it without a database.
 */

export interface AdminBoardData {
  overview: z.output<typeof A.AdminOverview>;
  nodes: z.output<typeof A.AdminNodeList>;
  jobs: z.output<typeof A.AdminJobList>;
  archives: z.output<typeof A.AdminArchiveList>;
  snapshots: z.output<typeof A.AdminSnapshotList>;
  images: z.output<typeof A.AdminImageList>;
}

/** What the page was asked for: which of each list, and where in it. */
export interface AdminBoardQuery {
  nodes: 'active' | 'all';
  jobs: 'open' | 'ended';
  snapshots: 'submission' | 'challenge';
  cursors: Partial<Record<(typeof LISTS)[number], string>>;
}

/** The lists that page, in the order of their cursors in a link. */
const LISTS = ['nodes', 'jobs', 'archives', 'snapshots', 'images'] as const;

const KB = 1000;
export function bytes(n: number | null): string {
  if (n === null) return '–';
  const units = ['B', 'kB', 'MB', 'GB', 'TB'];
  let v = n;
  let i = 0;
  while (v >= KB && i < units.length - 1) {
    v /= KB;
    i++;
  }
  return `${i === 0 ? v : v.toFixed(1)} ${units[i]}`;
}

/** Micro-dollars as dollars. */
export function usd(micro: string): string {
  const n = BigInt(micro);
  const cents = (n < 0n ? -n : n) / 10_000n;
  return `${n < 0n ? '−' : ''}$${cents / 100n}.${String(cents % 100n).padStart(2, '0')}`;
}

const short = (s: string, n = 12) => (s.length > n ? `${s.slice(0, n)}…` : s);

/** A time to the minute, in UTC. */
const utc = (iso: string) => `${new Date(iso).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

function when(iso: string | null, now: number): string {
  return iso ? `${ago(iso, now)} ago` : '–';
}

function href(q: AdminBoardQuery, change: Partial<Omit<AdminBoardQuery, 'cursors'>> & { cursor?: [string, string] }) {
  const next = { ...q, ...change };
  const params = new URLSearchParams();
  if (next.nodes !== 'active') params.set('nodes', next.nodes);
  if (next.jobs !== 'open') params.set('jobs', next.jobs);
  if (next.snapshots !== 'submission') params.set('snapshots', next.snapshots);
  // Changing what a list shows starts it from the top; the other lists stay where they were.
  const cursors = { ...q.cursors };
  for (const k of ['nodes', 'jobs', 'snapshots'] as const) if (change[k] !== undefined) delete cursors[k];
  if (change.cursor) cursors[change.cursor[0] as keyof typeof cursors] = change.cursor[1];
  for (const k of LISTS) if (cursors[k]) params.set(`${k}Cursor`, cursors[k]);
  const s = params.toString();
  return s ? `/admin?${s}` : '/admin';
}

function Choice({ active, to, children }: { active: boolean; to: string; children: React.ReactNode }) {
  return active ? (
    <span className="font-semibold text-ink">{children}</span>
  ) : (
    <Link href={to} className="text-muted hover:text-ink hover:underline">
      {children}
    </Link>
  );
}

function More({ q, list, cursor }: { q: AdminBoardQuery; list: string; cursor: string | null }) {
  return (
    <div className="mt-2 flex gap-4 font-sans text-sm">
      {q.cursors[list as keyof AdminBoardQuery['cursors']] && (
        <Link href={href({ ...q, cursors: { ...q.cursors, [list]: undefined } }, {})} className="hover:underline">
          First page
        </Link>
      )}
      {cursor && (
        <Link href={href(q, { cursor: [list, cursor] })} className="hover:underline">
          Next page
        </Link>
      )}
    </div>
  );
}

function Figures({ rows }: { rows: [string, React.ReactNode][] }) {
  return (
    <dl className="mt-3 grid grid-cols-[max-content_1fr] gap-x-6 gap-y-1 font-sans text-sm">
      {rows.map(([label, value]) => (
        <div key={label} className="contents">
          <dt className="text-muted">{label}</dt>
          <dd className="font-mono">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function SubjectLink({ subject }: { subject: z.output<typeof A.AdminSubject> | null }) {
  if (!subject) return <>–</>;
  const label = subject.kind === 'other' ? 'other' : `${subject.kind} ${short(subject.id ?? '', 8)}`;
  return subject.url ? (
    <a href={subject.url} className="hover:underline">
      {label}
    </a>
  ) : (
    <>{label}</>
  );
}

export function AdminBoard({ data, query: q }: { data: AdminBoardData; query: AdminBoardQuery }) {
  const { overview: o } = data;
  const now = new Date(o.at).getTime();
  const budget = o.health.budget;
  const archivePct = o.archives.limitBytes > 0 ? (100 * o.archives.bytes) / o.archives.limitBytes : 0;
  return (
    <main className="mx-auto max-w-6xl space-y-12">
      <div className="mt-2">
        <h1 className="text-[30px] leading-tight font-normal max-sm:text-2xl">Admin board</h1>
        <p className="text-[15px] text-subtle">
          What the verification backend is doing, as of {new Date(o.at).toISOString().slice(0, 19).replace('T', ' ')}{' '}
          UTC. The same is in <code>GET /api/v1/admin/backend</code>.
        </p>
      </div>

      <section aria-labelledby="health">
        <SectionHeading id="health" as="h2">
          Health
        </SectionHeading>
        <Figures
          rows={[
            ['Outbox, not handled', `${o.health.outbox.open}`],
            ['Oldest not handled', when(o.health.outbox.oldestOpenAt, now)],
            [`Stuck (${o.health.outbox.stuckAfterTries}+ tries)`, `${o.health.outbox.stuck}`],
            [
              `Budget ${budget.month}`,
              `${usd(budget.spentMicro)} of ${usd(budget.capMicro)} (fetching ${usd(budget.fetchMicro)} of ${usd(budget.fetchCapMicro)}; free quota ends at ${usd(budget.freeQuotaEndsAtMicro)})`,
            ],
            ['Half of the budget alarmed', budget.halfAlarmedAt ? when(budget.halfAlarmedAt, now) : 'no'],
          ]}
        />
        {o.health.outbox.stuckEvents.length > 0 && (
          <div className="overflow-x-auto">
            <Table>
              <TableCaption>
                <b>Stuck events.</b> Tried again every minute.
              </TableCaption>
              <thead>
                <tr>
                  <Th>Event</Th>
                  <Th>Kind</Th>
                  <Th>Run</Th>
                  <Th numeric>Tries</Th>
                  <Th>Since</Th>
                </tr>
              </thead>
              <TableBody>
                {o.health.outbox.stuckEvents.map((e) => (
                  <tr key={e.id}>
                    <Td>{e.id}</Td>
                    <Td>{e.kind}</Td>
                    <Td>{e.runId ? short(e.runId, 8) : '–'}</Td>
                    <Td numeric>{e.tries}</Td>
                    <Td>{when(e.createdAt, now)}</Td>
                  </tr>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
        <h3 className="mt-6 font-serif text-base">Recent alarms</h3>
        {o.health.alarms.length === 0 ? (
          <EmptyState className="py-3">No alarms in the last {o.queue.sinceDays} days.</EmptyState>
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <thead>
                <tr>
                  <Th>Alarm</Th>
                  <Th>When</Th>
                  <Th>About</Th>
                </tr>
              </thead>
              <TableBody>
                {o.health.alarms.map((a, i) => (
                  <tr key={`${a.event}-${a.at}-${i}`}>
                    <Td>{a.kind}</Td>
                    <Td>{when(a.at, now)}</Td>
                    <Td>
                      <SubjectLink subject={a.subject} />
                    </Td>
                  </tr>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
        <Fine>Alarms that aren’t recorded (a market that failed to settle) are only mailed and logged.</Fine>
        <h3 className="mt-6 font-serif text-base">Markets waiting for a resubmission</h3>
        {o.health.waiting.length === 0 ? (
          <EmptyState className="py-3">No unresolved market waits for a resubmission.</EmptyState>
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <TableCaption>
                Past the due date, a submission made in time couldn’t finish: the market doesn’t resolve NO until the
                wait ends.
              </TableCaption>
              <thead>
                <tr>
                  <Th>Market</Th>
                  <Th>Submission</Th>
                  <Th>Waiting since</Th>
                  <Th>Until</Th>
                  <Th>Admins told</Th>
                </tr>
              </thead>
              <TableBody>
                {o.health.waiting.map((w) => (
                  <tr key={w.marketId}>
                    <Td>
                      <a href={w.url} className="hover:underline">
                        market {short(w.marketId, 8)}
                      </a>
                    </Td>
                    <Td>
                      <SubjectLink subject={w.submission} />
                    </Td>
                    <Td>{when(w.since, now)}</Td>
                    <Td>{w.until ? utc(w.until) : 'no longer waiting'}</Td>
                    <Td>{w.notifiedAt ? when(w.notifiedAt, now) : 'not yet'}</Td>
                  </tr>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </section>

      <section aria-labelledby="nodes">
        <SectionHeading id="nodes" as="h2">
          Nodes
        </SectionHeading>
        <p className="font-sans text-sm text-subtle">
          {o.nodes.active} active: {o.nodes.compute} compute, {o.nodes.fetch} fetch, {o.nodes.benched} benched.{' '}
          <Choice active={q.nodes === 'active'} to={href(q, { nodes: 'active' })}>
            Active
          </Choice>{' '}
          ·{' '}
          <Choice active={q.nodes === 'all'} to={href(q, { nodes: 'all' })}>
            All
          </Choice>
        </p>
        {data.nodes.items.length === 0 ? (
          <EmptyState>No nodes.</EmptyState>
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <thead>
                <tr>
                  <Th>Node</Th>
                  <Th>Pool</Th>
                  <Th>State</Th>
                  <Th>Current job</Th>
                  <Th>Last contact</Th>
                  <Th>Age</Th>
                  <Th numeric>Leased</Th>
                  <Th numeric>Done</Th>
                  <Th numeric>Failures</Th>
                </tr>
              </thead>
              <TableBody>
                {data.nodes.items.map((n) => (
                  <tr key={n.id}>
                    <Td title={n.id}>{short(n.id, 20)}</Td>
                    <Td>{n.pool}</Td>
                    <Td>
                      {n.state}
                      {n.benched && n.state !== 'benched' && (
                        <Badge tone="down" className="ml-1">
                          benched
                        </Badge>
                      )}
                    </Td>
                    <Td>{n.currentJob ? `${n.currentJob.group} · lease ${n.currentJob.leaseNo}` : '–'}</Td>
                    <Td>{when(n.lastSeenAt, now)}</Td>
                    <Td>{n.startedAt ? ago(n.startedAt, now) : '–'}</Td>
                    <Td numeric>{n.holds.leasedJobs}</Td>
                    <Td numeric>{n.holds.jobsDone}</Td>
                    <Td numeric>{n.failures}</Td>
                  </tr>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
        <More q={q} list="nodes" cursor={data.nodes.nextCursor} />
      </section>

      <section aria-labelledby="jobs">
        <SectionHeading id="jobs" as="h2">
          Runs and jobs
        </SectionHeading>
        <p className="font-sans text-sm text-subtle">
          {o.queue.jobsQueued} queued ({o.queue.jobsRetrying} after a failure), {o.queue.jobsLeased} leased;{' '}
          {o.queue.runsRunning} runs running, {o.queue.runsWaiting} of them waiting for repositories. In the last{' '}
          {o.queue.sinceDays} days {o.queue.runsDone} runs ended and {o.queue.runsStalled} stalled.{' '}
          <Choice active={q.jobs === 'open'} to={href(q, { jobs: 'open' })}>
            Queued and active
          </Choice>{' '}
          ·{' '}
          <Choice active={q.jobs === 'ended'} to={href(q, { jobs: 'ended' })}>
            Recently ended
          </Choice>
        </p>
        {data.jobs.items.length === 0 ? (
          <EmptyState>{q.jobs === 'open' ? 'Nothing queued or running.' : 'Nothing ended recently.'}</EmptyState>
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <thead>
                <tr>
                  <Th>Status</Th>
                  <Th>Group</Th>
                  <Th>For</Th>
                  <Th>Account</Th>
                  <Th>Age</Th>
                  <Th numeric>Lease</Th>
                  <Th numeric>Failures</Th>
                  <Th>Last failure</Th>
                  <Th>Node</Th>
                  <Th>Outcome</Th>
                </tr>
              </thead>
              <TableBody>
                {data.jobs.items.map((j) => (
                  <tr key={j.id}>
                    <Td>{j.status}</Td>
                    <Td>{j.group}</Td>
                    <Td>
                      <SubjectLink subject={j.subject} />
                    </Td>
                    <Td>{j.account.handle ? `@${j.account.handle}` : short(j.account.id, 8)}</Td>
                    <Td>{ago(j.createdAt, now)}</Td>
                    <Td numeric>{j.leaseNo}</Td>
                    <Td numeric>{j.failures}</Td>
                    <Td>{j.lastFailure ?? '–'}</Td>
                    <Td>{j.nodeId ? short(j.nodeId, 16) : '–'}</Td>
                    <Td>
                      {j.run.outcome.kind === 'verdict'
                        ? `${j.run.outcome.verdict} (${j.run.outcome.reason})`
                        : j.run.outcome.kind}
                    </Td>
                  </tr>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
        <More q={q} list="jobs" cursor={data.jobs.nextCursor} />
      </section>

      <section aria-labelledby="archives">
        <SectionHeading id="archives" as="h2">
          Cache entries (archives)
        </SectionHeading>
        <p className="font-sans text-sm text-subtle">
          {o.archives.count} archives ({o.archives.complete} complete), {bytes(o.archives.bytes)} of{' '}
          {bytes(o.archives.limitBytes)} ({archivePct.toFixed(1)}%).
        </p>
        {data.archives.items.length === 0 ? (
          <EmptyState>No archives.</EmptyState>
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <thead>
                <tr>
                  <Th>Key</Th>
                  <Th numeric>Size</Th>
                  <Th>Created</Th>
                  <Th>Last used</Th>
                  <Th>Last grown</Th>
                  <Th numeric>Runs</Th>
                  <Th numeric>Files</Th>
                  <Th>State</Th>
                </tr>
              </thead>
              <TableBody>
                {data.archives.items.map((a) => (
                  <tr key={a.key}>
                    <Td title={a.key}>{short(a.key, 16)}</Td>
                    <Td numeric>{bytes(a.bytes)}</Td>
                    <Td>{when(a.createdAt, now)}</Td>
                    <Td>{when(a.usedAt, now)}</Td>
                    <Td>{when(a.grownAt, now)}</Td>
                    <Td numeric>{a.runs}</Td>
                    <Td numeric>{a.files}</Td>
                    <Td>{a.growing ? 'growing' : a.complete ? 'complete' : 'partial'}</Td>
                  </tr>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
        <More q={q} list="archives" cursor={data.archives.nextCursor} />
      </section>

      <section aria-labelledby="storage">
        <SectionHeading id="storage" as="h2">
          Stored content
        </SectionHeading>
        <Figures
          rows={[
            [
              'Challenge snapshots',
              `${o.storage.challenges.count} (${bytes(o.storage.challenges.bytes)}${o.storage.challenges.unknownSize ? `, ${o.storage.challenges.unknownSize} of unknown size` : ''})`,
            ],
            [
              'Submission snapshots',
              `${o.storage.submissions.count} (${bytes(o.storage.submissions.bytes)}${o.storage.submissions.unknownSize ? `, ${o.storage.submissions.unknownSize} of unknown size` : ''})`,
            ],
            ['Repositories for runs', `${o.storage.runFetches.count} (${bytes(o.storage.runFetches.bytes)})`],
            [
              'Copies being made',
              `${o.storage.fetches.queued} queued, ${o.storage.fetches.leased} leased, ${o.storage.fetches.failed} failed`,
            ],
            [
              'Images',
              `${o.storage.images.count}: ${o.storage.images.done} copied, ${o.storage.images.copying} copying, ${o.storage.images.failed} failed (${bytes(o.storage.images.bytes)})`,
            ],
          ]}
        />
        <p className="mt-5 font-sans text-sm text-subtle">
          <Choice active={q.snapshots === 'submission'} to={href(q, { snapshots: 'submission' })}>
            Submissions
          </Choice>{' '}
          ·{' '}
          <Choice active={q.snapshots === 'challenge'} to={href(q, { snapshots: 'challenge' })}>
            Challenges
          </Choice>
        </p>
        {data.snapshots.items.length === 0 ? (
          <EmptyState>No snapshots.</EmptyState>
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <thead>
                <tr>
                  <Th>{q.snapshots === 'challenge' ? 'Challenge' : 'Submission'}</Th>
                  <Th>Repository</Th>
                  <Th>Commit</Th>
                  <Th numeric>Size</Th>
                  <Th>Taken</Th>
                </tr>
              </thead>
              <TableBody>
                {data.snapshots.items.map((s) => (
                  <tr key={s.id}>
                    <Td>
                      {s.url ? (
                        <a href={s.url} className="hover:underline">
                          {s.title ?? short(s.id, 8)}
                        </a>
                      ) : (
                        (s.title ?? short(s.id, 8))
                      )}
                      {s.status && <span className="ml-1 text-muted">{s.status}</span>}
                    </Td>
                    <Td>{s.repoUrl.replace(/^https:\/\//, '')}</Td>
                    <Td title={s.commit}>{s.commit.slice(0, 10)}</Td>
                    <Td numeric>{bytes(s.bytes)}</Td>
                    <Td>{when(s.createdAt, now)}</Td>
                  </tr>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
        <More q={q} list="snapshots" cursor={data.snapshots.nextCursor} />

        <h3 className="mt-6 font-serif text-base">Images copied</h3>
        {data.images.items.length === 0 ? (
          <EmptyState className="py-3">No images.</EmptyState>
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <thead>
                <tr>
                  <Th>Image</Th>
                  <Th>State</Th>
                  <Th numeric>Size</Th>
                  <Th numeric>Failures</Th>
                  <Th numeric>Bad copies</Th>
                  <Th>Asked</Th>
                  <Th>Error</Th>
                </tr>
              </thead>
              <TableBody>
                {data.images.items.map((i) => (
                  <tr key={i.digest}>
                    <Td title={i.digest}>{i.name}</Td>
                    <Td>{i.status}</Td>
                    <Td numeric>{bytes(i.bytes)}</Td>
                    <Td numeric>{i.failures}</Td>
                    <Td numeric>{i.badCopies}</Td>
                    <Td>{when(i.createdAt, now)}</Td>
                    <Td className="whitespace-normal">{i.error ?? '–'}</Td>
                  </tr>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
        <More q={q} list="images" cursor={data.images.nextCursor} />
      </section>
    </main>
  );
}
