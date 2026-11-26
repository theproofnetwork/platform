import type { Metadata } from 'next';
import Link from 'next/link';
import { Button } from '@/components/ui';

export const metadata: Metadata = { title: 'Not found' };

/**
 * A page that doesn't exist, in the site's own layout and colours, with a way
 * home: Next's default 404 had neither (issue #48).
 */
export default function NotFound() {
  return (
    <div className="mx-auto max-w-md py-16 text-center">
      <h1 className="text-2xl">Page not found</h1>
      <p className="mt-3 text-muted">
        There is nothing at this address. It may have moved, or the link may be mistyped.
      </p>
      <div className="mt-6 flex justify-center">
        <Button variant="primary" size="md" asChild>
          <Link href="/">Back to the markets</Link>
        </Button>
      </div>
    </div>
  );
}
