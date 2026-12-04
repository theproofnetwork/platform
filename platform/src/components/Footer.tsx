import { REPOSITORY_URL } from '@/lib/links';
import { aboutPath, changelogPath, statsPath } from '@/lib/nav';

/** The footer's links, in order: the pages about the site, and the source on GitHub (#366). */
export const FOOTER_LINKS = [
  { href: aboutPath, label: 'About' },
  { href: '/terms', label: 'Terms' },
  { href: '/privacy', label: 'Privacy' },
  { href: '/docs', label: 'API' },
  { href: statsPath, label: 'Site numbers' },
  { href: changelogPath, label: 'Changelog' },
  { href: REPOSITORY_URL, label: 'GitHub' },
] as const;

/**
 * The site-wide footer: small links to the pages about the site itself. Plain
 * anchors, not `Link`: `/docs` is a route handler serving its own HTML, which
 * client-side navigation can't render.
 */
export function Footer() {
  return (
    <footer className="mx-auto flex max-w-6xl flex-wrap justify-center gap-x-4 gap-y-1 px-4 pt-4 pb-8 font-sans text-xs sm:px-6">
      {FOOTER_LINKS.map((l) => (
        <a
          key={l.href}
          href={l.href}
          className="text-faint hover:text-ink max-sm:-mx-2 max-sm:-my-3 max-sm:px-2 max-sm:py-3"
        >
          {l.label}
        </a>
      ))}
    </footer>
  );
}
