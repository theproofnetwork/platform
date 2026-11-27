'use client';

import { useRouter } from 'next/navigation';
import { useEffect } from 'react';

/** Re-renders the server page every `ms` while the tab is visible: a submission waiting for its verdict. */
export function RefreshWhile({ ms }: { ms: number }) {
  const router = useRouter();
  useEffect(() => {
    const t = setInterval(() => document.visibilityState === 'visible' && router.refresh(), ms);
    return () => clearInterval(t);
  }, [router, ms]);
  return null;
}
