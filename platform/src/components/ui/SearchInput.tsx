'use client';

import type { FormEvent } from 'react';
import { Input } from './Input';
import { cn } from './cn';

/**
 * A search box (`Input` with `type="search"`) that submits its form when its
 * clear button (the browser's ×) empties it, so the results follow. Typing or
 * deleting down to nothing does not: only a clear, which the browser sends as
 * an input event without an `inputType`. From acceptodds.
 */
export function SearchInput({ className, ...props }: Omit<React.ComponentProps<'input'>, 'type' | 'onInput'>) {
  function onInput(e: FormEvent<HTMLInputElement>) {
    const input = e.currentTarget;
    const native = e.nativeEvent as Partial<InputEvent>;
    if (input.value === '' && !native.inputType) input.form?.requestSubmit();
  }
  return <Input {...props} type="search" onInput={onInput} className={cn('min-w-0 flex-1', className)} />;
}
