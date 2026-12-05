import type { Metadata } from 'next';
import { headers } from 'next/headers';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import type { MarketJson } from '@/components/market-types';
import { CopyNote, OriginalLink } from '@/components/OurCopy';
import { ShareDialog } from '@/components/ShareDialog';
import { Button, CodeBlock, Fine, KeyValue, Panel } from '@/components/ui';
import { clock, day } from '@/lib/format';
import { submitPath, userPath } from '@/lib/paths';
import { submissionSourcePath } from '@/lib/source-view';
import {
  countsFor,
  isExport,
  isPending,
  isPlainHttps,
  messageParts,
  repoName,
  HELD_TEXT,
  STATUS_LABEL,
  STATUS_TEXT,
  statusClass,
  type SubmissionJson,
} from '@/lib/submissions';
import { toWire } from '@/server/api/http';
import { viewerFromHeaders } from '@/server/auth';
import { findSubmission, marketsOnPair, readerOf } from '@/server/views';
import { MarketContract } from '@/app/problems/[slug]/MarketContract';
import { OperatorActions } from './OperatorActions';
import { RefreshWhile } from './RefreshWhile';
import { RunSteps } from './RunSteps';
import { TitleText } from '@/components/TitleText';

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
  const description = isExport(s.locator)
    ? `${STATUS_LABEL[s.status]}: an uploaded export, sha256 ${s.locator.export.sha256.slice(0, 12)}`
    : `${STATUS_LABEL[s.status]}: ${repoName(s.locator.git.repoUrl)} at ${s.locator.git.commit.slice(0, 7)}`;
  return { title, openGraph: { type: 'article', siteName: 'qedmarket', url: s.url, title, description } };
}

/**
 * A submission's own page, its permalink (issue #68): what was submitted, by
 * whom and when, its status or verdict, and the markets it counts for.
 * `GET /api/v1/submissions/{id}` is the same, and its evidence is linked.
 * Reloads itself while the submission waits for a verdict, and shows its
 * run's steps meanwhile (#301). Until it passes, only its submitter and
 * admins see it; to anyone else it is not found.
 */
export default async function SubmissionPage({ params, searchParams }: Props) {
  const s = await find(params);
  if (!s) notFound();
  const again = (await searchParams).again === '1';
  const markets = toWire(await marketsOnPair(s)) as MarketJson[];
  const counted = countsFor(s, markets);
  const problem = markets[0]?.problem ?? null;
  const uploaded = isExport(s.locator) ? s.locator : null;
  const git = isExport(s.locator) ? null : s.locator.git;
  const pending = isPending(s.status);
  // The end of a failed step's log comes on lines of its own (#313): plain text, in a block of its own.
  const message = s.message && !pending ? messageParts(s.message) : null;
  const params_ = Object.entries(s.locator.params ?? {});
  // Admins can move a stalled submission on (issue #109).
  const operator = s.status === 'stalled' && (await viewerFromHeaders(await headers()))?.isAdmin === true;

  return (
    <main>
      {pending && !operator && <RefreshWhile ms={10_000} />}
      <p className="mt-2 text-center font-sans text-[13px] text-muted">A proof submitted for</p>
      <h1 className="mt-1 mb-6 text-center text-2xl font-normal">
        {problem ? (
          <Link href={problem.url} className="hover:underline">
            <TitleText title={problem.title} />
          </Link>
        ) : (
          'a challenge'
        )}
      </h1>
      {again && (
        <p role="status" className="mb-3 text-center text-[13px] text-muted">
          {uploaded ? 'This export' : 'This commit'} was submitted before: here is that submission.
        </p>
      )}
      <Panel>
        <KeyValue label="Status">
          <b className={statusClass(s.status)}>{STATUS_LABEL[s.status]}</b>
        </KeyValue>
        <p className="mt-1 mb-2 text-[13px] text-muted">
          {s.held ? HELD_TEXT : STATUS_TEXT[s.status]}
          {s.status !== 'passed' && (
            <span className="block">Private: only its submitter and the admins see it, unless it passes.</span>
          )}
          {message && <span className="block text-ink">{message.words}</span>}
        </p>
        {message?.log && (
          <CodeBlock wrap className="mb-2 max-h-80 overflow-y-auto" aria-label="The end of the failed step’s log">
            {message.log}
          </CodeBlock>
        )}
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
        {git && (
          <>
            <KeyValue label="Repository">
              <span className="text-right">
                {repoName(git.repoUrl)} <OriginalLink href={git.repoUrl} className="text-xs" />
              </span>
            </KeyValue>
            <KeyValue label="Commit">
              <span className="text-right">
                <span className="font-mono text-[13px]">{git.commit.slice(0, 12)}</span>{' '}
                <OriginalLink href={`${git.repoUrl}/commit/${git.commit}`} className="text-xs" />
              </span>
            </KeyValue>
          </>
        )}
        {uploaded && (
          <>
            <KeyValue label="Export sha256">
              <span className="font-mono text-[12px] break-all">{uploaded.export.sha256}</span>
            </KeyValue>
            <KeyValue label="Export size">
              <span className="font-mono text-[13px]">{uploaded.export.bytes.toLocaleString('en')} bytes</span>
            </KeyValue>
            <KeyValue label="Source (unverified)">
              {uploaded.source && isPlainHttps(uploaded.source) ? (
                <span>
                  {uploaded.source.replace(/^https:\/\//, '').slice(0, 60)}{' '}
                  <OriginalLink href={uploaded.source} className="text-xs" />
                  <span className="block text-[12px] text-muted">
                    The submitter’s word: nothing ties this source to the export that was judged.
                  </span>
                </span>
              ) : (
                <span className="text-muted">none given</span>
              )}
            </KeyValue>
          </>
        )}
        {s.methodLabel && (
          <KeyValue label="Submission method">
            <span className="text-xs">{s.methodLabel}</span>
          </KeyValue>
        )}
        {params_.map(([k, v]) => (
          <KeyValue key={k} label={k}>
            <span className="font-mono text-[13px] break-all">{typeof v === 'string' ? v : JSON.stringify(v)}</span>
          </KeyValue>
        ))}
        {s.sources && (
          <KeyValue label="Files">
            <Link href={submissionSourcePath(s.id)} className="underline">
              saved copy
            </Link>
          </KeyValue>
        )}
        {git && s.sourceUrl && isPlainHttps(s.sourceUrl) && (
          <KeyValue label="Proof file">
            <span className="text-right">
              {s.sources && proofPath(s.sourceUrl, git.commit) && (
                <>
                  <Link href={submissionSourcePath(s.id, proofPath(s.sourceUrl, git.commit)!)} className="underline">
                    saved copy
                  </Link>
                  {' · '}
                </>
              )}
              <OriginalLink href={s.sourceUrl} />
            </span>
          </KeyValue>
        )}
        <KeyValue label="Our copy">
          <span className="text-right">
            {uploaded
              ? 'the file, for a few days; then only its sha256'
              : s.snapshot
                ? `taken ${day(s.createdAt)}`
                : s.status === 'snapshotting'
                  ? 'being taken'
                  : 'none kept'}
          </span>
        </KeyValue>
        {s.snapshot && (
          <>
            <KeyValue label="Tree sha256">
              <span className="font-mono text-[12px] break-all" title={s.snapshot.sha256}>
                {s.snapshot.sha256.slice(0, 16)}…
              </span>
            </KeyValue>
            <KeyValue label="Bundle sha256">
              <span className="font-mono text-[12px] break-all" title={s.snapshot.bundleSha256}>
                {s.snapshot.bundleSha256.slice(0, 16)}…
              </span>
            </KeyValue>
          </>
        )}
        {git && (
          <CopyNote
            of="submission"
            commit={git.commit}
            snapshot={s.snapshot}
            takenAt={s.createdAt}
            copying={s.status === 'snapshotting'}
            className="mt-2"
          />
        )}
      </Panel>
      {s.progress && <RunSteps progress={s.progress} now={new Date().getTime()} />}
      {operator && <OperatorActions id={s.id} />}

      <div className="mt-6 font-sans text-sm">
        <h2 className="mb-1 text-xs font-semibold tracking-wide text-muted uppercase">Counts for</h2>
        {counted.length === 0 ? (
          <p className="text-muted">No market: every market on this challenge was due before it was made.</p>
        ) : (
          <ul className="space-y-0.5">
            {counted.map((m) => (
              <li key={m.id} className="flex justify-between gap-3">
                <Link href={m.url} className="hover:underline">
                  <TitleText title={m.question} />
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

/** The file a GitHub blob link at the commit points at, or null (`views.ts` `linkOf` makes them). */
function proofPath(url: string, commit: string): string | null {
  const at = url.indexOf(`/blob/${commit}/`);
  if (at < 0) return null;
  try {
    return decodeURIComponent(url.slice(at + `/blob/${commit}/`.length));
  } catch {
    return null;
  }
}
