'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useTransition } from 'react';
import { Button } from '@/components/ui';

/**
 * Infinite scroll (#243): the "more →" link at the end of a list, followed on its own once it comes within a
 * screen of the viewport. Following it re-renders the page with a longer list, so the rows already shown stay and
 * the new ones are added below; the URL holds how many are shown, so a reload or the back button lands on the same
 * list. Without JavaScript it is a plain link.
 */
export function LoadMore({ href, shown }: { href: string; shown: number }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const ref = useRef<HTMLAnchorElement>(null);
  // The href already followed, so the observer asks for each page once.
  const requested = useRef<string | null>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting) || requested.current === href) return;
        requested.current = href;
        startTransition(() => router.replace(href, { scroll: false }));
      },
      { rootMargin: '0px 0px 100% 0px' },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [href, router]);

  return (
    <nav aria-label="Pages" className="mt-3 flex justify-center font-serif text-sm">
      <Button asChild variant="quiet">
        <Link ref={ref} href={href} rel="next" scroll={false} aria-busy={pending}>
          {pending ? 'loading…' : 'more →'}
        </Link>
      </Button>
      <span className="sr-only" role="status">
        {shown} markets shown
      </span>
    </nav>
  );
}
