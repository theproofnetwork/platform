'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useId, useRef, useState } from 'react';
import { refusal } from '@/components/orders';
import { Badge, Button, ConfirmDialog, Field, Fine, Input, KeyValue, Note, Panel } from '@/components/ui';
import { CURRENCY, money } from '@/lib/format';
import { recipientQuery, TRANSFER_DAILY_MAX_MICRO, TRANSFER_MIN_MICRO, transferAmount } from '@/lib/transfer-limits';
import { TRANSFER_NOTE_MAX } from '@/lib/transfer-note';

type Result = { ok: boolean; text: string };

/** A trader the recipient search found: what `GET /api/v1/accounts?q=` answers. */
export interface Recipient {
  handle: string;
  displayName: string;
  isBot: boolean;
  /** Banned by an admin (issue #80): it can still receive. */
  banned?: boolean;
}

/** What the transfer endpoint's refusals mean, to a person. */
const MESSAGES: Record<string, string> = {
  exceeds_sendable: `That is more than you can send: only money you earned, not your grants, and at most ${money(TRANSFER_DAILY_MAX_MICRO)} a day.`,
  not_found: 'There is no trader with that handle.',
  invalid_recipient: 'You can’t send money to yourself.',
  amount_too_small: `A transfer is at least ${money(TRANSFER_MIN_MICRO)}.`,
};

/** Results shown under the recipient field. */
const SHOWN = 8;
/** How long typing pauses before the search runs. */
const DEBOUNCE_MS = 200;

/**
 * Send play money to another trader (issue #70), through
 * `POST /api/v1/me/transfers`, after a confirmation: it can't be taken back.
 * Only earned money can be sent (the balance less the grants), at most
 * `TRANSFER_DAILY_MAX_MICRO` in any 24 hours; the server works that out as
 * `sendableMicro`, and the form checks the amount against it. On a profile the
 * recipient is that trader (`to`); on the portfolio the viewer finds them by
 * handle or name as they type (`GET /api/v1/accounts?q=`), never themselves
 * (`self`).
 *
 * One idempotency key per transfer, as an order has: the same one retried
 * after a network error keeps it, so it is sent at most once.
 */
export function SendMoney({
  to,
  self,
  sendableMicro,
  className,
}: {
  /** The recipient's handle, fixed; without it the form asks whom to send to. */
  to?: string;
  /** The viewer's own handle, left out of the search. */
  self?: string;
  /** What the viewer may send: their balance less their grants (`sendableMicro` on `GET /api/v1/me`). */
  sendableMicro: string;
  className?: string;
}) {
  const router = useRouter();
  const [picked, setPicked] = useState<Recipient | null>(null);
  const [amount, setAmount] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Result | null>(null);
  const key = useRef<{ transfer: string; key: string } | null>(null);

  const handle = to ?? picked?.handle ?? null;
  const sendable = BigInt(sendableMicro);
  const { micro, problem } = transferAmount(amount, sendable);
  const ready = handle !== null && micro !== null && problem === null && !busy;

  async function send() {
    if (micro === null || handle === null) return;
    setBusy(true);
    setResult(null);
    const transfer = `${handle}:${micro}:${note}`;
    if (key.current?.transfer !== transfer) key.current = { transfer, key: crypto.randomUUID() };
    let r: Result;
    try {
      const res = await fetch('/api/v1/me/transfers', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ to: handle, amountMicro: micro.toString(), note, idempotencyKey: key.current.key }),
      });
      const body = await res.json().catch(() => null);
      if (res.ok) {
        r = { ok: true, text: `Sent ${money(micro)} to @${handle}.` };
        key.current = null;
        setAmount('');
        setNote('');
        router.refresh(); // the balance, here and in the navbar, and the portfolio's transfers
      } else {
        const refused = refusal(res.status, body);
        const code = refused.result.code;
        r = { ok: false, text: (code && MESSAGES[code]) ?? refused.result.text };
        if (!refused.keepKey) key.current = null;
        if (refused.refresh) router.refresh();
      }
    } catch {
      r = { ok: false, text: 'Network error. It may or may not have gone through; check your portfolio.' };
    }
    setBusy(false);
    setResult(r);
  }

  return (
    <Panel title={to ? `Send ${CURRENCY} to @${to}` : `Send ${CURRENCY}`} className={className}>
      <KeyValue label="You can send up to">
        <span className="font-mono">{money(sendable)}</span>
      </KeyValue>
      {!to && (
        <RecipientPicker
          self={self}
          picked={picked}
          onPick={(r) => {
            setPicked(r);
            setResult(null);
          }}
        />
      )}
      <Field label={`Amount, in ${CURRENCY}`}>
        <Input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="25" />
      </Field>
      <Field label="Note for them (optional)">
        <Input
          value={note}
          maxLength={TRANSFER_NOTE_MAX}
          onChange={(e) => setNote(e.target.value)}
          placeholder="for the pool, a loan, paying you back…"
        />
      </Field>
      {problem && <Note ok={false}>{problem}</Note>}
      <ConfirmDialog
        title={micro !== null && handle ? `Send ${money(micro)} to @${handle}?` : 'Send?'}
        description={`It leaves your cash at once and can’t be undone: only @${handle} can send it back.`}
        confirm="Send"
        onConfirm={() => void send()}
      >
        <Button type="button" disabled={!ready}>
          {busy ? '…' : micro !== null && problem === null ? `Send ${money(micro)}` : 'Send'}
        </Button>
      </ConfirmDialog>
      <Fine as="div">
        Only money you earned can be sent, not the grants you were given, and at most {money(TRANSFER_DAILY_MAX_MICRO)}{' '}
        in any 24 hours. So if you borrowed money and your cash is now below your grants, you can pay it back only once
        you have earned more. Only the two of you see it, under Transfers on your portfolios.
      </Fine>
      {result && <Note ok={result.ok}>{result.text}</Note>}
    </Panel>
  );
}

/**
 * The "To" field: a trader picked from what matches the typed handle or name,
 * or the one picked, with a way to pick another.
 */
function RecipientPicker({
  self,
  picked,
  onPick,
}: {
  self?: string;
  picked: Recipient | null;
  onPick: (r: Recipient | null) => void;
}) {
  const [query, setQuery] = useState('');
  // The matches, with the search they answer: a newer one may be on its way.
  const [found, setFound] = useState<{ q: string; items: Recipient[] } | null>(null);
  const [failed, setFailed] = useState(false);
  const listId = useId();
  const q = picked ? null : recipientQuery(query);

  useEffect(() => {
    if (q === null) return;
    const abort = new AbortController();
    const timer = setTimeout(async () => {
      setFailed(false);
      try {
        const res = await fetch(`/api/v1/accounts?q=${encodeURIComponent(q)}&limit=${SHOWN + 1}`, {
          signal: abort.signal,
        });
        if (!res.ok) throw new Error(String(res.status));
        const body: { items: Recipient[] } = await res.json();
        setFound({ q, items: body.items.filter((r) => r.handle !== self).slice(0, SHOWN) });
      } catch {
        if (!abort.signal.aborted) setFailed(true);
      }
    }, DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      abort.abort();
    };
  }, [q, self]);

  const shown = q !== null && found?.q === q ? found.items : [];

  if (picked) {
    return (
      <div className="mt-2.5 font-sans text-[13px] text-muted">
        To
        <div className="mt-0.5 flex items-baseline justify-between gap-3 text-sm text-ink">
          <span>
            <bdi>{picked.displayName}</bdi> <span className="text-muted">@{picked.handle}</span>
            {picked.isBot && <Badge className="ml-1.5">agent</Badge>}
          </span>
          <Button variant="quiet" onClick={() => onPick(null)}>
            change
          </Button>
        </div>
      </div>
    );
  }

  return (
    <>
      <Field label="To">
        <Input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="a handle or a name"
          autoComplete="off"
          aria-controls={listId}
        />
      </Field>
      <ul id={listId} aria-label="Traders found" className="mt-1">
        {shown.map((r) => (
          <li key={r.handle}>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="block w-full truncate text-left"
              onClick={() => onPick(r)}
            >
              <bdi className="text-ink">{r.displayName}</bdi> <span className="text-muted">@{r.handle}</span>
              {r.isBot && <span className="text-muted"> (agent)</span>}
              {r.banned && <span className="text-muted"> (banned)</span>}
            </Button>
          </li>
        ))}
      </ul>
      {q !== null && found?.q === q && shown.length === 0 && (
        <Fine as="div">No trader found with that handle or name.</Fine>
      )}
      {q !== null && failed && <Note ok={false}>The search failed. Try again.</Note>}
    </>
  );
}
