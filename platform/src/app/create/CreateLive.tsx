'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState, useSyncExternalStore } from 'react';
import { MarkdownEditor } from '@/components/MarkdownEditor';
import { SignInLink } from '@/components/SignInLink';
import { VerifierCardBody } from '@/components/cards/VerifierMark';
import { VerifierInput } from '@/components/VerifierInput';
import {
  Button,
  ChoiceCards,
  Field,
  Fine,
  Input,
  KeyValue,
  NativeSelect,
  Note,
  Panel,
  SectionHeading,
  SegmentedControl,
  Table,
  Textarea,
  TableBody,
  Td,
  Th,
  ScrollArea,
} from '@/components/ui';
import {
  buildAnotherMarket,
  buildNewMarket,
  CREATE_MESSAGES,
  defaultDue,
  defaultVerifierIndex,
  DUE_PRESETS,
  dueFromLocal,
  marketSource,
  pathOf,
  PENDING_LABEL,
  presetDue,
  suggestedMarketTitle,
  type Built,
  type CreateVerifier,
  type PendingMarketJson,
} from '@/lib/create-market';
import { clock, day, money } from '@/lib/format';
import {
  DEFAULT_MODULE,
  importsProblem,
  mathlibOption,
  MAX_FILE_BYTES,
  readLeanFile,
  theoremsIn,
} from '@/lib/single-file';
import { pendingMarketPath, verifierPath } from '@/lib/paths';
import type { FieldInput } from '@/lib/submissions';
import { useDraft } from '@/components/useDraft';
import { anotherDraft, anotherKey, createDraft, createKey, saveDraft, type CreateDraft } from '@/lib/drafts';
import { track } from '@/lib/track';

/** One statement a problem's markets are on: another market on it needs only a due date. */
export interface AnotherTarget {
  challengeId: string;
  title: string;
  verifier: string;
  /** Whether its verifier takes new markets. */
  ready: boolean;
  checks: boolean;
  /** Its markets' due dates. */
  dues: string[];
}

export interface CreateInitial {
  verifiers: CreateVerifier[];
  /** From a problem's page: another market on one of its statements. */
  another: {
    problem: { id: string; number: number; title: string; url: string };
    targets: AnotherTarget[];
  } | null;
  collateralMicro: string;
  viewer: { signedIn: boolean; balanceMicro: string | null };
  pending: PendingMarketJson[];
}

/**
 * The Create tab (issue #72): the form, what opening costs, and the viewer's
 * markets still being checked. Posts to `POST /markets`: a `201` goes to the
 * market, a `202` to its pending page.
 */
export function CreateLive({ initial }: { initial: CreateInitial }) {
  const { another, viewer } = initial;
  const short = viewer.balanceMicro !== null && BigInt(viewer.balanceMicro) < BigInt(initial.collateralMicro);
  // What was typed before signing in, for the form (#140's review): back in it, to open or not.
  const keptNew = useDraft(viewer.signedIn && !another ? createKey : null, (d) => createDraft(d, initial.verifiers));
  const keptAnother = useDraft(viewer.signedIn && another ? anotherKey(another.problem.id) : null, (d) =>
    anotherDraft(d, another?.targets.map((t) => t.challengeId) ?? []),
  );
  return (
    <>
      {another && (
        <div className="mt-2 text-left font-mono text-[13px] text-muted">
          <Link href={pathOf(another.problem.url)} className="hover:underline">
            ← P{another.problem.number}
          </Link>
        </div>
      )}
      <CreateIntro add={another !== null} />

      {/* Signed out too: what is typed is kept through sign-in (#140's review). */}
      <div className="mt-8 grid grid-cols-[minmax(0,1fr)_minmax(0,300px)] gap-10 max-md:grid-cols-1">
        {another ? (
          <AnotherForm
            key={keptAnother ? 'kept' : 'new'}
            kept={keptAnother}
            problem={another.problem}
            targets={another.targets}
            disabled={short}
            signedOut={!viewer.signedIn}
          />
        ) : (
          <NewForm
            key={keptNew ? 'kept' : 'new'}
            kept={keptNew}
            verifiers={initial.verifiers}
            disabled={short}
            signedOut={!viewer.signedIn}
          />
        )}
        <Cost collateralMicro={initial.collateralMicro} balanceMicro={viewer.balanceMicro} short={short} />
      </div>

      {initial.pending.length > 0 && <PendingTable items={initial.pending} />}
    </>
  );
}

/** What opening costs, and what comes back. */
function Cost({
  collateralMicro,
  balanceMicro,
  short,
}: {
  collateralMicro: string;
  balanceMicro: string | null;
  short: boolean;
}) {
  return (
    <Panel title="What it costs" className="self-start">
      <KeyValue label="Collateral">
        <b>{money(collateralMicro)}</b>
      </KeyValue>
      {balanceMicro !== null && (
        <KeyValue label="Your balance" className="mt-1">
          <span>{money(balanceMicro)}</span>
        </KeyValue>
      )}
      {short && <Note ok={false}>Your balance is below the collateral.</Note>}
      <Fine>
        The collateral is the market maker’s most it can lose; it is the same for every market. When the market
        resolves, whatever the market maker has left after paying the winning shares comes back to you.
      </Fine>
      <Fine>
        If the verifier first checks the statement, the market is pending until it passes, and you pay only when it
        opens. The check itself counts against your verification quota.
      </Fine>
    </Panel>
  );
}

/** Posts the request and goes where the answer says; returns a message when it was refused. */
function useCreate() {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);

  async function send(built: Built, copying: boolean) {
    if ('problem' in built) {
      setNote({ ok: false, text: built.problem });
      return;
    }
    setBusy(true);
    setNote(copying ? { ok: true, text: 'Copying your repository. This can take a minute.' } : null);
    try {
      const res = await fetch('/api/v1/markets', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(built.body),
      });
      const body = await res.json().catch(() => null);
      if (res.status === 201) {
        track('market_created', { pending: false });
        router.push(pathOf(body.url));
        return;
      }
      if (res.status === 202) {
        track('market_created', { pending: true });
        router.push(pendingMarketPath(body.id));
        return;
      }
      const code: string | undefined = body?.error?.code ?? (res.status === 401 ? 'unauthorized' : undefined);
      track('market_refused', { reason: code ?? String(res.status) });
      setNote({ ok: false, text: (code && CREATE_MESSAGES[code]) || body?.error?.message || 'Something went wrong.' });
      if (res.status === 401) router.refresh();
    } catch {
      setNote({ ok: false, text: 'The request failed. Check your connection and try again.' });
    }
    setBusy(false);
  }
  return { busy, note, send };
}

/** The due date, in the viewer's time zone, with UTC beside it. Empty until mounted: the zone is the browser's. */
function DueField({ value, onChange, disabled }: { value: string; onChange: (v: string) => void; disabled: boolean }) {
  const due = value ? dueFromLocal(value) : null;
  return (
    <>
      <Field label="Due date (required, your time zone)">
        <Input
          type="datetime-local"
          name="dueAt"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          disabled={disabled}
          required
        />
        {due && 'dueAt' in due && (
          <span className="mt-1 block text-xs text-faint">
            {day(due.dueAt)}, {clock(due.dueAt)} UTC
          </span>
        )}
      </Field>
      <div role="group" aria-label="Quick due dates" className="mt-2 flex flex-wrap gap-2">
        {DUE_PRESETS.map(({ value: preset, label }) => (
          <Button
            key={preset}
            type="button"
            variant="subtle"
            size="sm"
            disabled={disabled}
            onClick={() => onChange(presetDue(preset))}
          >
            {label}
          </Button>
        ))}
      </div>
    </>
  );
}

const noSubscribe = () => () => {};

/** The due date typed, or by default a year from now in the browser's time zone (none on the server). */
function useDefaultDue(initial: string | null = null): [string, (v: string) => void] {
  const fallback = useSyncExternalStore(noSubscribe, defaultDue, () => '');
  const [typed, setTyped] = useState<string | null>(initial);
  return [typed ?? fallback, setTyped];
}

/** A market on a new statement. */
export function NewForm({
  verifiers,
  disabled: short,
  signedOut,
  kept = null,
}: {
  verifiers: CreateVerifier[];
  disabled: boolean;
  signedOut: boolean;
  /** What was typed before signing in (`useDraft`), checked by `createDraft`. */
  kept?: CreateDraft | null;
}) {
  const [index, setIndex] = useState(() => {
    const keptIndex = verifiers.findIndex((v) => v.slug === kept?.verifier);
    return keptIndex >= 0 ? keptIndex : defaultVerifierIndex(verifiers);
  });
  const verifier = verifiers[index] as CreateVerifier | undefined;
  const [editedTitle, setTitle] = useState<string | null>(kept?.title || null);
  const [description, setDescription] = useState(kept?.description ?? '');
  const [preview, setPreview] = useState(false);
  const [repo, setRepo] = useState(kept?.repo ?? '');
  const [editedCommit, setCommit] = useState<string | null>(kept?.commit || null);
  const [inputs, setInputs] = useState<Record<string, FieldInput>>(kept?.inputs ?? {});
  const [due, setDue] = useDefaultDue(kept?.due || null);
  // No custom URL any more (#171): the slug is always made from the statement and the due date.
  const slug = '';
  const { busy, note, send } = useCreate();
  const disabled = !verifier || busy || short;
  const source = marketSource(repo);
  const commit = editedCommit ?? source.commit ?? '';
  // One Lean file instead of a repository (#137), where the verifier takes one.
  const [from, setFrom] = useState<'repository' | 'file'>('repository');
  const [fileText, setFileText] = useState('');
  const [uploadNote, setUploadNote] = useState<string | null>(null);
  const [chosenMathlib, setMathlib] = useState<string | null>(null);
  const single = verifier?.singleFile ?? null;
  const usesFile = from === 'file' && single !== null;
  const mathlib = chosenMathlib ?? single?.mathlib[0]?.commit ?? '';
  const fields = Object.entries(verifier?.fields ?? {});
  const moduleField = fields.find(([, field]) => field.type === 'string' && field.format === 'lean_module');
  const fromLink =
    verifier?.source === 'required' &&
    !usesFile &&
    moduleField?.[1].type === 'string' &&
    source.module &&
    source.module.length <= moduleField[1].maxLength
      ? source.module
      : null;
  const moduleSuggestion =
    moduleField && inputs[moduleField[0]] === undefined ? (usesFile ? DEFAULT_MODULE : fromLink) : null;
  const theoremField = fields.find(([, field]) => field.type === 'string' && field.format === 'lean_name');
  const theoremSuggestion =
    usesFile && theoremField && inputs[theoremField[0]] === undefined ? (theoremsIn(fileText)[0] ?? null) : null;
  const values = {
    ...inputs,
    ...(moduleField && moduleSuggestion ? { [moduleField[0]]: moduleSuggestion } : {}),
    ...(theoremField && theoremSuggestion ? { [theoremField[0]]: theoremSuggestion } : {}),
  };
  const title = editedTitle ?? suggestedMarketTitle(theoremField ? values[theoremField[0]] : undefined);
  const fileProblem = (() => {
    if (!usesFile || !single || fileText === '') return null;
    const read = readLeanFile(fileText);
    if ('problem' in read) return read.problem.message;
    return importsProblem(read.text, mathlib ? (mathlibOption(single.lean, mathlib) ?? null) : null)?.message ?? null;
  })();

  async function upload(file: File | undefined) {
    if (!file) return;
    if (file.size > MAX_FILE_BYTES) {
      setUploadNote(
        `The file is ${Math.round(file.size / 1024)} KB; a single file is at most ${MAX_FILE_BYTES / 1024} KB.`,
      );
      return;
    }
    const read = readLeanFile(new Uint8Array(await file.arrayBuffer()));
    if ('problem' in read) {
      setUploadNote(read.problem.message);
      return;
    }
    setUploadNote(null);
    setFileText(read.text);
  }

  function changeRepo(text: string) {
    const next = marketSource(text);
    if (next.repoUrl !== source.repoUrl || next.commit !== source.commit) setCommit(null);
    setRepo(text);
  }

  // Its fields can be filled in while it is prepared; it opens nothing until ready.
  const unready = verifier?.state !== 'ready';
  const keep = () =>
    verifier && saveDraft(createKey, { verifier: verifier.slug, title, description, repo, commit, inputs, due, slug });

  function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!verifier) return;
    void send(
      buildNewMarket(
        {
          title,
          description,
          verifier,
          repo,
          commit,
          inputs: values,
          file: usesFile ? { text: fileText, mathlib } : null,
        },
        due,
        slug,
      ),
      verifier.source === 'required' && !usesFile,
    );
  }

  return (
    <form onSubmit={submit} aria-label="Open a market" className="font-sans text-sm">
      <SectionHeading className="mb-1">The statement</SectionHeading>

      {verifiers.length === 0 ? (
        <Note ok={false}>No verifier takes new markets right now.</Note>
      ) : (
        <>
          <VerifierChoice
            verifiers={verifiers}
            index={index}
            onChange={(i) => {
              setIndex(i);
              setInputs({});
            }}
            disabled={busy}
          />
          {verifier?.state === 'preparing' && (
            <Note ok={false}>This verifier is being prepared and takes markets in a few minutes.</Note>
          )}
          {single && (
            <SegmentedControl
              aria-label="Where the statement is"
              className="mt-2.5"
              value={from}
              onValueChange={setFrom}
              disabled={busy}
              options={[
                { value: 'repository', label: 'A GitHub repository' },
                { value: 'file', label: 'One Lean file' },
              ]}
            />
          )}
          {usesFile && single && (
            <>
              <Field label="The Lean file (required)">
                <Textarea
                  name="file"
                  value={fileText}
                  onChange={(e) => setFileText(e.target.value)}
                  placeholder={'import Mathlib\n\ntheorem target : … := by\n  sorry'}
                  rows={12}
                  spellCheck={false}
                  className="font-mono text-[13px]"
                  disabled={disabled}
                  required
                />
              </Field>
              <Field label="Or upload it">
                <Input
                  type="file"
                  name="upload"
                  accept=".lean,text/plain"
                  onChange={(e) => void upload(e.target.files?.[0])}
                  disabled={disabled}
                />
              </Field>
              {uploadNote && <Note ok={false}>{uploadNote}</Note>}
              <Field label="Mathlib">
                <NativeSelect
                  name="mathlib"
                  value={mathlib}
                  onChange={(e) => setMathlib(e.target.value)}
                  disabled={disabled}
                >
                  <option value="">None: Lean {single.lean} only</option>
                  {single.mathlib.map((m) => (
                    <option key={m.commit} value={m.commit}>
                      {m.label}
                    </option>
                  ))}
                </NativeSelect>
              </Field>
              {fileProblem && <Note ok={false}>{fileProblem}</Note>}
              <Fine>
                We write its lakefile.toml, lake-manifest.json and lean-toolchain and keep the result as the statement’s
                repository, which anyone can download from its source page. At most {MAX_FILE_BYTES / 1024} KB of UTF-8,
                and one module: it may import only Lean’s own modules and the chosen Mathlib’s.
              </Fine>
            </>
          )}
          {verifier?.source === 'required' && !usesFile && (
            <>
              <Field label="Public GitHub repository or pinned file link (required)">
                <Input
                  name="repository"
                  value={repo}
                  onChange={(e) => changeRepo(e.target.value)}
                  placeholder="https://github.com/you/statements"
                  autoComplete="off"
                  spellCheck={false}
                  disabled={disabled}
                  required
                />
              </Field>
              <Field label="Commit hash (required)">
                <Input
                  name="commit"
                  value={commit}
                  onChange={(e) => setCommit(e.target.value)}
                  placeholder="40 hex characters"
                  autoComplete="off"
                  spellCheck={false}
                  className="font-mono text-[13px]"
                  disabled={disabled}
                  required
                />
                <span className="block text-xs text-faint">
                  {source.commit && editedCommit === null
                    ? 'Filled from your GitHub link.'
                    : 'Paste a full commit hash, or use a GitHub link pinned to a commit above.'}
                </span>
              </Field>
            </>
          )}
          {verifier &&
            fields.map(([name, field]) => (
              <div key={`${verifier.id}:${name}`}>
                <VerifierInput
                  field={field}
                  value={values[name]}
                  onChange={(v) => setInputs((x) => ({ ...x, [name]: v }))}
                  disabled={disabled}
                  showRequirement
                />
                {name === moduleField?.[0] && moduleSuggestion && (
                  <Fine>
                    {usesFile
                      ? 'The module the file becomes. You can name it otherwise.'
                      : 'Suggested from the file path. Check the module name.'}
                  </Fine>
                )}
                {name === theoremField?.[0] && theoremSuggestion && (
                  <Fine>The first theorem the file declares. Check the name.</Fine>
                )}
              </div>
            ))}
        </>
      )}

      <Field label="Title (required)">
        <Input
          name="title"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="There are infinitely many twin primes"
          maxLength={300}
          disabled={disabled}
          required
        />
        {title && editedTitle === null && (
          <span className="block text-xs text-faint">Suggested from the theorem name. You can edit it.</span>
        )}
      </Field>
      <div className="mt-2.5 font-sans text-[13px] text-muted">
        <div className="flex items-baseline justify-between">
          <span>Description (optional)</span>
          <Button type="button" variant="quiet" onClick={() => setPreview((p) => !p)}>
            {preview ? 'Edit' : 'Preview'}
          </Button>
        </div>
        <MarkdownEditor
          label="Description (optional)"
          maxLength={20_000}
          value={description}
          onChange={setDescription}
          preview={preview}
          placeholder="What it says in words, where it comes from, why it is stated this way."
        />
      </div>

      <SectionHeading className="mt-6 mb-1">The market</SectionHeading>
      <DueField value={due} onChange={setDue} disabled={disabled} />
      <OpenButton signedOut={signedOut} keep={keep} disabled={disabled || unready} busy={busy} />
      {note && <Note ok={note.ok}>{note.text}</Note>}
      <Fine>
        {verifier?.checks
          ? `${verifier.name} checks a new statement before its first market: the market is pending until the check passes, and opens by itself. We email you either way.`
          : 'The market opens at once and is public.'}{' '}
        The statement can’t be changed afterwards.
      </Fine>
    </form>
  );
}

/**
 * The verifier, picked from cards (#78: "Select verifier: use verifier cards"): each says what the verifier checks
 * with, whether it is official, and the start of its description, with a link to its page.
 */
export function VerifierChoice({
  verifiers,
  index,
  onChange,
  disabled,
}: {
  verifiers: CreateVerifier[];
  index: number;
  onChange: (index: number) => void;
  disabled: boolean;
}) {
  return (
    <div className="mt-2.5">
      <span className="block font-sans text-[13px] text-muted">Verifier</span>
      <ChoiceCards
        aria-label="Verifier"
        className="mt-1"
        value={String(index)}
        onValueChange={(v) => onChange(Number(v))}
        disabled={disabled}
        options={verifiers.map((v, i) => ({
          value: String(i),
          label: (
            <>
              <VerifierCardBody verifier={v.card} />
              {v.description && (
                <span className="mt-1.5 line-clamp-3 block font-sans text-xs leading-snug text-subtle">
                  {v.description}
                </span>
              )}
              {v.state === 'preparing' && (
                <span className="mt-1.5 block font-sans text-xs text-muted">Being prepared: takes markets soon.</span>
              )}
            </>
          ),
          aside: (
            <Link
              href={verifierPath(v.slug)}
              target="_blank"
              className="font-sans text-xs text-accent hover:underline"
              aria-label={`${v.name}: details (opens in a new tab)`}
            >
              details ›
            </Link>
          ),
        }))}
      />
    </div>
  );
}

/** Another market on one of a problem's statements: only a due date. */
export function AnotherForm({
  problem,
  targets,
  disabled: short,
  signedOut,
  kept = null,
}: {
  problem: { id: string; number: number };
  targets: AnotherTarget[];
  disabled: boolean;
  signedOut: boolean;
  /** What was typed before signing in (`useDraft`), checked by `anotherDraft`. */
  kept?: { challengeId: string; due: string; slug: string } | null;
}) {
  const [index, setIndex] = useState(() => {
    const was = targets.findIndex((t) => t.challengeId === kept?.challengeId);
    return Math.max(0, was >= 0 ? was : targets.findIndex((t) => t.ready));
  });
  const target = targets[index] as AnotherTarget | undefined;
  const [due, setDue] = useDefaultDue(kept?.due || null);
  // No custom URL any more (#171): the slug is always made from the statement and the due date.
  const slug = '';
  const { busy, note, send } = useCreate();
  const disabled = !target?.ready || busy || short;
  const keep = () => target && saveDraft(anotherKey(problem.id), { challengeId: target.challengeId, due, slug });

  function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!target) return;
    void send(buildAnotherMarket({ challengeId: target.challengeId, problemId: problem.id }, due, slug), false);
  }

  return (
    <form onSubmit={submit} aria-label="Open another market" className="font-sans text-sm">
      <SectionHeading className="mb-1">The statement</SectionHeading>
      {targets.length > 1 ? (
        <Field label="Statement (required)">
          <div>
            <NativeSelect value={index} onChange={(e) => setIndex(Number(e.target.value))} disabled={busy}>
              {targets.map((t, i) => (
                <option key={`${t.challengeId}:${t.verifier}`} value={i}>
                  {t.title} · {t.verifier}
                </option>
              ))}
            </NativeSelect>
          </div>
        </Field>
      ) : (
        target && (
          <p className="mt-2.5 text-[13px] text-muted">
            <span className="text-ink">{target.title}</span> · {target.verifier}
          </p>
        )
      )}
      {target && (
        <Fine>Its markets are due {target.dues.map((d) => day(d)).join(', ')}. A new one needs another due date.</Fine>
      )}
      {target && !target.ready && <Note ok={false}>Its verifier takes no new markets right now.</Note>}

      <SectionHeading className="mt-6 mb-1">The market</SectionHeading>
      <DueField value={due} onChange={setDue} disabled={disabled} />
      <OpenButton signedOut={signedOut} keep={keep} disabled={disabled} busy={busy} />
      {note && <Note ok={note.ok}>{note.text}</Note>}
      <Fine>It is listed under P{problem.number}, beside the statement’s other markets.</Fine>
    </form>
  );
}

/**
 * "Open market", or signed out "Sign in to open", which keeps the form in this browser (`keep`, `lib/drafts.ts`)
 * for after sign-in.
 */
function OpenButton({
  signedOut,
  keep,
  disabled,
  busy,
}: {
  signedOut: boolean;
  keep: () => void;
  disabled: boolean;
  busy: boolean;
}) {
  if (signedOut) {
    return (
      <>
        <Button asChild className="mt-4">
          <SignInLink onClick={keep}>Sign in to open</SignInLink>
        </Button>
        <Fine>
          Opening needs an account. What you typed is kept in this browser and is back here after you sign in.
        </Fine>
      </>
    );
  }
  return (
    <Button type="submit" disabled={disabled} className="mt-4">
      {busy ? 'Opening…' : 'Open market'}
    </Button>
  );
}

/** The viewer's markets still being checked, and the last ones decided. */
function PendingTable({ items }: { items: PendingMarketJson[] }) {
  return (
    <div className="mt-12">
      <SectionHeading className="mb-1">Your pending markets</SectionHeading>
      <ScrollArea>
        <Table>
          <thead>
            <tr>
              <Th>Statement</Th>
              <Th>Due</Th>
              <Th>Status</Th>
              <Th>Asked</Th>
            </tr>
          </thead>
          <TableBody>
            {items.map((p) => (
              <tr key={p.id}>
                <Td>
                  <Link href={pendingMarketPath(p.id)} className="hover:underline">
                    {p.challenge.title}
                  </Link>
                </Td>
                <Td className="whitespace-nowrap">{day(p.dueAt)}</Td>
                <Td className="whitespace-nowrap">
                  {p.status === 'opened' && p.market ? (
                    <Link href={pathOf(p.market.url)} className="text-up hover:underline">
                      {PENDING_LABEL.opened} →
                    </Link>
                  ) : (
                    <span
                      className={
                        p.status === 'failed' ? 'text-down' : p.status === 'checking' ? 'text-ink' : 'text-muted'
                      }
                    >
                      {PENDING_LABEL[p.status]}
                    </span>
                  )}
                </Td>
                <Td className="whitespace-nowrap text-muted">{day(p.createdAt)}</Td>
              </tr>
            ))}
          </TableBody>
        </Table>
      </ScrollArea>
    </div>
  );
}

/** The page's heading and what a market is: the same while the page is read (#289) as once it is. */
export function CreateIntro({ add }: { add: boolean }) {
  return (
    <>
      <h1 className="mt-2 mb-1 text-center text-[30px] leading-tight font-normal max-sm:text-2xl">
        {add ? 'Add Due Date' : 'Open a market'}
      </h1>
      {!add && (
        <p className="mx-auto mt-2 max-w-[640px] text-center text-[15px] leading-[1.55] text-subtle">
          A market asks whether a formal statement gets a proof that passes its verifier by the due date. Anyone can
          then trade on it, and anyone can submit a proof.
        </p>
      )}
    </>
  );
}
