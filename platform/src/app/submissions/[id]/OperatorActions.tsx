'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { Button, ConfirmDialog, Fine, Note, Panel } from '@/components/ui';

/**
 * For admins, on a stalled submission's page (issue #109): retry it or give up
 * on it, through `POST /submissions/{id}/retry` and `/give-up`.
 */
export function OperatorActions({ id }: { id: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  async function act(action: 'retry' | 'give-up') {
    setBusy(true);
    setNote(null);
    try {
      const res = await fetch(`/api/v1/submissions/${id}/${action}`, { method: 'POST' });
      if (res.ok) {
        router.refresh();
      } else {
        const body = await res.json().catch(() => null);
        setNote(body?.error?.message ?? `Refused (${res.status}).`);
      }
    } catch {
      setNote('The request failed. Check your connection and try again.');
    }
    setBusy(false);
  }

  return (
    <Panel title="Operator" className="mt-4">
      <p className="text-muted">
        It failed on our side too often and holds open every market it counts for. Retry runs it again, paid by its
        author; give up ends it as couldn’t finish (abandoned), and its markets settle without it.
      </p>
      <div className="mt-3 flex flex-wrap gap-3">
        <Button variant="outline" disabled={busy} onClick={() => void act('retry')}>
          Retry
        </Button>
        <ConfirmDialog
          title="Give up on this submission?"
          description="It ends as couldn’t finish, reason abandoned. A market past its due date that it held may resolve NO at once. This can’t be undone."
          confirm="Give up"
          onConfirm={() => void act('give-up')}
        >
          <Button variant="outline" disabled={busy}>
            Give up
          </Button>
        </ConfirmDialog>
      </div>
      {note && <Note ok={false}>{note}</Note>}
      <Fine>Only admins see this.</Fine>
    </Panel>
  );
}
