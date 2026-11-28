'use client';

import { useRouter } from 'next/navigation';
import { useRef, useState } from 'react';
import { refusal } from '@/components/orders';
import { Button, ConfirmDialog, Field, Fine, Input, KeyValue, Note, Panel } from '@/components/ui';
import { CURRENCY, money } from '@/lib/format';
import { parseAmount } from '@/lib/money';
import { TRANSFER_MIN_MICRO, TRANSFERS_PER_RECIPIENT_PER_DAY } from '@/lib/transfer-limits';
import { TRANSFER_NOTE_MAX } from '@/lib/transfer-note';

type Result = { ok: boolean; text: string };

/** What the transfer endpoint's refusals mean, to a person. */
const MESSAGES: Record<string, string> = {
  insufficient_balance: 'You don’t have that much.',
  not_found: 'This trader can’t receive money.',
  invalid_recipient: 'You can’t send money to yourself.',
  amount_too_small: `A transfer is at least ${money(TRANSFER_MIN_MICRO)}.`,
  too_many_transfers: `You can send one trader at most ${TRANSFERS_PER_RECIPIENT_PER_DAY} transfers a day. Try again tomorrow.`,
};

/**
 * Send play money to the trader whose profile this is (issue #70), through
 * `POST /api/v1/me/transfers`, after a confirmation: it can't be taken back.
 *
 * One idempotency key per transfer, as an order has: the same one retried
 * after a network error keeps it, so it is sent at most once.
 */
export function SendMoney({ handle, balanceMicro }: { handle: string; balanceMicro: string }) {
  const router = useRouter();
  const [amount, setAmount] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Result | null>(null);
  const key = useRef<{ transfer: string; key: string } | null>(null);

  const balance = BigInt(balanceMicro);
  const parsed = amount.trim() === '' ? null : parseAmount(amount);
  const micro = parsed && 'micro' in parsed ? parsed.micro : null;
  const problem =
    parsed && 'problem' in parsed
      ? parsed.problem
      : micro !== null && micro < TRANSFER_MIN_MICRO
        ? `At least ${money(TRANSFER_MIN_MICRO)}.`
        : micro !== null && micro > balance
          ? `You have ${money(balance)}.`
          : null;
  const ready = micro !== null && problem === null && !busy;

  async function send() {
    if (micro === null) return;
    setBusy(true);
    setResult(null);
    const transfer = `${micro}:${note}`;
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
        router.refresh(); // the balance, here and in the navbar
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
    <Panel title={`Send ${CURRENCY} to @${handle}`} className="mx-auto mt-6 max-w-sm">
      <KeyValue label="You have">
        <span className="font-mono">{money(balance)}</span>
      </KeyValue>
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
        title={micro !== null ? `Send ${money(micro)} to @${handle}?` : 'Send?'}
        description={`It leaves your cash at once and can’t be undone: only @${handle} can send it back.`}
        confirm="Send"
        onConfirm={() => void send()}
      >
        <Button type="button" disabled={!ready}>
          {busy ? '…' : micro !== null && problem === null ? `Send ${money(micro)}` : 'Send'}
        </Button>
      </ConfirmDialog>
      <Fine as="div">Only the two of you see it, under Transfers on your portfolios.</Fine>
      {result && <Note ok={result.ok}>{result.text}</Note>}
    </Panel>
  );
}
