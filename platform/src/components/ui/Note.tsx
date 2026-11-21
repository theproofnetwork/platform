import { cn } from './cn';

/**
 * One line of feedback under what caused it: green when something worked,
 * red when it did not. An error is announced to screen readers at once.
 */
export function Note({
  ok,
  className,
  ...props
}: React.ComponentProps<'div'> & {
  /** `true` for success, `false` for an error. */
  ok: boolean;
}) {
  return (
    <div
      role={ok ? 'status' : 'alert'}
      className={cn('mt-2 text-[13px]', ok ? 'text-up' : 'text-down', className)}
      {...props}
    />
  );
}
