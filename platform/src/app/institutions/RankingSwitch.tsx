import Link from 'next/link';
import { cn } from '@/components/ui';
import { institutionsPath } from '@/lib/institutions';
import { rankingPath } from '@/lib/nav';

/**
 * The two rankings, traders and institutions (#362): links, so it works without JavaScript. `children` come after them
 * in the row: the share button (#361).
 */
export function RankingSwitch({
  current,
  className,
  children,
}: {
  current: 'traders' | 'institutions';
  className?: string;
  children?: React.ReactNode;
}) {
  const tab = (key: typeof current, href: string, label: string) => (
    <Link
      href={href}
      aria-current={current === key ? 'page' : undefined}
      className={cn(
        'underline-offset-4 max-sm:-my-2.5 max-sm:py-2.5',
        current === key ? 'text-ink underline' : 'text-subtle hover:text-ink hover:underline',
      )}
    >
      {label}
    </Link>
  );
  return (
    <nav
      aria-label="Rankings"
      className={cn('mb-4 flex items-center justify-center gap-5 font-serif text-[15px]', className)}
    >
      {tab('traders', rankingPath, 'Traders')}
      {tab('institutions', institutionsPath, 'Institutions')}
      {children}
    </nav>
  );
}
