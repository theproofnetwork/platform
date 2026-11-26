'use client';

import { Fragment } from 'react';
import { OTPInput, REGEXP_ONLY_DIGITS, REGEXP_ONLY_DIGITS_AND_CHARS, type SlotProps } from 'input-otp';

/**
 * A one-time code as a row of boxes, one character each: shadcn's
 * `InputOTP`, in our tokens. Underneath it is one real, invisible `<input>`
 * (`input-otp`), so pasting the whole code, the phone's "from Messages/Mail"
 * suggestion and password managers all fill it at once, and deleting or
 * moving the cursor works as in any field. Anything outside the code's
 * characters is refused, and a pasted code with spaces or dashes is cleaned
 * first.
 *
 * `digits` (the default) for a mailed 6-digit code; `letters` for one of
 * letters and digits, as an agent shows (`K7Q-2MX`), upper-cased as typed.
 * `groups` splits the boxes with a dash, as the code is written: `[3, 3]`.
 */
export function CodeInput({
  value,
  onChange,
  onComplete,
  length = 6,
  groups = [length],
  charset = 'digits',
  autoFocus,
  disabled,
  ref,
  'aria-label': ariaLabel = 'Code',
}: {
  value: string;
  onChange: (value: string) => void;
  /** When the last digit is in, typed or pasted. */
  onComplete?: (value: string) => void;
  length?: number;
  /** Boxes per group, summing to `length`; a dash between groups. */
  groups?: number[];
  charset?: 'digits' | 'letters';
  autoFocus?: boolean;
  disabled?: boolean;
  /** The real input, to focus it again. */
  ref?: React.Ref<HTMLInputElement>;
  'aria-label'?: string;
}) {
  const letters = charset === 'letters';
  return (
    <OTPInput
      ref={ref}
      value={value}
      onChange={letters ? (v) => onChange(v.toUpperCase()) : onChange}
      onComplete={onComplete && (letters ? (v: string) => onComplete(v.toUpperCase()) : onComplete)}
      maxLength={length}
      pattern={letters ? REGEXP_ONLY_DIGITS_AND_CHARS : REGEXP_ONLY_DIGITS}
      pasteTransformer={(text) => text.replace(letters ? /[^0-9a-z]/gi : /\D/g, '').toUpperCase()}
      inputMode={letters ? 'text' : 'numeric'}
      autoCapitalize={letters ? 'characters' : undefined}
      spellCheck={false}
      autoComplete="one-time-code"
      autoFocus={autoFocus}
      disabled={disabled}
      aria-label={ariaLabel}
      containerClassName="my-2 flex items-center justify-center has-disabled:opacity-50"
      render={({ slots }) => (
        <div className="flex items-center">
          {groups.map((size, g) => {
            const start = groups.slice(0, g).reduce((a, b) => a + b, 0);
            return (
              <Fragment key={g}>
                {g > 0 && (
                  <div aria-hidden className="w-10 text-center font-mono text-xl text-faint">
                    -
                  </div>
                )}
                <div className="flex">
                  {slots.slice(start, start + size).map((slot, i) => (
                    <Slot key={i} {...slot} />
                  ))}
                </div>
              </Fragment>
            );
          })}
        </div>
      )}
    />
  );
}

/** One box: its digit, or the blinking caret where the next one goes. */
function Slot({ char, hasFakeCaret, isActive }: SlotProps) {
  return (
    <div
      className={`relative -ml-px flex h-11 w-10 items-center justify-center border bg-white font-mono text-xl text-ink first:ml-0 narrow:h-12 narrow:w-11 ${
        isActive ? 'z-10 border-ink outline outline-ink' : 'border-rule-strong'
      }`}
    >
      {char}
      {hasFakeCaret && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
          <div className="h-5 w-px animate-caret-blink bg-ink" />
        </div>
      )}
    </div>
  );
}
