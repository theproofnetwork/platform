'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { OnboardingCard } from '@/components/OnboardingCard';
import { TermsNotice } from '@/components/TermsNotice';
import { Button, CodeInput, Fine, Note } from '@/components/ui';
import { TERMS_VERSION } from '@/lib/terms';

/**
 * Approve or decline an agent's sign-in link (`POST /api/v1/agent/link/answer`).
 * With `needsCode` (this browser is on another network than the agent), a
 * warning, and approving takes the code the agent shows. Approving also
 * agrees to the terms of use, as the page says beside the button (#103): the
 * agent will act in the person's name under them.
 */
export function Approve({
  id,
  agent,
  handle,
  approved,
  needsCode,
}: {
  id: string;
  /** What the agent says it is: its own words, so shown as a quote, never as the site's. */
  agent: string;
  handle: string;
  approved: boolean;
  needsCode: boolean;
}) {
  const [state, setState] = useState<'ask' | 'busy' | 'approved' | 'declined' | 'closed'>(
    approved ? 'approved' : 'ask',
  );
  const [error, setError] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const codeInput = useRef<HTMLInputElement>(null);
  // A wrong code: the boxes are emptied, so focus them again for the next try.
  useEffect(() => {
    if (error && state === 'ask') codeInput.current?.focus();
  }, [error, state]);

  // `typed`: the code as just completed, before `code` has caught up with it.
  async function answer(approve: boolean, typed = code) {
    setState('busy');
    setError(null);
    const res = await fetch('/api/v1/agent/link/answer', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(
        approve ? { id, approve, termsVersion: TERMS_VERSION, ...(needsCode ? { code: typed } : {}) } : { id, approve },
      ),
    }).catch(() => null);
    if (res?.ok) return setState(approve ? 'approved' : 'declined');
    const body = await res?.json().catch(() => null);
    if (body?.error?.code === 'link_closed') {
      setError(null);
      return setState('closed');
    }
    setError(body?.error?.message ?? 'Something went wrong. Try again.');
    setCode('');
    setState('ask');
  }

  if (state !== 'ask' && state !== 'busy') {
    const title = { approved: 'Your agent is connected', declined: 'Not connected', closed: 'This link has ended' }[
      state
    ];
    return (
      <OnboardingCard title={title} centered>
        {state === 'approved' && (
          <>
            <p className="text-muted">You can now continue in your agent.</p>
            <Button asChild className="mt-5">
              <Link href="/">Go to home</Link>
            </Button>
          </>
        )}
        {state === 'closed' && <Fine>Ask your agent for a new link.</Fine>}
      </OnboardingCard>
    );
  }
  return (
    <OnboardingCard
      title={
        <>
          Allow {agent ? `“${agent}”` : 'your agent'} on @{handle}?
        </>
      }
    >
      {needsCode && (
        <Note ok={false}>
          This page is on a different network from your agent. Only approve if you asked your agent to connect.
        </Note>
      )}
      <form
        className="mt-4"
        onSubmit={(e) => {
          e.preventDefault();
          void answer(true);
        }}
      >
        {needsCode && (
          <>
            <div className="mt-6 text-center font-sans text-[13px] text-muted">Code from your agent</div>
            <div className="mt-2 mb-6">
              <CodeInput
                value={code}
                ref={codeInput}
                onChange={setCode}
                onComplete={(full) => void answer(true, full)}
                disabled={state === 'busy'}
                length={6}
                groups={[3, 3]}
                charset="letters"
                autoFocus
                aria-label="Code from your agent"
              />
            </div>
          </>
        )}
        <TermsNotice lead="Your agent will act in your name. By allowing it" className="mb-1" />
        <Button type="submit" disabled={state === 'busy' || (needsCode && code.length < 6)}>
          Allow
        </Button>
        <Button type="button" variant="secondary" disabled={state === 'busy'} onClick={() => void answer(false)}>
          Decline
        </Button>
      </form>
      {error && (
        <Note ok={false} className="mt-3">
          {error}
        </Note>
      )}
    </OnboardingCard>
  );
}
