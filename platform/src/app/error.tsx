'use client';

import Link from 'next/link';
import { useEffect } from 'react';
import { Button } from '@/components/ui';
import { reportError } from '@/lib/report-error';

/**
 * What a page shows when rendering it fails. The error goes to the analytics
 * as a `render` error (`lib/report-error.ts`); a server-side one arrives here
 * only with its digest, which matches the `request_error` line in the server
 * log (`instrumentation.ts`).
 */
export default function PageError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => {
    reportError(error, 'render', error.digest);
  }, [error]);
  return (
    <div className="mx-auto max-w-md py-16 text-center">
      <h1 className="text-2xl">Something went wrong</h1>
      <p className="mt-3 text-muted">
        This page failed to load. Trying again usually helps; if it doesn&apos;t, the error has been noted.
      </p>
      {error.digest && <p className="mt-2 font-mono text-xs text-faint">Reference: {error.digest}</p>}
      <div className="mt-6 flex justify-center gap-3">
        <Button variant="primary" size="md" onClick={reset}>
          Try again
        </Button>
        <Button variant="subtle" size="md" asChild>
          <Link href="/">Home</Link>
        </Button>
      </div>
    </div>
  );
}
