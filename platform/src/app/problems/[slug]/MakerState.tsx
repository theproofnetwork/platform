'use client';

import { useId, useState } from 'react';
import { Button, cn } from '@/components/ui';
import { describeMaker, type MakerStateInfo } from '@/lib/maker-state';

const DOT = { ok: 'bg-up', quiet: 'bg-faint', busy: 'bg-accent' } as const;

/**
 * What the market maker is doing with its book, in one line with its reason a tap away (issue #219, #7.1 of the
 * spec): "Maker quotes the whole book", "Maker has stepped back", "Maker is coming back". The reason opens under the
 * line instead of in a tooltip, so a phone gets it too. The words are `lib/maker-state.ts`'s.
 */
export function MakerState({ state, className }: { state: MakerStateInfo; className?: string }) {
  const [open, setOpen] = useState(false);
  const reasonId = useId();
  const { text, tone, reason } = describeMaker(state);
  return (
    <div className={cn('font-sans text-[13px]', className)}>
      <div className="flex flex-wrap items-center gap-x-1.5">
        <span aria-hidden className={cn('size-2 shrink-0 rounded-full', DOT[tone])} />
        <span className="text-ink">{text}</span>
        <Button
          variant="quiet"
          size="text"
          aria-expanded={open}
          aria-controls={reasonId}
          // 44 px tall on a phone, though it reads as a small word.
          className="px-1.5 text-[13px] underline decoration-dotted underline-offset-2 max-sm:min-h-11"
          onClick={() => setOpen((v) => !v)}
        >
          {open ? 'Hide' : 'Why?'}
        </Button>
      </div>
      {open && (
        <p id={reasonId} className="mt-0.5 text-muted">
          {reason}
        </p>
      )}
    </div>
  );
}
