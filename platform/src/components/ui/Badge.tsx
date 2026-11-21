import { cn } from './cn';

/** A small framed tag beside a name ("bot"). */
export function Badge({ className, ...props }: React.ComponentProps<'span'>) {
  return (
    <span
      className={cn('border border-rule px-1 font-sans text-[11px] leading-tight text-muted uppercase', className)}
      {...props}
    />
  );
}
