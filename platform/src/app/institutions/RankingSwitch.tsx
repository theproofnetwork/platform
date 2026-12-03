import Link from 'next/link';
import { cn } from '@/components/ui';
import { institutionsPath } from '@/lib/institutions';
import { rankingPath } from '@/lib/nav';

/** The two rankings, traders and institutions (#362): links, so it works without JavaScript. */
export function RankingSwitch({ current, className }: { current: 'traders' | 'institutions'; className?: string }) {
  const tab = (key: typeof current, href: string, label: string) => (
    <Link
      href={href}
      aria-current={current === key ? 'page' : undefined}
      className={cn(
        'underline-offset-4',
        current === key ? 'text-ink underline' : 'text-subtle hover:text-ink hover:underline',
      )}
    >
      {label}
    </Link>
  );
  return (
    <nav aria-label="Rankings" className={cn('mb-4 flex justify-center gap-5 font-serif text-[15px]', className)}>
      {tab('traders', rankingPath, 'Traders')}
      {tab('institutions', institutionsPath, 'Institutions')}
    </nav>
  );
}
