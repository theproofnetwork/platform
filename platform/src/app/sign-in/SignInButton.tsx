'use client';

import { useState } from 'react';
import { authClient } from '@/lib/auth-client';

export function SignInButton() {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function signIn() {
    setPending(true);
    setError(null);
    const { error } = await authClient.signIn.social({ provider: 'github', callbackURL: '/account' });
    // On success the browser is already on its way to GitHub.
    if (error) {
      setError(error.message ?? 'Sign-in failed');
      setPending(false);
    }
  }

  return (
    <>
      <button
        type="button"
        onClick={signIn}
        disabled={pending}
        className="w-full border border-ink bg-ink px-4 py-2 font-sans text-bg hover:opacity-90 disabled:opacity-60"
      >
        {pending ? 'Redirecting…' : 'Continue with GitHub'}
      </button>
      {error && <p className="mt-3 font-sans text-sm text-down">{error}</p>}
    </>
  );
}
