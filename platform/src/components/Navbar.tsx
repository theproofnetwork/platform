import Link from 'next/link';
import { headers } from 'next/headers';
import { formatMicro } from '@/lib/money';
import { viewerFromHeaders } from '@/server/auth';
import { Logo } from './Logo';

const LINKS = [{ href: '/', label: 'Markets' }];

export async function Navbar() {
  const viewer = await viewerFromHeaders(await headers());
  return (
    <header>
      <nav className="mx-auto flex max-w-5xl items-center justify-between gap-4 px-4 py-3 sm:px-6">
        <Link href="/" aria-label="proofexchange home" className="shrink-0">
          <Logo className="block h-5 w-auto sm:h-7" />
        </Link>
        <div className="flex items-center gap-3 text-[15px] sm:gap-6">
          {LINKS.map((l) => (
            <Link key={l.href} href={l.href} className="text-ink/65 hover:text-ink">
              {l.label}
            </Link>
          ))}
          {viewer ? (
            <Link href="/account" className="text-ink hover:underline" title="Your account">
              <span className="hidden sm:inline">@{viewer.account.handle} · </span>
              <span className="font-mono text-sm">{formatMicro(viewer.account.balanceMicro, 0)} credits</span>
            </Link>
          ) : (
            <Link
              href="/sign-in"
              className="shrink-0 border border-ink px-2.5 py-1 text-ink hover:bg-ink hover:text-bg"
            >
              Sign in
            </Link>
          )}
        </div>
      </nav>
    </header>
  );
}
