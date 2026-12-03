'use client';

import { useState } from 'react';
import { track } from '@/lib/track';
import { hasSubaddress, SUBADDRESS_REFUSED } from '@/lib/email-address';
import { NOT_ADMITTED } from '@/lib/contact';
import { ContactText } from './ContactText';
import { Button, Input, Note } from './ui';

/**
 * Sign up (`POST /onboarding`): mails a link and a code, for a new address
 * or one with an account alike. A `+tag` is refused before sending. The
 * sentence to show, or `null` once sent.
 */
export async function sendSignUp(body: { email: string; next?: string }): Promise<string | null> {
  if (hasSubaddress(body.email)) {
    track('signup_refused', { reason: 'subaddress' });
    return SUBADDRESS_REFUSED;
  }
  const res = await fetch('/api/v1/onboarding', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }).catch(() => null);
  if (res?.ok) {
    track('signup_submitted');
    return null;
  }
  if (!res) return 'Network error. Try again.';
  const json = await res.json().catch(() => null);
  const code = json?.error?.code;
  track('signup_refused', { reason: String(code ?? res.status) });
  if (code === 'email_domain_not_allowed') return NOT_ADMITTED;
  // The budget is per address and refills over a day (`server/onboarding.ts`), not in a moment.
  if (code === 'rate_limited')
    return 'We have sent this address too many mails today. Open the link in the newest one, or try again in a few hours.';
  return json?.error?.message ?? 'Something went wrong.';
}

/** The institutional email, sent to `POST /onboarding`. `children` sit above the field, `footer` under the button. */
export function SignUpEmail({
  next,
  onSent,
  submit,
  autoFocus,
  className,
  children,
  footer,
}: {
  next?: string;
  onSent: (email: string) => void;
  /** The button's label. */
  submit: string;
  autoFocus?: boolean;
  className?: string;
  children?: React.ReactNode;
  footer?: React.ReactNode;
}) {
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  return (
    <form
      className={className}
      onSubmit={async (e) => {
        e.preventDefault();
        const address = email.trim();
        setBusy(true);
        setError(null);
        const refused = await sendSignUp({ email: address, next });
        setBusy(false);
        if (refused) return setError(refused);
        onSent(address);
      }}
    >
      {children}
      <Input
        type="email"
        value={email}
        onChange={(e) => setEmail(e.target.value)}
        required
        autoFocus={autoFocus}
        autoComplete="email"
        placeholder="Institutional email"
        aria-label="Institutional email"
        className="mb-2"
      />
      <Button disabled={busy || !email.trim()}>{busy ? 'Sending…' : submit}</Button>
      {error && (
        <Note ok={false}>
          <ContactText text={error} />
        </Note>
      )}
      {footer}
    </form>
  );
}
