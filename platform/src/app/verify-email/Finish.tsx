'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { OnboardingCard } from '@/components/OnboardingCard';
import { ui } from '@/components/ui';

/**
 * What a signed-in account still owes after confirming its address, a view
 * at a time: a name (saved as soon as it is entered), then a password.
 * Whichever is missing is asked for, then the person goes on to `next`.
 */
export function Finish({
  email,
  needsName,
  needsPassword,
  next,
}: {
  email: string;
  needsName: boolean;
  needsPassword: boolean;
  next: string;
}) {
  const router = useRouter();
  const [name, setName] = useState('');
  const [nameSet, setNameSet] = useState(!needsName);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function leave() {
    router.push(next);
    router.refresh();
  }

  async function submitName(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const res = await fetch('/api/v1/me', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ displayName: name }),
    }).catch(() => null);
    if (!res?.ok) {
      setBusy(false);
      return setError('Could not save your name.');
    }
    setNameSet(true);
    if (!needsPassword) return leave();
    setBusy(false);
  }

  async function submitPassword(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const res = await fetch('/api/v1/me/password', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password }),
    }).catch(() => null);
    const code = res?.ok ? null : (await res?.json().catch(() => null))?.error?.code;
    if (res?.ok || code === 'password_already_set') return leave();
    setBusy(false);
    setError(code === 'validation_error' ? 'At least 12 characters.' : 'Could not save your password.');
  }

  const view = !nameSet ? 'name' : 'password';
  return (
    <OnboardingCard title={view === 'name' ? 'Add your name' : 'Set a password'} eyebrow="Finish signing up">
      <form onSubmit={view === 'name' ? submitName : submitPassword}>
        {/* The account's username, for password managers. Without it Safari
            takes the text field before a new password (the name) for the
            username and offers an email address there. */}
        <input type="email" value={email} readOnly hidden autoComplete="username" />
        <p className="mb-3 text-muted">
          Signed in as <b className="text-ink">{email}</b>.
        </p>
        {view === 'name' ? (
          <>
            <p className="mb-3 text-sm text-muted">Shown with your trades and comments, and it makes your handle.</p>
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              required
              maxLength={100}
              name="name"
              autoComplete="name"
              autoCapitalize="words"
              autoFocus
              placeholder="Name"
              aria-label="Name"
              className={ui.input}
            />
            <button className={ui.btn()} disabled={busy || !name.trim()}>
              {busy ? '…' : needsPassword ? 'Continue' : 'Finish'}
            </button>
          </>
        ) : (
          <>
            <p className="mb-3 text-sm text-muted">Optional: without one, you sign in with a link we email you.</p>
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
              minLength={12}
              autoFocus
              autoComplete="new-password"
              placeholder="Choose a password (12+ characters)"
              aria-label="Password"
              className={ui.input}
            />
            <button className={ui.btn()} disabled={busy || !password}>
              {busy ? '…' : 'Finish'}
            </button>
            <button type="button" className={`${ui.linkBtn} mt-3 text-sm`} disabled={busy} onClick={leave}>
              Skip for now
            </button>
          </>
        )}
        {error && <div className={ui.note(false)}>{error}</div>}
      </form>
    </OnboardingCard>
  );
}
