'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

export type CopyResult = 'copied' | 'failed' | null;

/**
 * Copies text to the clipboard and remembers for a moment whether that
 * worked: `copied` for 1.5 s, or `failed` (refused, or no clipboard outside a
 * secure context) for 4 s. A repeat copy restarts the timer instead of
 * stacking another. For `CopyField` and `CopyButton`, which announce the
 * result in a `role="status"` line.
 */
export function useCopy(): { result: CopyResult; copy: (text: string) => Promise<void> } {
  const [result, setResult] = useState<CopyResult>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = useCallback(async (text: string) => {
    let ok = true;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      ok = false;
    }
    clearTimeout(timer.current);
    setResult(ok ? 'copied' : 'failed');
    timer.current = setTimeout(() => setResult(null), ok ? 1500 : 4000);
  }, []);
  return { result, copy };
}
