import { cn } from './cn';

/*
 * Booktabs tables, as in a paper: a heavy rule above, a light one under the
 * header, a heavy one below, nothing vertical. The caption goes above:
 * "<b>Table N.</b> …". Wrap a wide one in `ScrollArea`, which shades the edge it scrolls on.
 */

export function Table({ className, ...props }: React.ComponentProps<'table'>) {
  return (
    <table
      className={cn(
        'mt-3 w-full border-collapse border-y-[1.5px] border-ink [&>tbody>tr:hover]:bg-highlight/50',
        className,
      )}
      {...props}
    />
  );
}

export function TableCaption({ className, ...props }: React.ComponentProps<'caption'>) {
  return <caption className={cn('mb-1 text-left font-serif text-[13px] text-subtle', className)} {...props} />;
}

/** The body, set for figures: monospace, never wrapped. */
export function TableBody({ className, ...props }: React.ComponentProps<'tbody'>) {
  return <tbody className={cn('font-mono text-[13px] whitespace-nowrap', className)} {...props} />;
}

/** A header cell; `numeric` right-aligns it over a column of numbers. */
export function Th({ numeric = false, className, ...props }: React.ComponentProps<'th'> & { numeric?: boolean }) {
  return (
    <th
      className={cn(
        'border-b border-ink py-1.5 pr-2 font-serif text-sm font-semibold text-ink',
        numeric ? 'text-right' : 'text-left',
        className,
      )}
      {...props}
    />
  );
}

/** A body cell; `numeric` right-aligns it. */
export function Td({ numeric = false, className, ...props }: React.ComponentProps<'td'> & { numeric?: boolean }) {
  return <td className={cn('py-[5px] pr-2', numeric && 'text-right', className)} {...props} />;
}
