import { Tip } from '@/components/ui';

/**
 * A small "?" that explains one thing, in one line, while the pointer rests on it or it has the keyboard focus (`Tip`).
 * A button, so the keyboard reaches it, named for a screen reader by `label`; it does nothing when pressed.
 */
export function HelpMark({ tip, label }: { tip: string; label: string }) {
  return (
    <Tip content={tip} tap>
      <button
        type="button"
        aria-label={label}
        className="relative ml-1.5 inline-flex size-4 cursor-help items-center justify-center rounded-full border border-rule-strong align-text-bottom font-sans text-[11px] leading-none text-muted max-sm:before:absolute max-sm:before:-inset-3 max-sm:before:content-[''] hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ink"
      >
        ?
      </button>
    </Tip>
  );
}
