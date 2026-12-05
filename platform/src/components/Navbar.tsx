import { Menu } from 'lucide-react';
import Link from 'next/link';
import { Suspense } from 'react';
import { headers } from 'next/headers';
import { money, signedPctShort } from '@/lib/format';
import { viewerFromHeaders } from '@/server/auth';
import type { Account } from '@/db/schema';
import { accountNetWorth } from '@/server/views';
import { marketGiftAvailable } from '@/server/engine';
import { accountPath, navLinks, portfolioPath } from '@/lib/nav';
import { createPath } from '@/lib/paths';
import { currentReleaseLabel } from '@/server/version';
import { Logo } from './Logo';
import { ReleaseLink } from './ReleaseLink';
import { SignInLink } from './SignInLink';
import { NavTabs } from './NavTabs';
import { Button, Popover, PopoverClose, PopoverContent, PopoverTrigger } from './ui';

/**
 * The header bar (issue #77): the wordmark (to the markets, the dashboard),
 * the tabs in the middle, and on the right the viewer's net worth and its
 * return in percent, green or red (to their portfolio) and their handle (to their settings). On a phone the tabs fold
 * into a menu.
 */
export function Navbar() {
  return (
    <header>
      <nav className="mx-auto flex max-w-6xl items-center justify-between gap-4 px-4 py-4 sm:px-6 sm:py-5">
        <Link href="/" aria-label="qedmarket home" className="shrink-0">
          <Logo className="block h-5 w-auto sm:h-7" />
        </Link>
        {/* Who is signed in takes a read of the database: the bar shows at once with the wordmark, and the tabs and
            the viewer follow (#289) rather than hold back the whole page. Room for them at the same height meanwhile. */}
        <Suspense fallback={<span aria-hidden="true" className="h-[30px]" />}>
          <ViewerNavbar />
        </Suspense>
      </nav>
    </header>
  );
}

/** The tabs and the right side of the bar, for the viewer: their net worth and handle, or "Sign in". */
async function ViewerNavbar() {
  const viewer = await viewerFromHeaders(await headers());
  const links = navLinks(viewer !== null);
  const giftAvailable = viewer !== null && (await marketGiftAvailable(viewer.account));
  const highlightedHref = giftAvailable ? createPath : undefined;
  return (
    <>
      <NavTabs
        links={links}
        highlightedHref={highlightedHref}
        className="flex items-center gap-7 font-sans text-[15px] tracking-[-0.005em] max-md:hidden"
      />
      <div className="flex min-w-0 items-center gap-3 sm:gap-5">
        <ReleaseLink label={currentReleaseLabel()} />
        {viewer ? (
          <>
            {/* Net worth reads the viewer's positions: their handle and the tabs don't wait for it (#289). */}
            <Suspense
              fallback={<span aria-hidden="true" className="inline-block h-4 w-20 animate-pulse bg-highlight" />}
            >
              <NetWorth account={viewer.account} />
            </Suspense>
            <Link
              href={accountPath}
              title="Your settings"
              className="max-w-[7rem] min-w-0 truncate font-sans text-[15px] text-ink/80 hover:text-ink max-sm:-my-2.5 max-sm:py-2.5"
            >
              @{viewer.account.handle}
            </Link>
          </>
        ) : (
          <Button asChild variant="primary" size="sm" className="shrink-0 px-3 py-1.5 font-medium max-sm:-my-[5px]">
            <SignInLink>Sign in</SignInLink>
          </Button>
        )}
        <Popover>
          <PopoverTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label="Menu"
              className="px-1 max-sm:-mx-2 max-sm:-my-2 max-sm:px-3 md:hidden"
            >
              <Menu aria-hidden="true" strokeWidth={1.5} className="size-5" />
            </Button>
          </PopoverTrigger>
          <PopoverContent align="end" className="w-48 p-1.5 font-sans text-[15px]">
            <PopoverClose asChild>
              <NavTabs
                links={links}
                highlightedHref={highlightedHref}
                className="flex flex-col"
                itemClassName="px-2.5 py-2 hover:bg-highlight max-sm:py-2.5"
              />
            </PopoverClose>
          </PopoverContent>
        </Popover>
      </div>
    </>
  );
}

/** The viewer's net worth and its return in percent, green or red, to their portfolio. */
async function NetWorth({ account }: { account: Account }) {
  const worth = await accountNetWorth(account);
  const change = signedPctShort(worth.netWorthMicro - worth.fundedMicro, worth.fundedMicro);
  const changeClass =
    change === null || change === '0%' ? 'text-muted' : change.startsWith('−') ? 'text-down' : 'text-up';
  return (
    <Link
      href={portfolioPath}
      title="Your net worth (cash and what your positions would sell for) and its change against what you were given: open your portfolio"
      className="font-mono text-sm whitespace-nowrap text-ink hover:underline max-sm:-my-2.5 max-sm:py-2.5"
    >
      {/* To the cent, as on /portfolio; whole units on a phone. */}
      <span className="max-sm:hidden">{money(worth.netWorthMicro)}</span>
      <span className="sm:hidden">{money(worth.netWorthMicro, 0)}</span>
      {change !== null && <span className={`ml-1.5 text-xs ${changeClass}`}>{change}</span>}
    </Link>
  );
}
