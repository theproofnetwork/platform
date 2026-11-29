const LINKS = [
  { href: '/about', label: 'About' },
  { href: '/terms', label: 'Terms' },
  { href: '/privacy', label: 'Privacy' },
  { href: '/docs', label: 'API' },
] as const;

/**
 * The site-wide footer: small links to the pages about the site itself. Plain
 * anchors, not `Link`: `/docs` is a route handler serving its own HTML, which
 * client-side navigation can't render.
 */
export function Footer() {
  return (
    <footer className="mx-auto flex max-w-6xl justify-center gap-x-4 px-4 pt-4 pb-8 font-sans text-xs sm:px-6">
      {LINKS.map((l) => (
        <a key={l.href} href={l.href} className="text-faint hover:text-ink">
          {l.label}
        </a>
      ))}
    </footer>
  );
}
