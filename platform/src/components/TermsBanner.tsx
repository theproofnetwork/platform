'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useState } from 'react';
import { TERMS_VERSION } from '@/lib/terms';
import { AUTH_PAGES } from '@/lib/return-to';
import { Banner, Button, Note } from './ui';

/**
 * Asks a signed-in person to agree to the terms of use in force, once
 * (issue #103): when they never agreed to any (an account made by a sign-in
 * link or an agent's code) or only to an earlier version. "I agree" stores
 * it through `POST /api/v1/me/terms`, and the banner is gone for good. Nothing
 * else is blocked meanwhile, and API keys never are.
 */
export function TermsBanner({ prompt }: { prompt: 'first' | 'changed' | null }) {
  const pathname = usePathname();
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [agreed, setAgreed] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!prompt || agreed || AUTH_PAGES.includes(pathname)) return null;

  async function agree() {
    setBusy(true);
    setError(null);
    const res = await fetch('/api/v1/me/terms', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: TERMS_VERSION }),
    }).catch(() => null);
    setBusy(false);
    if (res?.ok) {
      setAgreed(true);
      router.refresh();
      return;
    }
    const json = await res?.json().catch(() => null);
    // A newer version came out since this page loaded: show it.
    if (json?.error?.code === 'terms_outdated') return router.refresh();
    setError(res ? (json?.error?.message ?? 'Something went wrong.') : 'Network error. Try again.');
  }

  return (
    <Banner aria-label="Terms of use">
      <span>
        {prompt === 'changed'
          ? 'Our terms of use have changed since you agreed to them.'
          : 'Please read our terms of use and privacy notice, and agree to them.'}{' '}
        <Link href="/terms" className="font-semibold">
          Read the terms
        </Link>{' '}
        · <Link href="/privacy">Privacy</Link>
      </span>
      <span className="flex-1" />
      <Button variant="secondary" size="sm" onClick={agree} disabled={busy}>
        {busy ? 'Saving…' : 'I agree'}
      </Button>
      {error && (
        <Note ok={false} className="mt-0 basis-full">
          {error}
        </Note>
      )}
    </Banner>
  );
}
