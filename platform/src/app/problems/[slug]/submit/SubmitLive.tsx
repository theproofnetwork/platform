'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import type { MarketJson, PositionJson } from '@/components/market-types';
import { SignInLink } from '@/components/SignInLink';
import {
  Button,
  Checkbox,
  EmptyState,
  Field,
  Fine,
  Input,
  KeyValue,
  NativeSelect,
  Note,
  Panel,
  SectionHeading,
  Table,
  TableBody,
  TableCaption,
  Td,
  Th,
} from '@/components/ui';
import type { Field as VerifierField, Fields } from '@/lib/contract/parameters';
import { clock, day, money, pct } from '@/lib/format';
import { submissionPath, userPath } from '@/lib/paths';
import {
  buildLocator,
  countsFor,
  isPending,
  repoName,
  shortCommit,
  STATUS_LABEL,
  statusClass,
  SUBMIT_MESSAGES,
  SUBMISSIONS_PAGE,
  targets,
  yesPayout,
  type FieldInput,
  type SubmissionJson,
  type Target,
} from '@/lib/submissions';
import { track } from '@/lib/track';

export interface SubmitInitial {
  problem: { id: string; number: number; question: string; url: string; markets: MarketJson[] };
  /** The fields each verifier wants of a submission, by verifier id. */
  fields: Record<string, Fields>;
  submissions: { items: SubmissionJson[]; nextCursor: string | null };
  viewer: { signedIn: boolean; positions: PositionJson[] };
}

/**
 * The submit page (issue #68): what a proof must be and where it goes, the
 * form, what a pass would resolve and pay, and the submissions so far. The
 * table polls `GET /problems/{id}/submissions` while any is waiting for a
 * verdict.
 */
export function SubmitLive({ initial }: { initial: SubmitInitial }) {
  const { problem } = initial;
  const [all] = useState(() => targets(problem.markets));
  const [index, setIndex] = useState(() =>
    Math.max(
      0,
      all.findIndex((t) => t.open.length > 0),
    ),
  );
  const target = all[index];
  const [list, setList] = useState(initial.submissions);
  const passed = list.items.filter((s) => s.status === 'passed');
  const rest = list.items.filter((s) => s.status !== 'passed');
  const pending = list.items.some((s) => isPending(s.status));

  const refresh = useCallback(async () => {
    try {
      const res = await fetch(`/api/v1/problems/${problem.id}/submissions?limit=${SUBMISSIONS_PAGE}`, {
        credentials: 'omit',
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
    if (!pending) return;
    const t = setInterval(() => document.visibilityState === 'visible' && void refresh(), 10_000);
    return () => clearInterval(t);
  }, [pending, refresh]);

  async function older() {
    if (!list.nextCursor) return;
    const res = await fetch(
      `/api/v1/problems/${problem.id}/submissions?limit=${SUBMISSIONS_PAGE}&cursor=${encodeURIComponent(list.nextCursor)}`,
      { credentials: 'omit' },
    );
    if (!res.ok) return;
    const page: SubmitInitial['submissions'] = await res.json();
    setList((l) => ({ items: [...l.items, ...page.items], nextCursor: page.nextCursor }));
  }

  return (
    <>
      <div className="mt-2 text-left font-mono text-[13px] text-muted">
        <Link href={problem.url} className="hover:underline">
          ← P{problem.number}
        </Link>
      </div>
      <h1 className="mt-2 mb-1 text-center text-[30px] leading-tight font-normal max-sm:text-2xl">Submit a proof</h1>
      <p className="mx-auto mt-2 max-w-[640px] text-center text-[15px] leading-[1.55] text-subtle">
        {problem.question} A proof that passes the verifier resolves every open market it counts for YES.
      </p>

      {passed.length > 0 && <Solved submission={passed[passed.length - 1]} />}

      {all.length > 1 && (
        <div className="mt-6 text-center font-sans text-sm">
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

      <div className="mt-8 grid grid-cols-[minmax(0,1fr)_minmax(0,300px)] gap-10 max-md:grid-cols-1">
        <SubmitForm
          key={index}
          target={target}
          fields={initial.fields[target.verifierId] ?? {}}
          signedIn={initial.viewer.signedIn}
        />
        <Payout target={target} positions={initial.viewer.positions} signedIn={initial.viewer.signedIn} />
      </div>

      <div className="mt-12">
        <SectionHeading className="mb-1">Submissions</SectionHeading>
        <Fine className="mt-0">
          Verifying now, or checked without closing a market. Each links to its own page.
          {pending && ' Updates by itself.'}
        </Fine>
        {rest.length === 0 ? (
          <EmptyState>No submission{passed.length ? ' besides the one that passed' : ' yet'}.</EmptyState>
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

/** The form: a repository at a commit, then the verifier's own fields. */
function SubmitForm({ target, fields, signedIn }: { target: Target; fields: Fields; signedIn: boolean }) {
  const router = useRouter();
  const market = target.open[0] ?? null;
  const lead = target.markets[0];
  const [repo, setRepo] = useState('');
  const [commit, setCommit] = useState('');
  const [inputs, setInputs] = useState<Record<string, FieldInput>>({});
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const disabled = !signedIn || !market || busy;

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
        body: JSON.stringify({ locator: built.locator }),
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

  const challenge = lead.challenge;
  return (
    <form onSubmit={submit} aria-label="Submit a proof" className="font-sans text-sm">
      <SectionHeading className="mb-1">Your proof</SectionHeading>
      <p className="leading-relaxed text-subtle">
        A public GitHub repository at a commit, checked by <b>{lead.verifier.name}</b> against{' '}
        {challenge.sourceUrl ? (
          <a href={challenge.sourceUrl} target="_blank" rel="noopener noreferrer" className="underline">
            the challenge
          </a>
        ) : (
          'the challenge'
        )}
        . The repository is copied when you submit, so it may change or go away afterwards; it must be at most 100 MB as
        a git bundle, without submodules.
      </p>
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
          value={inputs[name]}
          onChange={(v) => setInputs((x) => ({ ...x, [name]: v }))}
          disabled={disabled}
        />
      ))}
      {signedIn ? (
        <Button type="submit" disabled={disabled} className="mt-4 py-2.5 text-base">
          {busy ? 'Submitting…' : 'Submit proof'}
        </Button>
      ) : (
        <Button asChild className="mt-4 py-2.5 text-base">
          <SignInLink>Sign in to submit</SignInLink>
        </Button>
      )}
      {!market && (
        <Note ok={false}>
          Every market on this statement is past its due date or resolved: it takes no new submissions.
        </Note>
      )}
      {note && <Note ok={note.ok}>{note.text}</Note>}
      <Fine>
        Free up to your verification quota. Submitting the same commit again returns the earlier submission. A
        submission is public at once.
      </Fine>
    </form>
  );
}

/** One of the verifier's fields, by its type. */
function VerifierInput({
  field,
  value,
  onChange,
  disabled,
}: {
  field: VerifierField;
  value: FieldInput | undefined;
  onChange: (v: FieldInput) => void;
  disabled: boolean;
}) {
  const label = (
    <>
      {field.label}
      {field.optional && ' (optional)'}
      {field.description && <span className="block text-xs text-faint">{field.description}</span>}
    </>
  );
  switch (field.type) {
    case 'boolean':
      return (
        <div className="mt-2.5">
          <Checkbox checked={value === true} onCheckedChange={onChange} disabled={disabled}>
            {label}
          </Checkbox>
        </div>
      );
    case 'choice':
      return (
        <Field label={label}>
          <div>
            <NativeSelect
              value={typeof value === 'string' ? value : ''}
              onChange={(e) => onChange(e.target.value)}
              disabled={disabled}
            >
              <option value="">—</option>
              {field.options.map((o) => (
                <option key={o}>{o}</option>
              ))}
            </NativeSelect>
          </div>
        </Field>
      );
    case 'choices': {
      const chosen = Array.isArray(value) ? value : [];
      return (
        <fieldset className="mt-2.5 text-[13px] text-muted">
          <legend>{label}</legend>
          <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-ink">
            {field.options.map((o) => (
              <Checkbox
                key={o}
                checked={chosen.includes(o)}
                onCheckedChange={(c) => onChange(c ? [...chosen, o] : chosen.filter((x) => x !== o))}
                disabled={disabled}
              >
                {o}
              </Checkbox>
            ))}
          </div>
        </fieldset>
      );
    }
    default:
      return (
        <Field label={label}>
          <Input
            value={typeof value === 'string' ? value : ''}
            onChange={(e) => onChange(e.target.value)}
            inputMode={field.type === 'integer' ? 'numeric' : undefined}
            maxLength={field.type === 'string' ? field.maxLength : undefined}
            className={field.type === 'string' && field.format !== 'text' ? 'font-mono text-[13px]' : undefined}
            autoComplete="off"
            spellCheck={false}
            required={!field.optional}
            disabled={disabled}
          />
        </Field>
      );
  }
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
                <span className="font-mono text-[13px]">{yes ? `${pct(yes.price)} YES` : ''}</span>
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
        There is no prize for the proof itself: each YES share pays {money(1_000_000n)}, and each market’s collateral (
        {money(target.markets[0].collateralMicro)}) goes back to the market’s creator.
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
    <div className="overflow-x-auto">
      <Table>
        <TableCaption>
          <b>Table 1.</b> Submissions, newest first. Times in UTC.
        </TableCaption>
        <thead>
          <tr>
            <Th>Submitted</Th>
            <Th>By</Th>
            <Th>Commit</Th>
            <Th>Status</Th>
            {several && <Th>Counts for</Th>}
          </tr>
        </thead>
        <TableBody>
          {items.map((s) => {
            const git = s.locator.git;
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
                  <a
                    href={`${git.repoUrl}/commit/${git.commit}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="hover:underline"
                  >
                    {repoName(git.repoUrl)}@{shortCommit(git.commit)}
                  </a>
                </Td>
                <Td className={statusClass(s.status)} title={s.message ?? undefined}>
                  {STATUS_LABEL[s.status]}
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
    </div>
  );
}
