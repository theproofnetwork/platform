import type { ReactNode } from 'react';
import { Button } from './ui';

/**
 * One step of a guided flow, alone in the middle of the page: one question
 * as its heading, and the one thing to do. No step count: the flow is short,
 * and its length depends on where the person came in. The flow
 * (`app/sign-up`, `app/verify-email`) decides the steps; this only sets them.
 */
export function OnboardingCard({
  title,
  eyebrow,
  figure,
  onBack,
  wide = false,
  centered = false,
  children,
}: {
  title: ReactNode;
  /** A small, light line above the question, naming the flow it belongs to. */
  eyebrow?: ReactNode;
  /** An illustration above the question (the tutorial's). */
  figure?: ReactNode;
  /** Shown as "back" when there is a step to go back to. */
  onBack?: () => void;
  /** For a list (the paper search): the home page's width, from the top rather than centred. */
  wide?: boolean;
  /** For a step that only reports how something ended: the title and text centred. */
  centered?: boolean;
  children: ReactNode;
}) {
  return (
    <main
      className={`mx-auto flex min-h-[70vh] w-full flex-col py-10 ${wide ? 'max-w-[880px] justify-start' : 'max-w-[480px] justify-center'} ${centered ? 'text-center' : ''}`}
    >
      {/* Above the question, where it starts: the way back is the first
          thing on the left, as in any step-by-step flow. The row is kept
          without it, so the question does not jump between steps. */}
      <div className="mb-2 min-h-5">
        {onBack && (
          <Button type="button" variant="quiet" className="-ml-1 px-1 font-sans text-sm" onClick={onBack}>
            ← Back
          </Button>
        )}
      </div>
      {figure}
      {eyebrow && <div className="mb-1 font-sans text-sm text-muted">{eyebrow}</div>}
      <h1 className="mb-4 text-[26px] leading-tight font-normal narrow:text-[22px]">{title}</h1>
      {children}
    </main>
  );
}
