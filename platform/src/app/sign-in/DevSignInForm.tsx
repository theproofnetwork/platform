'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { authClient } from '@/lib/auth-client';

/** The shared dev admin's password sign-in. Rendered only with `ENABLE_DEV_LOGIN=1` (`server/dev-account.ts`). */
export function DevSignInForm({ email }: { email: string }) {
  const router = useRouter();
  const [password, setPassword] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function signIn(event: React.FormEvent) {
    event.preventDefault();
    setPending(true);
    setError(null);
    const { error } = await authClient.signIn.email({ email, password, callbackURL: '/account' });
    if (error) {
      setError(error.message ?? 'Sign-in failed');
      setPending(false);
      return;
    }
    router.push('/account');
    router.refresh();
  }

  return (
    <form onSubmit={signIn} className="border border-rule p-3 font-sans text-sm">
      <p className="text-muted">
        Dev login: <span className="font-mono">{email}</span>
      </p>
      <label className="mt-2 block">
        <span className="sr-only">Password</span>
        <input
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          placeholder="Password"
          className="w-full border border-rule bg-bg px-3 py-2"
          required
        />
      </label>
      <button
        type="submit"
        disabled={pending}
        className="mt-2 w-full border border-ink px-4 py-2 hover:bg-ink hover:text-bg disabled:opacity-60"
      >
        {pending ? 'Signing in…' : 'Sign in as dev'}
      </button>
      {error && <p className="mt-2 text-down">{error}</p>}
    </form>
  );
}
