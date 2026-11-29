import type { Metadata } from 'next';
import { headers } from 'next/headers';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import type { MarketJson } from '@/components/market-types';
import { ShareDialog } from '@/components/ShareDialog';
import { Button, Fine, KeyValue, Panel } from '@/components/ui';
import { clock, day } from '@/lib/format';
import { submitPath, userPath } from '@/lib/paths';
import {
  countsFor,
  isPending,
  isPlainHttps,
  repoName,
  STATUS_LABEL,
  STATUS_TEXT,
  statusClass,
  type SubmissionJson,
} from '@/lib/submissions';
import { toWire } from '@/server/api/http';
import { viewerFromHeaders } from '@/server/auth';
import { findSubmission, marketsOnPair, readerOf } from '@/server/views';
import { MarketContract } from '@/app/problems/[slug]/MarketContract';
import { RefreshWhile } from './RefreshWhile';

export const dynamic = 'force-dynamic';

type Props = {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

/** The submission, or null when there is none or the viewer may not see it (issue #144): both are a 404. */
async function find(params: Props['params']) {
  const viewer = await viewerFromHeaders(await headers());
  const view = await findSubmission((await params).id.toLowerCase(), readerOf(viewer));
  return view && (toWire(view) as SubmissionJson);
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const s = await find(params);
  if (!s) return {};
  const [market] = await marketsOnPair(s);
  const title = `A proof by @${s.submitter}${market ? ` for P${market.problem.number}` : ''} · qedmarket`;
  const description = `${STATUS_LABEL[s.status]}: ${repoName(s.locator.git.repoUrl)} at ${s.locator.git.commit.slice(0, 7)}`;
  return { title, openGraph: { type: 'article', siteName: 'qedmarket', url: s.url, title, description } };
}

/**
 * A submission's own page, its permalink (issue #68): what was submitted, by
 * whom and when, its status or verdict, and the markets it counts for.
 * `GET /api/v1/submissions/{id}` is the same, and its evidence is linked.
 * Reloads itself while the submission waits for a verdict. Until it passes,
 * only its submitter and admins see it; to anyone else it is not found.
 */
export default async function SubmissionPage({ params, searchParams }: Props) {
  const s = await find(params);
  if (!s) notFound();
  const again = (await searchParams).again === '1';
  const markets = toWire(await marketsOnPair(s)) as MarketJson[];
  const counted = countsFor(s, markets);
  const problem = markets[0]?.problem ?? null;
  const git = s.locator.git;
  const pending = isPending(s.status);
  const params_ = Object.entries(s.locator.params);

  return (
    <main className="mx-auto max-w-[560px]">
      {pending && <RefreshWhile ms={10_000} />}
      <p className="mt-2 text-center font-sans text-[13px] text-muted">A proof submitted for</p>
      <h1 className="mt-1 mb-6 text-center text-2xl font-normal">
        {problem ? (
          <Link href={problem.url} className="hover:underline">
            {problem.title}
          </Link>
        ) : (
          'a challenge'
        )}
      </h1>
      {again && (
        <p role="status" className="mb-3 text-center text-[13px] text-muted">
          This commit was submitted before: here is that submission.
        </p>
      )}
      <Panel>
        <KeyValue label="Status">
          <b className={statusClass(s.status)}>{STATUS_LABEL[s.status]}</b>
        </KeyValue>
        <p className="mt-1 mb-2 text-[13px] text-muted">
          {STATUS_TEXT[s.status]}
          {s.status !== 'passed' && (
            <span className="block">Private: only its submitter and the admins see it, unless it passes.</span>
          )}
          {s.message && !pending && <span className="block text-ink">{s.message}</span>}
        </p>
        {s.reason && (
          <KeyValue label="Reason">
            <span className="font-mono text-[13px]">{s.reason}</span>
          </KeyValue>
        )}
        <KeyValue label="By">
          <Link href={userPath(s.submitter)} className="underline">
            @{s.submitter}
          </Link>
        </KeyValue>
        <KeyValue label="Submitted (UTC)">
          <time dateTime={s.createdAt}>
            {day(s.createdAt)} {clock(s.createdAt)}
          </time>
        </KeyValue>
        {s.decidedAt && (
          <KeyValue label="Decided (UTC)">
            <time dateTime={s.decidedAt}>
              {day(s.decidedAt)} {clock(s.decidedAt)}
            </time>
          </KeyValue>
        )}
        <KeyValue label="Repository">
          <Ext href={git.repoUrl}>{repoName(git.repoUrl)}</Ext>
        </KeyValue>
        <KeyValue label="Commit">
          <Ext href={`${git.repoUrl}/commit/${git.commit}`} mono>
            {git.commit.slice(0, 12)}
          </Ext>
        </KeyValue>
        {params_.map(([k, v]) => (
          <KeyValue key={k} label={k}>
            <span className="font-mono text-[13px] break-all">{typeof v === 'string' ? v : JSON.stringify(v)}</span>
          </KeyValue>
        ))}
        {s.sourceUrl && isPlainHttps(s.sourceUrl) && (
          <KeyValue label="Proof">
            <Ext href={s.sourceUrl}>the file at this commit</Ext>
          </KeyValue>
        )}
        {s.snapshot && (
          <KeyValue label="Snapshot sha256">
            <span className="font-mono text-[12px] break-all" title={s.snapshot.sha256}>
              {s.snapshot.sha256.slice(0, 16)}…
            </span>
          </KeyValue>
        )}
      </Panel>

      <div className="mt-6 font-sans text-sm">
        <h2 className="mb-1 text-xs font-semibold tracking-wide text-muted uppercase">Counts for</h2>
        {counted.length === 0 ? (
          <p className="text-muted">No market: every market on this challenge was due before it was made.</p>
        ) : (
          <ul className="space-y-0.5">
            {counted.map((m) => (
              <li key={m.id} className="flex justify-between gap-3">
                <Link href={m.url} className="hover:underline">
                  {m.question}
                </Link>
                <span className="shrink-0 text-muted">
                  {m.status === 'resolved' && m.resolvedOutcome
                    ? `${m.resolvedOutcome.toUpperCase()}${m.solution?.submissionId === s.id ? ' by this proof' : ''}`
                    : m.status}
                  {' · '}
                  <span className="text-xs text-faint">
                    <MarketContract market={m} />
                  </span>
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>

      <Fine className="mt-4">
        As JSON:{' '}
        <a href={`/api/v1/submissions/${s.id}`} className="underline">
          GET /api/v1/submissions/{s.id.slice(0, 8)}…
        </a>
        {s.evidenceUrl && (
          <>
            {' · '}
            <a href={`/api/v1/submissions/${s.id}/evidence`} className="underline">
              the verdict’s evidence
            </a>{' '}
            (logs and hashes of the run)
          </>
        )}
      </Fine>
      <nav className="mt-4 flex flex-wrap justify-center gap-x-6 gap-y-1 font-serif text-sm">
        <ShareDialog url={s.url} text={`A proof by @${s.submitter}`} title="Share this submission" />
        {problem && (
          <Button asChild variant="quiet">
            <Link href={submitPath(problem)}>all submissions on this problem →</Link>
          </Button>
        )}
      </nav>
    </main>
  );
}

/** A link off the site; hrefs come from the submission's checked locator (https GitHub URLs). */
function Ext({ href, mono = false, children }: { href: string; mono?: boolean; children: React.ReactNode }) {
  const body = <span className={mono ? 'font-mono text-[13px]' : 'break-all'}>{children}</span>;
  return isPlainHttps(href) ? (
    <a href={href} target="_blank" rel="noopener noreferrer" className="underline">
      {body}
    </a>
  ) : (
    body
  );
}
