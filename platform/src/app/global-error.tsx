'use client';

import { useEffect } from 'react';
import { reportError } from '@/lib/report-error';
import './globals.css';

/**
 * What shows when the root layout itself fails, in place of it, so it brings
 * its own `<html>` and styles. The layout loads the tracker, so here it may
 * never have loaded: the report waits for it a while and is then dropped
 * (`lib/report-error.ts`). The server's `request_error` line has the digest.
 */
export default function GlobalError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => {
    reportError(error, 'render', error.digest);
  }, [error]);
  return (
    <html lang="en">
      <body>
        <div className="mx-auto max-w-md px-4 py-16 text-center">
          <h1 className="text-2xl">Something went wrong</h1>
          <p className="mt-3 text-muted">The site failed to load. Please try again in a moment.</p>
          {error.digest && <p className="mt-2 font-mono text-xs text-faint">Reference: {error.digest}</p>}
          <button
            type="button"
            onClick={reset}
            className="mt-6 bg-ink px-3 py-1.5 font-sans text-sm font-semibold text-white"
          >
            Try again
          </button>
        </div>
      </body>
    </html>
  );
}
