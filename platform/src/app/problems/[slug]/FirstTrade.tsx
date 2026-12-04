'use client';

import { useState } from 'react';
import { CopyField, Dialog, DialogContent, DialogTitle } from '@/components/ui';
import { ShareButtons } from '@/components/ShareDialog';
import { IncludeImage, SystemShareButton, useSharePlan } from '@/components/ShareParts';
import { postText } from '@/lib/share';
import { track } from '@/lib/track';
import { plainTitle } from '@/lib/title-math';

/** Set once the first-trade screen has shown in this browser: it shows once, never again (#171). */
export const FIRST_TRADE_KEY = 'qedmarket:first-trade';

/** Whether this browser has not yet shown the first-trade screen; false wherever storage can't be read. */
export function firstTradeDue(): boolean {
  try {
    return window.localStorage.getItem(FIRST_TRADE_KEY) === null;
  } catch {
    return false;
  }
}

export function markFirstTradeShown(): void {
  try {
    window.localStorage.setItem(FIRST_TRADE_KEY, new Date().toISOString());
  } catch {
    // Private mode: it may show again, which is harmless.
  }
}

/** What a first trade says, to copy or post: "I bet that … will be proved by …. What do you think?" */
export function firstTradeStatement(t: { side: 'yes' | 'no'; title: string; due: string }): string {
  return t.side === 'yes'
    ? `I bet that ${plainTitle(t.title)} will be proven in Lean by ${t.due}. What do you think?`
    : `I bet that ${plainTitle(t.title)} won't be proven in Lean by ${t.due}. What do you think?`;
}

const COLORS = ['#1a7f37', '#b31b1b', '#1f4e8c', '#1d1d1d', '#c9a227'];

/** A short burst of paper, drawn in CSS; still for anyone who asks for reduced motion. */
function Confetti() {
  return (
    <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 top-0 h-0 overflow-visible">
      {Array.from({ length: 28 }, (_, i) => (
        <span
          key={i}
          className="confetti-piece"
          style={
            {
              left: `${(i * 37) % 100}%`,
              background: COLORS[i % COLORS.length],
              '--dx': `${((i * 53) % 120) - 60}px`,
              '--r': `${(i * 97) % 720}deg`,
              animationDelay: `${(i % 7) * 40}ms`,
            } as React.CSSProperties
          }
        />
      ))}
    </div>
  );
}

/**
 * After a person's first trade (#171): congratulations, with confetti, and what they bet as a sentence to
 * copy, or post on X or LinkedIn (on a phone WhatsApp and its share sheet too), linking the problem. The text shows once:
 * in the field it is copied from. "Include image" is the share dialog's (#383). Shown once per browser (`FIRST_TRADE_KEY`).
 */
export function FirstTradeDialog({
  trade,
  onClose,
}: {
  trade: {
    side: 'yes' | 'no';
    title: string;
    due: string;
    url: string;
    /** The problem's picture (a path on this site) and its file's name without `.png`: without it, no "Include image". */
    image?: { path: string; fileName: string };
  } | null;
  onClose: () => void;
}) {
  const statement = trade ? firstTradeStatement(trade) : '';
  // Off at first: the screen is about the bet, and the picture is one tap more.
  const [withImage, setWithImage] = useState(false);
  const plan = useSharePlan();
  return (
    <Dialog open={trade !== null} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="w-[min(460px,calc(100vw-32px))] overflow-visible text-center">
        <Confetti />
        <DialogTitle className="mt-2 font-serif text-2xl font-normal">Your first trade</DialogTitle>
        <p className="mt-1 text-sm text-muted">
          Congratulations: you&apos;re in the market. Tell people what you think.
        </p>
        <div className="mt-5 text-left">
          <CopyField
            wrap
            value={trade ? postText(statement, trade.url) : ''}
            onCopied={() => track('share_copied', { target: 'link', variant: 'first_trade' })}
          />
        </div>
        {trade && (
          <ShareButtons
            text={statement}
            url={trade.url}
            services={plan.whatsapp ? ['x', 'linkedin', 'whatsapp'] : ['x', 'linkedin']}
            variant="first_trade"
            className="mt-4"
          >
            {plan.system && (
              <SystemShareButton
                title="Your first trade"
                text={statement}
                url={trade.url}
                image={trade.image && withImage ? trade.image : null}
                variant="first_trade"
              />
            )}
          </ShareButtons>
        )}
        {trade?.image && (
          <div className="mt-4 text-left">
            <IncludeImage
              imagePath={trade.image.path}
              fileName={trade.image.fileName}
              alt={plainTitle(trade.title)}
              checked={withImage}
              onCheckedChange={setWithImage}
              variant="first_trade"
            />
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
