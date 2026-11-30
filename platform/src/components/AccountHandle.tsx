'use client';

import { BadgeCheck } from 'lucide-react';
import { cn, Tip } from '@/components/ui';

/** What the official tick means, shown at once on hover or focus (#78, #244). */
export const OFFICIAL_ACCOUNT_TITLE = 'Official: the platform’s own account or an admin, on the qedmarket team';

/**
 * The official tick beside an account: only for the platform's own account, @qedmarket, and the admins (`official`,
 * from `is_platform or is_admin`, never from a handle or name; #78, #244). Nothing for anyone else.
 */
export function AccountTick({ official, className }: { official: boolean; className?: string }) {
  if (!official) return null;
  return (
    <Tip content={OFFICIAL_ACCOUNT_TITLE}>
      <span tabIndex={0} className={cn('inline-flex self-center align-[-0.15em]', className)}>
        <BadgeCheck aria-label="official account" strokeWidth={1.75} className="size-[1.1em] text-accent" />
      </span>
    </Tip>
  );
}

/** `@handle`, with the official tick when it is the platform's own account (#78). */
export function AccountHandle({
  handle,
  official,
  className,
}: {
  handle: string;
  official: boolean;
  className?: string;
}) {
  return (
    <span className={cn('inline-flex items-baseline gap-1', className)}>
      @{handle}
      <AccountTick official={official} />
    </span>
  );
}
