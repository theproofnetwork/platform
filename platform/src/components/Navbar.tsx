import Link from 'next/link';
import { headers } from 'next/headers';
import { balance } from '@/lib/format';
import { viewerFromHeaders } from '@/server/auth';
import { NAV_LINKS } from '@/lib/nav';
import { Logo } from './Logo';
import { Button } from './ui';

export async function Navbar() {
  const viewer = await viewerFromHeaders(await headers());
  return (
    <header>
      <nav className="mx-auto flex max-w-6xl items-center justify-between gap-4 px-4 py-5 sm:px-6 sm:py-7">
        <Link href="/" aria-label="qedmarket home" className="shrink-0">
          <Logo className="block h-5 w-auto sm:h-7" />
        </Link>
        <div className="flex items-center gap-2 text-[15px] max-sm:text-[14px] sm:gap-6">
          {NAV_LINKS.map((l) => (
            <Link key={l.href} href={l.href} className="text-ink/65 hover:text-ink">
              {l.label}
            </Link>
          ))}
          {viewer && (
            <Link href="/portfolio" className="text-ink/65 hover:text-ink">
              Portfolio
            </Link>
          )}
          {viewer?.isAdmin && (
            <Link href="/admin" className="text-ink/65 hover:text-ink">
              Admin
            </Link>
          )}
          {viewer ? (
            <Link href="/account" className="text-ink hover:underline" title="Your account">
              <span className="hidden sm:inline">@{viewer.account.handle} · </span>
              {/* To the cent, as on /account. */}
              <span className="font-mono text-sm whitespace-nowrap">{balance(viewer.account.balanceMicro)}</span>
            </Link>
          ) : (
            <Button asChild variant="outline" size="sm" className="shrink-0 px-2.5 font-serif text-[15px]">
              <Link href="/sign-in">Sign in</Link>
            </Button>
          )}
        </div>
      </nav>
    </header>
  );
}
