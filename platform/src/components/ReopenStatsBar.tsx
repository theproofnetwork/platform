'use client';

import { useRouter } from 'next/navigation';
import { useState, useSyncExternalStore } from 'react';
import { hasClosedCookie, REOPEN_COOKIE } from '@/lib/stats-banner';
import { Button } from './ui';

/**
 * On the site's numbers page (#372): a closed bar can be opened again here, whatever the week and the facts say. Shown
 * only to a browser that closed it (known after mount: the server cannot tell it from one that never saw the bar),
 * removes the cookie and asks the page to be drawn again, which brings the bar back at the top of every page.
 */
export function ReopenStatsBar() {
  const router = useRouter();
  const [reopened, setReopened] = useState(false);
  const closed = useSyncExternalStore(
    () => () => {},
    () => hasClosedCookie(document.cookie),
    () => false,
  );
  if (!closed && !reopened) return null;
  return (
    <p className="-mt-3 mb-6 text-center font-sans text-[13px] text-muted">
      {reopened ? (
        'The bar is open again at the top of the pages.'
      ) : (
        <>
          The bar with these numbers at the top of the pages is closed.{' '}
          <Button
            type="button"
            variant="link"
            className="font-sans text-[13px]"
            onClick={() => {
              document.cookie = REOPEN_COOKIE;
              setReopened(true);
              router.refresh();
            }}
          >
            Show it again
          </Button>
        </>
      )}
    </p>
  );
}
