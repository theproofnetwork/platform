'use client';

import { CHECK_MARK_PROBLEM, hasCheckMark } from '@/lib/names';
import { track } from '@/lib/track';
import { useState } from 'react';
import { OnboardingCard } from '@/components/OnboardingCard';
import { Button, Input, Note, UsernameField } from '@/components/ui';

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
  const [name, setName] = useState('');
  const [nameSet, setNameSet] = useState(!needsName);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // A full load, not a client navigation (#331): the navbar sits in the root layout, which a soft navigation and
  // `router.refresh()` keep from the cache (`SignOutButton`, #263), so it went on showing the first handle.
  function leave() {
    window.location.assign(next);
  }

  async function submitName(e: React.FormEvent) {
    e.preventDefault();
    // Said here, before anything is sent: the API refuses it too (`lib/names.ts`).
    if (hasCheckMark(name)) return setError(`Please use ${CHECK_MARK_PROBLEM}.`);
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
    track('finish_step', { target: 'name' });
    if (!needsPassword) return leave();
    // The password comes next, on this page: load it again, so the navbar shows the new name. The page then asks
    // for the password only, as the name is saved.
    window.location.reload();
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
    if (res?.ok || code === 'password_already_set') {
      track('finish_step', { target: 'password' });
      return leave();
    }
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
        <UsernameField email={email} />
        <p className="mb-3 text-muted">
          Signed in as <b className="text-ink">{email}</b>.
        </p>
        {view === 'name' ? (
          <>
            <p className="mb-3 text-sm text-muted">Shown with your trades and comments, and it makes your handle.</p>
            <Input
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
              className="mb-2"
            />
            <Button disabled={busy || !name.trim()}>{busy ? '…' : needsPassword ? 'Continue' : 'Finish'}</Button>
          </>
        ) : (
          <>
            <p className="mb-3 text-sm text-muted">Optional: without one, you sign in with a link we email you.</p>
            <Input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
              minLength={12}
              autoFocus
              name="password"
              autoComplete="new-password"
              placeholder="Choose a password (12+ characters)"
              aria-label="Password"
              className="mb-2"
            />
            <Button disabled={busy || !password}>{busy ? '…' : 'Finish'}</Button>
            <Button
              type="button"
              variant="link"
              className="mt-3 text-sm"
              disabled={busy}
              onClick={() => {
                track('finish_left', { target: 'password' });
                leave();
              }}
            >
              Skip for now
            </Button>
          </>
        )}
        {error && <Note ok={false}>{error}</Note>}
      </form>
    </OnboardingCard>
  );
}
