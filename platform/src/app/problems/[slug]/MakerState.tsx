'use client';

import { useId, useState } from 'react';
import { cn } from '@/components/ui';
import { describeMaker, type MakerStateInfo } from '@/lib/maker-state';

const DOT = { ok: 'bg-up', quiet: 'bg-faint', busy: 'bg-accent' } as const;

/**
 * What the market maker is doing with its book, as one small line above the book (issue #219, 7.1 of the spec):
 * "Market maker: quoting the whole book", "Market maker: stepped back", "Market maker: coming back". The "?" opens the
 * reason under the line instead of in a tooltip, so a phone gets it too. The words are `lib/maker-state.ts`'s.
 */
export function MakerState({ state, className }: { state: MakerStateInfo; className?: string }) {
  const [open, setOpen] = useState(false);
  const reasonId = useId();
  const { text, tone, reason } = describeMaker(state);
  return (
    <div className={cn('font-sans text-xs', className)}>
      <div className="flex flex-wrap items-center gap-x-1.5">
        <span aria-hidden className={cn('size-1.5 shrink-0 rounded-full', DOT[tone])} />
        <span className="text-muted">
          Market maker: <span className="text-ink">{text.charAt(0).toLowerCase() + text.slice(1)}</span>
        </span>
        <button
          type="button"
          aria-expanded={open}
          aria-controls={reasonId}
          aria-label={open ? 'Hide the reason' : 'Why is the market maker like this?'}
          // 44 px tall on a phone, though it reads as a small mark.
          className="inline-flex size-4 items-center justify-center rounded-full border border-rule text-[10px] text-muted hover:text-ink max-sm:min-h-11 max-sm:min-w-11 max-sm:border-0"
          onClick={() => setOpen((v) => !v)}
        >
          ?
        </button>
      </div>
      {open && (
        <p id={reasonId} className="mt-0.5 text-muted">
          {reason}
        </p>
      )}
    </div>
  );
}
