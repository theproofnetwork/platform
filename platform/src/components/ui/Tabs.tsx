'use client';

import { Tabs as T } from 'radix-ui';
import { cn } from './cn';

/**
 * Tabs in our look, on Radix's primitive (arrow keys between tabs, the
 * panel's labelling): a row of tabs over a rule, the chosen one opened into
 * the panel below like a folder's, or (`variant="underline"`) plain words with
 * the chosen one underlined (a problem's data, issue #77).
 */
export const Tabs = T.Root;

export function TabsList({ className, ...props }: React.ComponentProps<typeof T.List>) {
  return <T.List className={cn('flex', className)} {...props} />;
}

export function TabsTrigger({
  className,
  variant = 'folder',
  ...props
}: React.ComponentProps<typeof T.Trigger> & {
  /** `folder`: the chosen tab opened into the panel, over a rule. `underline`: plain words, the chosen one underlined, no lines around them. */
  variant?: 'folder' | 'underline';
}) {
  return (
    <T.Trigger
      className={cn(
        'cursor-pointer text-[15px] text-muted hover:text-ink',
        'focus-visible:outline-1 focus-visible:outline-ink',
        variant === 'folder'
          ? '-mb-px border border-transparent px-4 py-2 max-sm:py-3 data-[state=active]:border-rule data-[state=active]:border-b-bg data-[state=active]:bg-bg data-[state=active]:text-ink'
          : 'py-1 max-sm:py-2.5 underline-offset-[6px] data-[state=active]:text-ink data-[state=active]:underline',
        className,
      )}
      {...props}
    />
  );
}

export const TabsContent = T.Content;
