import { Menu, UserRound } from 'lucide-react';
import Link from 'next/link';
import { headers } from 'next/headers';
import { qed, CURRENCY_GAP, CURRENCY } from '@/lib/format';
import { viewerFromHeaders } from '@/server/auth';
import { accountPath, navLinks, portfolioPath } from '@/lib/nav';
import { Logo } from './Logo';
import { SignInLink } from './SignInLink';
import { NavTabs } from './NavTabs';
import { Button, Popover, PopoverClose, PopoverContent, PopoverTrigger } from './ui';

/**
 * The header bar (issue #77): the wordmark (to the markets, the dashboard),
 * the tabs in the middle, and on the right the viewer's balance (to their
 * portfolio) and their handle (to their settings). On a phone the tabs fold
 * into a menu.
 */
export async function Navbar() {
  const viewer = await viewerFromHeaders(await headers());
  const links = navLinks(viewer !== null, viewer?.isAdmin === true);
  return (
    <header className="border-b border-rule-soft">
      <nav className="mx-auto flex max-w-6xl items-center justify-between gap-4 px-4 py-4 sm:px-6 sm:py-5">
        <Link href="/" aria-label="qedmarket home" className="shrink-0">
          <Logo className="block h-5 w-auto sm:h-7" />
        </Link>
        <NavTabs links={links} className="flex items-center gap-6 text-[15px] max-md:hidden" />
        <div className="flex items-center gap-3 sm:gap-5">
          {viewer ? (
            <>
              <Link
                href={portfolioPath}
                title="Your balance: open your portfolio"
                className="font-mono text-sm whitespace-nowrap text-ink hover:underline"
              >
                {/* To the cent, as on /account; whole units on a phone. */}
                <span className="max-sm:hidden">{qed(viewer.account.balanceMicro)}</span>
                <span className="sm:hidden">{qed(viewer.account.balanceMicro, 0)}</span>
                {CURRENCY_GAP}
                {CURRENCY}
              </Link>
              <Link
                href={accountPath}
                title="Your settings"
                className="flex items-center gap-1.5 text-[15px] text-ink hover:underline"
              >
                <UserRound aria-hidden="true" strokeWidth={1.5} className="size-5" />
                <span className="max-sm:sr-only">@{viewer.account.handle}</span>
              </Link>
            </>
          ) : (
            <Button asChild variant="outline" size="sm" className="shrink-0 px-2.5 font-serif text-[15px]">
              <SignInLink>Sign in</SignInLink>
            </Button>
          )}
          <Popover>
            <PopoverTrigger asChild>
              <Button type="button" variant="ghost" size="sm" aria-label="Menu" className="px-1 md:hidden">
                <Menu aria-hidden="true" strokeWidth={1.5} className="size-5" />
              </Button>
            </PopoverTrigger>
            <PopoverContent align="end" className="w-48 p-1.5 font-serif text-[15px]">
              <PopoverClose asChild>
                <NavTabs links={links} className="flex flex-col" itemClassName="px-2.5 py-2 hover:bg-highlight" />
              </PopoverClose>
            </PopoverContent>
          </Popover>
        </div>
      </nav>
    </header>
  );
}
