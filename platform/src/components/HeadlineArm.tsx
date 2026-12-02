'use client';

import { useEffect } from 'react';
import { HEADLINE_COOKIE, type HeadlineArm } from '@/lib/headline';

/** Keeps the headline arm this visitor was shown (`lib/headline.ts`), for a year, so they see the same one again. */
export function HeadlineArmCookie({ arm }: { arm: HeadlineArm }) {
  useEffect(() => {
    document.cookie = `${HEADLINE_COOKIE}=${arm}; path=/; max-age=${365 * 86_400}; samesite=lax`;
  }, [arm]);
  return null;
}
