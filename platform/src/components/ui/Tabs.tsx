'use client';

import { Tabs as T } from 'radix-ui';
import { cn } from './cn';

/**
 * Tabs in our look, on Radix's primitive (arrow keys between tabs, the
 * panel's labelling): a row of tabs over a rule, the chosen one opened into
 * the panel below like a folder's (a problem's data, issue #77).
 */
export const Tabs = T.Root;

export function TabsList({ className, ...props }: React.ComponentProps<typeof T.List>) {
  return <T.List className={cn('flex', className)} {...props} />;
}

export function TabsTrigger({ className, ...props }: React.ComponentProps<typeof T.Trigger>) {
  return (
    <T.Trigger
      className={cn(
        '-mb-px cursor-pointer border border-transparent px-4 py-2 text-[15px] text-muted hover:text-ink',
        'focus-visible:outline-1 focus-visible:outline-ink',
        'data-[state=active]:border-rule data-[state=active]:border-b-bg data-[state=active]:bg-bg data-[state=active]:text-ink',
        className,
      )}
      {...props}
    />
  );
}

export const TabsContent = T.Content;
