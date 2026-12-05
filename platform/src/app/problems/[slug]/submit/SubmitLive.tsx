'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import type { MarketJson, PositionJson } from '@/components/market-types';
import { SignInLink } from '@/components/SignInLink';
import { VerifierInput } from '@/components/VerifierInput';
import { OriginalLink } from '@/components/OurCopy';
import { MarketContract } from '../MarketContract';
import { challengeExplorerPath } from '@/lib/source-view';
import { SourceNotStored, Statement, VerifierRules } from '../Statement';
import {
  Button,
  EmptyState,
  Field,
  Fine,
  Hint,
  Input,
  KeyValue,
  NativeSelect,
  Note,
  Panel,
  SectionHeading,
  Table,
  TableBody,
  Td,
  Th,
  ScrollArea,
} from '@/components/ui';
import { valueOf, type Fields, type Values } from '@/lib/contract/parameters';
import { clock, day, money, pct } from '@/lib/format';
import { shownYes } from '@/lib/reference-price';
import { submissionPath, userPath } from '@/lib/paths';
import {
  buildLocator,
  countsFor,
  isPending,
  pollEvery,
  repoName,
  shortCommit,
  HELD_TEXT,
  isExport,
  locatorName,
  messageParts,
  STATUS_LABEL,
  statusClass,
  SUBMIT_MESSAGES,
  SUBMISSIONS_PAGE,
  targets,
  yesPayout,
  type FieldInput,
  type SubmissionJson,
  type Target,
  type VerifierStatus,
  verifierNotice,
} from '@/lib/submissions';
import { shortId } from '@/lib/problem-numbers';
import type { MarketStatement as StatementJson } from '@/lib/statement';
import { useDraft } from '@/components/useDraft';
import { saveDraft, submitDraft, submitKey } from '@/lib/drafts';
import { track } from '@/lib/track';
import { ExportForm } from './ExportForm';
import type { SubmissionMethodView } from '@/lib/contract';
import { TitleText } from '@/components/TitleText';

export interface SubmitInitial {
  problem: { id: string; number: number; title: string; url: string; markets: MarketJson[] };
  methods: Record<string, Record<string, SubmissionMethodView>>;
  /** The fields each verifier wants of a challenge, by verifier id: which of a challenge's values is its module. */
  challengeFields: Record<string, Fields>;
  /** The Lean statement of each challenge, highlighted, by challenge id: what a proof must prove. */
  statements: Record<string, StatementJson>;
  /** Whether each verifier takes submissions now, by verifier id (issue #82). */
  verifiers: Record<string, VerifierStatus>;
  submissions: { items: SubmissionJson[]; nextCursor: string | null };
  viewer: { signedIn: boolean; positions: PositionJson[] };
}

/**
 * The submit page (issue #68): what a proof must be and where it goes, the
 * form, what a pass would resolve and pay, and the submissions so far. The
 * table polls `GET /problems/{id}/submissions` while any is waiting for a
 * verdict, and slowly while a market is unresolved (`pollEvery`).
 */
export function SubmitLive({ initial }: { initial: SubmitInitial }) {
  const { problem } = initial;
  // The repository and commit typed before signing in, for the form (#140's review).
  const kept = useDraft(initial.viewer.signedIn ? submitKey(problem.id) : null, submitDraft);
  const [all] = useState(() => targets(problem.markets));
  const [index, setIndex] = useState(() =>
    Math.max(
      0,
      all.findIndex((t) => t.open.length > 0),
    ),
  );
  const target = all[index];
  const statement = initial.statements[target.challengeId] ?? null;
  // The contract a submission now would be judged by: the soonest open market's, else the last market's.
  const contracted = target.open[0] ?? target.markets[target.markets.length - 1];
  const [list, setList] = useState(initial.submissions);
  const passed = list.items.filter((s) => s.status === 'passed');
  const rest = list.items.filter((s) => s.status !== 'passed');
  const every = pollEvery(
    list.items.map((s) => s.status),
    problem.markets,
  );
  // A verifier that can't run takes no submissions: the form would only make a run nobody can judge.
  const notice = verifierNotice(initial.verifiers[target.verifierId]);

  const refresh = useCallback(async () => {
    try {
      const res = await fetch(`/api/v1/problems/${problem.id}/submissions?limit=${SUBMISSIONS_PAGE}`, {
        // With the cookie, as the page was rendered: the viewer's own pending ones stay listed (issue #144).
        credentials: 'same-origin',
      });
      if (!res.ok) return;
      const first: SubmitInitial['submissions'] = await res.json();
      // The newest page replaces its rows; older pages already loaded stay.
      setList((l) => {
        if (l.items.length <= SUBMISSIONS_PAGE) return first;
        const seen = new Set(first.items.map((s) => s.id));
        return { items: [...first.items, ...l.items.filter((s) => !seen.has(s.id))], nextCursor: l.nextCursor };
      });
    } catch {
      // The next poll tries again.
    }
  }, [problem.id]);

  useEffect(() => {
    if (every === null) return;
    const t = setInterval(() => document.visibilityState === 'visible' && void refresh(), every);
    return () => clearInterval(t);
  }, [every, refresh]);

  async function older() {
    if (!list.nextCursor) return;
    const res = await fetch(
      `/api/v1/problems/${problem.id}/submissions?limit=${SUBMISSIONS_PAGE}&cursor=${encodeURIComponent(list.nextCursor)}`,
      { credentials: 'same-origin' },
    );
    if (!res.ok) return;
    const page: SubmitInitial['submissions'] = await res.json();
    setList((l) => ({ items: [...l.items, ...page.items], nextCursor: page.nextCursor }));
  }

  return (
    <>
      {/* The problem page's title and statement box (#78): what a proof is for, and what it must prove. */}
      <div className="mt-1 font-mono text-[13px] text-muted">
        <Link href={problem.url} className="hover:underline" title="Back to the problem">
          ← {shortId(problem.number)}
        </Link>{' '}
        · Submit a proof
      </div>
      <h1 className="mt-1 text-[32px] leading-[1.15] font-normal max-sm:text-[26px]">
        <TitleText title={problem.title} />
      </h1>
      {passed.length > 0 && <Solved submission={passed[passed.length - 1]} />}

      {all.length > 1 && (
        <div className="mt-4 font-sans text-sm">
          <label>
            <span className="mr-2 text-muted">Statement</span>
            <NativeSelect value={index} onChange={(e) => setIndex(Number(e.target.value))}>
              {all.map((t, i) => (
                <option key={`${t.challengeId}:${t.verifierId}`} value={i}>
                  {t.markets[0].challenge.title} · {t.markets[0].verifier.name}
                </option>
              ))}
            </NativeSelect>
          </label>
        </div>
      )}

      {statement ? (
        <Statement
          statement={statement}
          original={contracted.challenge.sourceUrl}
          fileHref={(path) => challengeExplorerPath(problem, problem.markets, contracted.challenge.id, path)}
        />
      ) : (
        (contracted.challenge.locator.git || Object.keys(contracted.challenge.locator.params).length > 0) && (
          <SourceNotStored
            params={contracted.challenge.locator.params}
            sourceUrl={contracted.challenge.sourceUrl}
            generic={!!contracted.verifier.challengePresentation || !contracted.challenge.locator.git}
            snapshotHref={contracted.challenge.sources?.page}
          />
        )
      )}

      <VerifierRules presentation={contracted.verifier.challengePresentation} />

      {notice ? (
        // The verifier takes no submissions now (issue #82): say so instead of the form.
        <Panel role="status" title="No submissions for now" className="mx-auto mt-8 max-w-[640px]">
          <p className="text-subtle">{notice}</p>
          <div className="mt-2 text-xs text-faint">
            <MarketContract market={contracted} />
          </div>
        </Panel>
      ) : (
        // Signed out too: the repository and commit typed are kept through sign-in (#140's review).
        <div className="mt-8 grid grid-cols-[minmax(0,1fr)_minmax(0,300px)] gap-10 max-md:grid-cols-1">
          <SubmitForm
            key={`${index}:${kept ? 'kept' : 'new'}`}
            kept={kept}
            problemId={problem.id}
            target={target}
            methods={initial.methods[target.verifierId] ?? {}}
            challengeFields={initial.challengeFields[target.verifierId] ?? {}}
            signedOut={!initial.viewer.signedIn}
          />
          <div>
            <Payout target={target} positions={initial.viewer.positions} signedIn={initial.viewer.signedIn} />
            <div className="mt-1.5 text-right text-xs text-faint">
              <MarketContract market={contracted} />
            </div>
          </div>
        </div>
      )}

      <div className="mt-12">
        <SectionHeading className="mb-1">Submissions</SectionHeading>
        {rest.length === 0 ? (
          <EmptyState>{passed.length ? 'No other submission to show.' : 'No submission to show.'}</EmptyState>
        ) : (
          <SubmissionsTable items={rest} markets={problem.markets} several={problem.markets.length > 1} />
        )}
        {list.nextCursor && (
          <div className="mt-2 text-right font-serif text-sm">
            <Button variant="quiet" onClick={() => void older()}>
              older submissions →
            </Button>
          </div>
        )}
        <Fine>
          A submission is public once it passes. Until then, and if it fails, only its submitter and the admins see it.
        </Fine>
        <Fine>
          The same as JSON:{' '}
          <a href={`/api/v1/problems/${problem.id}/submissions`} className="underline">
            GET /api/v1/problems/{problem.id.slice(0, 8)}…/submissions
          </a>
        </Fine>
      </div>
    </>
  );
}

/** The submission that passed: the proof, and who made it. */
function Solved({ submission }: { submission: SubmissionJson }) {
  return (
    <Panel className="mx-auto mt-6 max-w-[640px] text-center">
      <b className="text-up">Proved.</b> A{' '}
      <Link href={submissionPath(submission.id)} className="underline">
        submission
      </Link>{' '}
      by{' '}
      <Link href={userPath(submission.submitter)} className="underline">
        @{submission.submitter}
      </Link>{' '}
      passed on {day(submission.decidedAt ?? submission.createdAt)}, resolving YES every market due after it was made.
    </Panel>
  );
}

/**
 * The form: a repository at a commit, then the verifier's own fields. Signed
 * out, "Sign in to submit" keeps the repository and commit in this browser
 * (`lib/drafts.ts`), and they are back in the form after sign-in, to submit
 * or not: nothing is submitted by itself.
 */
export function SubmitForm({
  problemId,
  target,
  methods,
  challengeFields = {},
  signedOut,
  kept = null,
}: {
  problemId: string;
  target: Target;
  methods: Record<string, SubmissionMethodView>;
  /** The verifier's fields of a challenge, which say how the challenge's values read. */
  challengeFields?: Fields;
  signedOut: boolean;
  /** The repository and commit typed before signing in (`useDraft`). */
  kept?: ReturnType<typeof submitDraft>;
}) {
  const router = useRouter();
  const market = target.open[0] ?? null;
  const [repo, setRepo] = useState(kept?.repo ?? '');
  const [commit, setCommit] = useState(kept?.commit ?? '');
  const [inputs, setInputs] = useState<Record<string, FieldInput>>({});
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const choices = Object.entries(methods);
  const [picked, setPicked] = useState(kept?.method ?? choices[0]?.[0] ?? '');
  const [methodId, method] = choices.find(([id]) => id === picked) ?? choices[0] ?? [];
  const fields = method?.fields ?? {};
  const disabled = !market || busy;
  // What the Lean module field asks for, said with this challenge's names (#158): the verifier's manifest may only
  // label it "Module". Which values are the challenge's module and theorem, its fields' formats say, not their names.
  const challenge = (target.open[0] ?? target.markets[target.markets.length - 1])?.challenge;
  // Read as untrusted: `valueOf` takes strings only.
  const params = (challenge?.locator.params ?? {}) as Values;
  const challengeModule = valueOf(challengeFields, 'lean_module', params);
  const theorem = valueOf(challengeFields, 'lean_name', params);
  const hintFor = (field: Fields[string]) =>
    method?.legacy && field.type === 'string' && field.format === 'lean_module' && theorem ? (
      <>
        The module in your repository that proves <bdi>{theorem}</bdi>, under that exact name, e.g. Proofs.Main for the
        file Proofs/Main.lean.
        {challengeModule && (
          <>
            {' '}
            It can&apos;t be <bdi>{challengeModule}</bdi> or a module under it.
          </>
        )}
      </>
    ) : undefined;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!market) return;
    const built = buildLocator(repo, commit, fields, inputs);
    if ('problem' in built) {
      setNote({ ok: false, text: built.problem });
      return;
    }
    setBusy(true);
    setNote({ ok: true, text: 'Copying your repository. This can take a minute.' });
    try {
      const res = await fetch(`/api/v1/markets/${market.id}/submissions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ method: methodId, locator: built.locator }),
      });
      const body = await res.json().catch(() => null);
      if (res.ok) {
        track('proof_submitted', { on: res.status === 200 });
        router.push(`${submissionPath(body.id)}${res.status === 200 ? '?again=1' : ''}`);
        return;
      }
      const code: string | undefined = body?.error?.code ?? (res.status === 401 ? 'unauthorized' : undefined);
      track('proof_refused', { reason: code ?? String(res.status) });
      setNote({ ok: false, text: (code && SUBMIT_MESSAGES[code]) || body?.error?.message || 'Something went wrong.' });
      if (res.status === 401) router.refresh();
    } catch {
      setNote({ ok: false, text: 'The request failed. Check your connection and try again.' });
    }
    setBusy(false);
  }

  if (!method || !methodId) return <Note ok={false}>No submission method is available.</Note>;
  const methodPicker = choices.length > 1 && (
    <Field label="Submission method">
      <NativeSelect
        value={methodId}
        onChange={(e) => {
          setPicked(e.target.value);
          setInputs({});
          setNote(null);
        }}
        disabled={busy}
      >
        {choices.map(([id, choice]) => (
          <option key={id} value={id}>
            {choice.presentation.label}
          </option>
        ))}
      </NativeSelect>
    </Field>
  );
  const instructions = (method.presentation.instructions || method.docsUrl) && (
    <Fine>
      {method.presentation.instructions}
      {method.docsUrl && (
        <>
          {' '}
          <a href={method.docsUrl} className="text-accent underline">
            Method documentation
          </a>
        </>
      )}
    </Fine>
  );
  if (method.source === 'upload') {
    return (
      <div className="font-sans text-sm">
        <SectionHeading className="mb-1">Your proof</SectionHeading>
        {methodPicker}
        {instructions}
        <ExportForm
          key={methodId}
          methodId={methodId}
          method={method}
          marketId={market?.id ?? null}
          signedOut={signedOut}
          busy={busy}
          onBusy={setBusy}
          onNote={setNote}
        />
        {!market && (
          <Note ok={false}>
            Every market on this statement is past its due date or resolved: it takes no new submissions.
          </Note>
        )}
        {note && <Note ok={note.ok}>{note.text}</Note>}
      </div>
    );
  }

  return (
    <form onSubmit={submit} aria-label="Submit a proof" className="font-sans text-sm">
      <SectionHeading className="mb-1">Your proof</SectionHeading>
      {methodPicker}
      {instructions}
      <Field label="Repository">
        <Input
          name="repository"
          value={repo}
          onChange={(e) => setRepo(e.target.value)}
          placeholder="https://github.com/you/proof"
          autoComplete="off"
          spellCheck={false}
          disabled={disabled}
          required
        />
      </Field>
      <Field label="Commit (full hash; a commit link above fills it)">
        <Input
          name="commit"
          value={commit}
          onChange={(e) => setCommit(e.target.value)}
          placeholder="40 hex characters"
          autoComplete="off"
          spellCheck={false}
          className="font-mono text-[13px]"
          disabled={disabled}
        />
      </Field>
      {Object.entries(fields).map(([name, field]) => (
        <VerifierInput
          key={name}
          field={field}
          hint={hintFor(field)}
          value={inputs[name]}
          onChange={(v) => setInputs((x) => ({ ...x, [name]: v }))}
          disabled={disabled}
        />
      ))}
      {signedOut ? (
        <Button asChild className="mt-4">
          <SignInLink onClick={() => saveDraft(submitKey(problemId), { repo, commit, method: methodId })}>
            Sign in to submit
          </SignInLink>
        </Button>
      ) : (
        <Button type="submit" disabled={disabled} className="mt-4">
          {busy ? 'Submitting…' : 'Submit proof'}
        </Button>
      )}
      {!market && (
        <Note ok={false}>
          Every market on this statement is past its due date or resolved: it takes no new submissions.
        </Note>
      )}
      {note && <Note ok={note.ok}>{note.text}</Note>}
      <Fine>
        {signedOut &&
          'Submitting needs an account: the repository and commit you typed are kept in this browser and are back here after you sign in. '}
        Free up to your verification quota. Submitting the same proof with the same method and values returns your
        earlier submission. Only you and the admins see it until it passes.
      </Fine>
    </form>
  );
}

/**
 * What a pass would do: the markets it resolves YES, and what that pays the
 * viewer. A proof wins no prize of its own; its prover's YES shares pay.
 */
function Payout({ target, positions, signedIn }: { target: Target; positions: PositionJson[]; signedIn: boolean }) {
  const resolves = target.open;
  const pays = yesPayout(positions, resolves);
  return (
    <Panel title="If it passes" className="self-start">
      {resolves.length === 0 ? (
        <p className="text-muted">No open market: a pass would resolve nothing.</p>
      ) : (
        <>
          <p className="mb-2 text-muted">
            {resolves.length === 1 ? 'This market resolves' : 'These markets resolve'} YES:
          </p>
          {resolves.map((m) => {
            const yes = m.outcomes.find((o) => o.label === 'yes');
            return (
              <KeyValue key={m.id} label={m.label}>
                <span className="font-mono text-[13px]">
                  {yes ? `${pct(shownYes(yes.price, m.reference))} YES` : ''}
                </span>
              </KeyValue>
            );
          })}
          <div className="mt-3 border-t border-rule pt-2">
            <KeyValue label="Your YES shares pay">
              <b>{signedIn ? money(pays) : '—'}</b>
            </KeyValue>
          </div>
        </>
      )}
      <Fine>
        There is no prize for the proof itself: each YES share pays {money(1_000_000n)}, and what the market maker has
        left goes back to the market’s creator.
      </Fine>
    </Panel>
  );
}

/** Every submission that has not closed a market, newest first. */
function SubmissionsTable({
  items,
  markets,
  several,
}: {
  items: SubmissionJson[];
  markets: MarketJson[];
  several: boolean;
}) {
  return (
    <ScrollArea>
      {/* No caption (#158): the table's name says what it lists, and the time column's hint says the zone. */}
      <Table aria-label="Submissions, newest first, times in UTC">
        <thead>
          <tr>
            <Th>
              <Hint hint="Times in UTC." align="start">
                Submitted
              </Hint>
            </Th>
            <Th>By</Th>
            <Th>Commit or export</Th>
            <Th>Status</Th>
            {several && <Th>Counts for</Th>}
          </tr>
        </thead>
        <TableBody>
          {items.map((s) => {
            const git = isExport(s.locator) ? null : s.locator.git;
            return (
              <tr key={s.id}>
                <Td>
                  <Link href={submissionPath(s.id)} className="underline">
                    {day(s.createdAt)} {clock(s.createdAt)}
                  </Link>
                </Td>
                <Td>
                  <Link href={userPath(s.submitter)} className="hover:underline">
                    @{s.submitter}
                  </Link>
                </Td>
                <Td>
                  {git ? (
                    <>
                      {repoName(git.repoUrl)}@{shortCommit(git.commit)}{' '}
                      <OriginalLink
                        href={`${git.repoUrl}/commit/${git.commit}`}
                        className="text-faint no-underline hover:text-ink"
                      />
                    </>
                  ) : (
                    <span className="font-mono">{locatorName(s.locator)}</span>
                  )}
                </Td>
                <Td className={statusClass(s.status)} title={s.message ? messageParts(s.message).words : undefined}>
                  {STATUS_LABEL[s.status]}
                  {s.held && (
                    <span className="text-faint" title={HELD_TEXT}>
                      {' '}
                      (held)
                    </span>
                  )}
                  {s.reason && !isPending(s.status) && <span className="text-faint"> ({s.reason})</span>}
                </Td>
                {several && (
                  <Td className="text-muted">
                    {countsFor(s, markets)
                      .map((m) => m.label)
                      .join(', ') || '—'}
                  </Td>
                )}
              </tr>
            );
          })}
        </TableBody>
      </Table>
    </ScrollArea>
  );
}
