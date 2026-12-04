import Link from 'next/link';
import { cn } from '@/components/ui';
import { tagHref } from '@/lib/tags';

/**
 * A problem's tag (`lib/tags.ts`), linking to the home page's list of the
 * problems with it. `count`: how many have it, shown after the name.
 */
export function TagLink({
  tag,
  count,
  current = false,
  className,
}: {
  tag: string;
  count?: number;
  current?: boolean;
  className?: string;
}) {
  return (
    <Link
      href={tagHref(tag)}
      aria-current={current ? 'true' : undefined}
      className={cn(
        'inline-block border px-1.5 py-px leading-snug whitespace-nowrap max-sm:py-1.5',
        current ? 'border-ink text-ink' : 'border-rule text-muted hover:border-ink hover:text-ink',
        className,
      )}
    >
      {tag}
      {count !== undefined && <span className="ml-1 opacity-70">{count}</span>}
    </Link>
  );
}
