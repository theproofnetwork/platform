'use client';

import { ChartLine, CirclePlus, FileCheck2, Shield, Trophy, WalletMinimal, type LucideIcon } from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { cn } from './ui';

/** Each tab's icon, so the tabs are told apart at a glance (#78). */
const ICONS: Record<string, LucideIcon> = {
  '/markets': ChartLine,
  '/portfolio': WalletMinimal,
  '/ranking': Trophy,
  '/create': CirclePlus,
  '/submit': FileCheck2,
  '/admin': Shield,
};

/** Whether `pathname` is in a tab: the tab's page or one under it. */
export function inTab(pathname: string, href: string): boolean {
  return pathname === href || pathname.startsWith(`${href}/`);
}

/** The header bar's tabs, each with its icon, the current one marked (`aria-current="page"`, #78's review). */
export function NavTabs({
  links,
  className,
  itemClassName,
}: {
  links: readonly { href: string; label: string; title: string }[];
  className?: string;
  itemClassName?: string;
}) {
  const pathname = usePathname();
  return (
    <div className={className}>
      {links.map((l) => {
        const Icon = ICONS[l.href];
        const current = inTab(pathname, l.href);
        return (
          <Link
            key={l.href}
            href={l.href}
            title={l.title}
            aria-current={current ? 'page' : undefined}
            className={cn(
              'inline-flex items-center gap-1.5',
              current ? 'text-ink underline decoration-1 underline-offset-[6px]' : 'text-ink/65 hover:text-ink',
              itemClassName,
            )}
          >
            {Icon && <Icon aria-hidden="true" strokeWidth={1.5} className="size-4 shrink-0" />}
            {l.label}
          </Link>
        );
      })}
    </div>
  );
}
