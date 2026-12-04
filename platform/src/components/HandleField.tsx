'use client';

import { useEffect, useId, useState } from 'react';
import { Input, Note } from '@/components/ui';
import { HANDLE_CHECK_DEBOUNCE_MS, handleFeedback, type HandleAnswer, type HandleFeedback } from '@/lib/handle-check';
import { handleShapeProblem, HANDLE_MAX, normaliseHandle } from '@/lib/handles';

/**
 * What the check of a handle says about what is typed (#360): asks `GET /api/v1/handles/<handle>` a moment after the
 * last keystroke, drops the answer of a handle that has been typed over, and turns it into words
 * (`handleFeedback`). A handle with a bad shape is judged without asking. Never the authority: the form's own request
 * can still be refused, e.g. when someone took the handle in between.
 */
export function useHandleFeedback(typed: string, current: string | null): HandleFeedback {
  const handle = normaliseHandle(typed);
  // Only a handle that is worth asking about: not empty, not the account's own, not one that is plainly malformed.
  const ask = handle && handle !== current && handleShapeProblem(handle) === null ? handle : null;
  // The newest answer, with the handle it is for: a newer keystroke may have made it stale.
  const [answer, setAnswer] = useState<HandleAnswer | null>(null);
  const [failed, setFailed] = useState<string | null>(null);

  useEffect(() => {
    if (ask === null) return;
    const abort = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const res = await fetch(`/api/v1/handles/${encodeURIComponent(ask)}`, { signal: abort.signal });
        if (!res.ok) throw new Error(String(res.status));
        setAnswer((await res.json()) as HandleAnswer);
        setFailed(null);
      } catch {
        if (!abort.signal.aborted) setFailed(ask);
      }
    }, HANDLE_CHECK_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      abort.abort();
    };
  }, [ask]);

  return handleFeedback(typed, current, answer, failed === ask && ask !== null);
}

/** The handle field of a form: `@`, the field, and the check's line under it. */
export function HandleField({
  value,
  onChange,
  feedback,
  autoFocus,
  className,
}: {
  value: string;
  onChange: (value: string) => void;
  feedback: HandleFeedback;
  autoFocus?: boolean;
  className?: string;
}) {
  const hint = useId();
  return (
    <div className={className}>
      <div className="flex items-center gap-1.5">
        <span aria-hidden="true" className="font-mono text-muted">
          @
        </span>
        <Input
          value={value}
          onChange={(e) => onChange(e.target.value)}
          maxLength={HANDLE_MAX + 1}
          name="handle"
          autoComplete="off"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          autoFocus={autoFocus}
          placeholder="handle"
          aria-label="Handle"
          aria-describedby={hint}
          aria-invalid={feedback.kind === 'taken' || feedback.kind === 'invalid'}
          className="font-mono"
        />
      </div>
      <div id={hint} aria-live="polite">
        {feedback.kind === 'none' ? null : feedback.kind === 'free' ? (
          <Note ok>{feedback.text}</Note>
        ) : feedback.kind === 'taken' || feedback.kind === 'invalid' ? (
          <Note ok={false}>{feedback.text}</Note>
        ) : (
          <div className="mt-2 text-[13px] text-muted">{feedback.text}</div>
        )}
      </div>
    </div>
  );
}
