'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { cn } from './ui';

/** Whether `pathname` is in a tab: the tab's page or one under it. */
export function inTab(pathname: string, href: string): boolean {
  return pathname === href || pathname.startsWith(`${href}/`);
}

/** The header bar's tabs, text only (#171), the current one marked (`aria-current="page"`, #78's review). */
export function NavTabs({
  links,
  highlightedHref,
  className,
  itemClassName,
}: {
  links: readonly { href: string; label: string; title: string }[];
  highlightedHref?: string;
  className?: string;
  itemClassName?: string;
}) {
  const pathname = usePathname();
  return (
    <div className={className}>
      {links.map((l) => {
        const current = inTab(pathname, l.href);
        return (
          <Link
            key={l.href}
            href={l.href}
            title={l.href === highlightedHref ? 'You have a free market creation' : l.title}
            aria-current={current ? 'page' : undefined}
            className={cn(
              'inline-flex items-center transition-colors',
              current ? 'font-medium text-ink' : 'text-ink/55 hover:text-ink',
              itemClassName,
            )}
          >
            {l.label}
            {l.href === highlightedHref && (
              <>
                <span aria-hidden="true" className="ml-1.5 font-semibold text-down">
                  %
                </span>
                <span className="sr-only"> (free market available)</span>
              </>
            )}
          </Link>
        );
      })}
    </div>
  );
}
