'use client';

import { FORMATS, RepositoryPath } from '@/lib/contract/parameters';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState, useSyncExternalStore } from 'react';
import { MarkdownEditor } from '@/components/MarkdownEditor';
import { SignInLink } from '@/components/SignInLink';
import { VerifierInput } from '@/components/VerifierInput';
import {
  Button,
  Field,
  Fine,
  Input,
  KeyValue,
  NativeSelect,
  Note,
  Panel,
  SectionHeading,
  Select,
  Table,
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
  dueIsTaken,
  freeDefaultDue,
  marketSource,
  pathOf,
  PENDING_LABEL,
  presetDue,
  suggestedMarketTitle,
  pinnedFilePath,
  type Built,
  type CreateVerifier,
  type PendingMarketJson,
} from '@/lib/create-market';
import { feeText } from '@/lib/fee';
import { clock, day, money } from '@/lib/format';
import { makerUi } from '@/lib/maker-ui';
import { pendingMarketPath, verifierPath } from '@/lib/paths';
import type { FieldInput } from '@/lib/submissions';
import { useDraft } from '@/components/useDraft';
import { anotherDraft, anotherKey, createDraft, createKey, saveDraft, type CreateDraft } from '@/lib/drafts';
import { track } from '@/lib/track';
import { CollateralField, collateralToAsk, type DepthChoice } from './CollateralField';

/** One statement a problem's markets are on: another market on it needs only a due date. */
export interface AnotherTarget {
  challengeId: string;
  title: string;
  verifier: string;
  /** Whether its verifier takes new markets. */
  ready: boolean;
  /** Its verifier is deprecated (issue #154): no new markets on it, ever. */
  deprecated: boolean;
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
  /** The usual collateral, and the least one (`marketCollateralMicro`). */
  collateralMicro: string;
  /** The most one may be (`maxMarketCollateralMicro`, issue #386). */
  maxCollateralMicro: string;
  giftAvailable: boolean;
  /** The market maker a market opened now gets, and the fee and the creator's share of it, as set now (#408). */
  maker: string;
  tradeFeeBps: number;
  creatorFeeShareBps: number;
  viewer: { signedIn: boolean; balanceMicro: string | null };
  pending: PendingMarketJson[];
}

/**
 * The Create tab (issue #72): the form, what opening costs, and the viewer's
 * markets still being checked. Posts to `POST /markets`: a `201` goes to the
 * market, a `202` to its pending page.
 */
export function CreateLive({ initial }: { initial: CreateInitial }) {
  const { another, viewer, giftAvailable } = initial;
  const minMicro = BigInt(initial.collateralMicro);
  const giftMicro = giftAvailable ? minMicro : 0n;
  const balance = viewer.balanceMicro === null ? null : BigInt(viewer.balanceMicro);
  const short = balance !== null && balance < minMicro - giftMicro;
  const [chosen, setChosen] = useState(minMicro);
  const most = BigInt(initial.maxCollateralMicro);
  const affordable = balance === null ? most : balance + giftMicro;
  const maxMicro = affordable < minMicro ? minMicro : affordable < most ? affordable : most;
  const depth: DepthChoice = {
    minMicro,
    maxMicro,
    valueMicro: chosen < minMicro ? minMicro : chosen > maxMicro ? maxMicro : chosen,
    maker: initial.maker,
    onChange: setChosen,
  };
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
            depth={depth}
            requireGift={giftAvailable}
          />
        ) : (
          <NewForm
            key={keptNew ? 'kept' : 'new'}
            kept={keptNew}
            verifiers={initial.verifiers}
            disabled={short}
            signedOut={!viewer.signedIn}
            depth={depth}
            requireGift={giftAvailable}
          />
        )}
        <Cost
          collateralMicro={depth.valueMicro.toString()}
          balanceMicro={viewer.balanceMicro}
          short={short}
          giftMicro={giftMicro}
          maker={initial.maker}
          tradeFeeBps={initial.tradeFeeBps}
          creatorFeeShareBps={initial.creatorFeeShareBps}
        />
      </div>

      {initial.pending.length > 0 && <PendingTable items={initial.pending} />}
    </>
  );
}

/** What opening costs, and what comes back. */
export function Cost({
  collateralMicro,
  balanceMicro,
  short,
  giftMicro,
  maker,
  tradeFeeBps,
  creatorFeeShareBps,
}: {
  collateralMicro: string;
  balanceMicro: string | null;
  short: boolean;
  giftMicro: bigint;
  maker: string;
  tradeFeeBps: number;
  creatorFeeShareBps: number;
}) {
  const ui = makerUi(maker);
  const gifted = giftMicro > 0n;
  const creatorCost = BigInt(collateralMicro) - giftMicro;
  const free = gifted && creatorCost === 0n;
  return (
    <Panel title="What it costs" className="self-start">
      <KeyValue label="Your collateral cost">
        {free ? (
          <span className="flex items-center gap-2">
            <s className="text-muted decoration-down">{money(collateralMicro)}</s>
            <b className="text-down">Free</b>
          </span>
        ) : (
          <b>{money(creatorCost)}</b>
        )}
      </KeyValue>
      {balanceMicro !== null && (
        <KeyValue label="Your balance" className="mt-1">
          <span>{money(balanceMicro)}</span>
        </KeyValue>
      )}
      {short && <Note ok={false}>Your balance is below the collateral.</Note>}
      <KeyValue label="Market maker" className="mt-1">
        <span>{ui.label}</span>
      </KeyValue>
      <Fine>
        {free
          ? 'Your gift covers the collateral. The platform receives what remains when the market resolves.'
          : gifted
            ? `Your gift covers ${money(giftMicro)} and you pay ${money(creatorCost)}. When the market resolves, you and the platform share what remains in proportion to what you put in.`
            : ui.collateralNote}
      </Fine>
      {tradeFeeBps > 0 && (
        <Fine>
          {free ? (
            `Every trade pays a fee of ${feeText(tradeFeeBps)}, kept in the market. The platform covers the collateral, so the fees go to the platform. If the market is voided, every fee is paid back.`
          ) : gifted ? (
            `Every trade pays a fee of ${feeText(tradeFeeBps)}. At resolution, you and the platform split the fees that repay the collateral loss${creatorFeeShareBps > 0 ? ` and ${feeText(creatorFeeShareBps)} of the remaining fees` : ''} in proportion to what you put in. The rest goes to the platform. If the market is voided, every fee is paid back.`
          ) : (
            <>
              Every trade pays a fee of {feeText(tradeFeeBps)}, kept in the market. When it resolves, the fees first
              repay what you lost, up to your collateral
              {creatorFeeShareBps > 0 ? `, and ${feeText(creatorFeeShareBps)} of the rest is yours` : ''}; what is left
              goes to the platform. If the market is voided, every fee is paid back.
            </>
          )}
        </Fine>
      )}
      <Fine>
        If the verifier checks the statement first, the market opens once it passes. The check counts toward your
        verification quota. {gifted ? 'You use the gift when the market opens.' : 'You pay when the market opens.'}
      </Fine>
    </Panel>
  );
}

/** Posts the request and goes where the answer says; returns a message when it was refused. */
function useCreate(requireGift: boolean) {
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
        body: JSON.stringify({ ...built.body, requireGift }),
      });
      const body = await res.json().catch(() => null);
      if (res.status === 201) {
        track('market_created', { pending: false });
        router.push(pathOf(body.url));
        router.refresh(); // the balance in the header: the collateral has just left it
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
      if (res.status === 401 || code === 'market_gift_unavailable') router.refresh();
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

/**
 * The due date typed, or by default a year from now in the browser's time zone (none on the server); with `dues`,
 * the existing markets' (ISO), on a day none of them has (issue #388).
 */
function useDefaultDue(initial: string | null = null, dues: string[] = []): [string, (v: string) => void] {
  const fallback = useSyncExternalStore(
    noSubscribe,
    () => (dues.length > 0 ? freeDefaultDue(dues) : defaultDue()),
    () => '',
  );
  const [typed, setTyped] = useState<string | null>(initial);
  return [typed ?? fallback, setTyped];
}

/** A market on a new statement. */
export function NewForm({
  verifiers,
  disabled: short,
  signedOut,
  requireGift = false,
  kept = null,
  depth,
}: {
  verifiers: CreateVerifier[];
  disabled: boolean;
  signedOut: boolean;
  requireGift?: boolean;
  /** What was typed before signing in (`useDraft`), checked by `createDraft`. */
  kept?: CreateDraft | null;
  /** The collateral to choose (issue #386); without it the market takes the usual one. */
  depth?: DepthChoice;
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
  const { busy, note, send } = useCreate(requireGift);
  const disabled = !verifier || busy || short;
  const source = marketSource(repo);
  const commit = editedCommit ?? source.commit ?? '';
  const fields = Object.entries(verifier?.fields ?? {});
  const display = verifier?.presentation;
  const snapshot = display?.statement?.source;
  const moduleLink = display?.moduleFromLink;
  const path = pinnedFilePath(repo);
  const localPath = RepositoryPath.safeParse(path).data;
  const moduleName =
    moduleLink && localPath?.endsWith(moduleLink.extension)
      ? localPath.slice(0, -moduleLink.extension.length).replaceAll('/', '.')
      : null;
  const moduleField = display?.statement
    ? undefined
    : fields.find(([, field]) => field.type === 'string' && field.format === 'lean_module');
  const sourceField = snapshot?.kind === 'snapshotFile' ? snapshot.pathField : (moduleLink?.field ?? moduleField?.[0]);
  const suggested = snapshot?.kind === 'snapshotFile' ? localPath : moduleLink ? moduleName : source.module;
  const field = sourceField ? verifier?.fields[sourceField] : undefined;
  const sourceSuggestion =
    verifier?.source === 'required' &&
    sourceField &&
    field?.type === 'string' &&
    suggested &&
    suggested.length <= field.maxLength &&
    FORMATS[field.format].test(suggested) &&
    inputs[sourceField] === undefined
      ? suggested
      : null;
  const values = sourceField && sourceSuggestion ? { ...inputs, [sourceField]: sourceSuggestion } : inputs;
  const theoremField = fields.find(([, spec]) => spec.type === 'string' && spec.format === 'lean_name');
  const titleField = display?.titleFrom ? verifier?.fields[display.titleFrom] : undefined;
  const pathExample =
    field?.type === 'string' && typeof field.example === 'string' && snapshot?.kind === 'snapshotFile'
      ? field.example
      : moduleLink
        ? `File${moduleLink.extension}`
        : moduleField || !display
          ? 'File.lean'
          : 'challenge.txt';
  const suggestedTitle = display?.titleFrom ? values[display.titleFrom] : undefined;
  const title =
    editedTitle ??
    (display?.titleFrom
      ? display.titleStyle === 'identifier'
        ? suggestedMarketTitle(suggestedTitle)
        : typeof suggestedTitle === 'string' && suggestedTitle.trim().length <= 300
          ? suggestedTitle.trim()
          : ''
      : suggestedMarketTitle(theoremField ? inputs[theoremField[0]] : undefined));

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
        { title, description, verifier, repo, commit, inputs: values },
        due,
        slug,
        undefined,
        collateralToAsk(depth),
      ),
      verifier.source === 'required',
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
          {verifier?.source === 'required' && (
            <>
              <Field label="Public GitHub repository or pinned file link (required)">
                <Input
                  name="repository"
                  value={repo}
                  onChange={(e) => changeRepo(e.target.value)}
                  placeholder={`https://github.com/you/repo/blob/<commit>/${pathExample}`}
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
                {name === sourceField && sourceSuggestion && (
                  <Fine>Suggested from the repository link. Check this value.</Fine>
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
          placeholder={typeof titleField?.example === 'string' ? titleField.example : 'A short title for the challenge'}
          maxLength={300}
          disabled={disabled}
          required
        />
        {title && editedTitle === null && (
          <span className="block text-xs text-faint">
            Suggested from {titleField?.label ?? 'the theorem name'}. You can edit it.
          </span>
        )}
      </Field>
      <div className="mt-2.5 font-sans text-[13px] text-muted">
        <span className="block">Description (optional)</span>
        <MarkdownEditor
          label="Description (optional)"
          maxLength={20_000}
          value={description}
          onChange={setDescription}
          preview={preview}
          onPreviewChange={setPreview}
          placeholder="What it says in words, where it comes from, why it is stated this way."
        />
      </div>

      <SectionHeading className="mt-6 mb-1">The market</SectionHeading>
      <DueField value={due} onChange={setDue} disabled={disabled} />
      {depth && <CollateralField depth={depth} disabled={disabled} />}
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
  const selected = verifiers[index];
  return (
    <div className="mt-2.5">
      <div className="flex items-center justify-between gap-2 font-sans text-[13px] text-muted">
        <span>Verifier</span>
        {selected && (
          <Link
            href={verifierPath(selected.slug)}
            target="_blank"
            className="shrink-0 text-xs text-accent hover:underline"
            aria-label={`${selected.name}: details (opens in a new tab)`}
          >
            details ›
          </Link>
        )}
      </div>
      <Select
        aria-label="Verifier"
        className="mt-1"
        value={String(index)}
        onValueChange={(v) => onChange(Number(v))}
        disabled={disabled}
        options={verifiers.map((v, i) => ({
          value: String(i),
          label: (
            <>
              <span className="flex items-baseline gap-2">
                <span className="min-w-0 truncate">{v.name}</span>
                <span className="shrink-0 text-xs font-normal text-muted">
                  {v.card.official ? 'Official' : 'Third-party'}
                </span>
                {v.state === 'preparing' && <span className="shrink-0 text-xs font-normal text-muted">Preparing</span>}
              </span>
              {v.description && (
                <span className="mt-0.5 block truncate text-xs leading-snug font-normal text-subtle">
                  {v.description}
                </span>
              )}
            </>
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
  requireGift = false,
  kept = null,
  depth,
}: {
  problem: { id: string; number: number };
  targets: AnotherTarget[];
  disabled: boolean;
  signedOut: boolean;
  requireGift?: boolean;
  /** What was typed before signing in (`useDraft`), checked by `anotherDraft`. */
  kept?: { challengeId: string; due: string; slug: string } | null;
  /** The collateral to choose (issue #386); without it the market takes the usual one. */
  depth?: DepthChoice;
}) {
  const [index, setIndex] = useState(() => {
    const was = targets.findIndex((t) => t.challengeId === kept?.challengeId);
    return Math.max(0, was >= 0 ? was : targets.findIndex((t) => t.ready));
  });
  const target = targets[index] as AnotherTarget | undefined;
  const [due, setDue] = useDefaultDue(kept?.due || null, target?.dues);
  // No custom URL any more (#171): the slug is always made from the statement and the due date.
  const slug = '';
  const { busy, note, send } = useCreate(requireGift);
  // Said before the button, not after it is refused (issue #388): a market is already due at exactly that time.
  const taken = target !== undefined && due !== '' && dueIsTaken(due, target.dues);
  const disabled = !target?.ready || busy || short;
  const keep = () => target && saveDraft(anotherKey(problem.id), { challengeId: target.challengeId, due, slug });

  function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!target) return;
    void send(
      buildAnotherMarket(
        { challengeId: target.challengeId, problemId: problem.id },
        due,
        slug,
        undefined,
        collateralToAsk(depth),
      ),
      false,
    );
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
      {target && !target.ready && (
        <Note ok={false}>
          {target.deprecated
            ? 'Its verifier is deprecated: it takes no new markets. A newer version of it does, on a new statement.'
            : 'Its verifier takes no new markets right now.'}
        </Note>
      )}

      <SectionHeading className="mt-6 mb-1">The market</SectionHeading>
      <DueField value={due} onChange={setDue} disabled={disabled} />
      {taken && <Note ok={false}>A market on this statement is already due at that time. Pick another due date.</Note>}
      {depth && <CollateralField depth={depth} disabled={disabled} />}
      <OpenButton signedOut={signedOut} keep={keep} disabled={disabled || taken} busy={busy} />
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
        {add ? 'Add a due date' : 'Open a market'}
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
