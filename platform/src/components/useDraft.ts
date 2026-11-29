'use client';

import { useEffect, useState } from 'react';
import { takeDraft, takeParam } from '@/lib/drafts';

/**
 * The draft kept under `key` before sign-in (`lib/drafts.ts`), checked by
 * `check`, once the page is in the browser; `null` until then, without one,
 * or with `key` null (signed out: nothing to restore yet). Taken from
 * storage when read, so it fills the form once. The form it fills is
 * remounted with it (a `key` on the form), and never sent by itself.
 */
export function useDraft<T>(key: string | null, check: (data: unknown) => T | null): T | null {
  const [kept, setKept] = useState<T | null>(null);
  useEffect(() => {
    if (key === null) return;
    // Taken in the timeout, not the effect: a cancelled first run (React's strict mode) must not lose it.
    const t = setTimeout(() => {
      const found = takeDraft(key, check);
      if (found !== null) setKept(found);
    }, 0);
    return () => clearTimeout(t);
    // `check` is a plain function of the data; the key alone decides what is read.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return kept;
}

/** The value of `?name=` in the page's address once it is in the browser, taken off it; `null` until then or with `enabled` false. */
export function useTakenParam(name: string, enabled: boolean): string | null {
  const [value, setValue] = useState<string | null>(null);
  useEffect(() => {
    if (!enabled) return;
    const t = setTimeout(() => {
      const v = takeParam(name);
      if (v !== null) setValue(v);
    }, 0);
    return () => clearTimeout(t);
  }, [name, enabled]);
  return value;
}
