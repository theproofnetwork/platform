import { createPath } from './paths';

/** The ranking of traders (issue #77). */
export const rankingPath = '/ranking';
/** Pick a problem to submit a proof for (issue #77); each problem's own form is `submitPath`. */
export const submitPickerPath = '/submit';
export const portfolioPath = '/portfolio';
export const accountPath = '/account';

/** The page about the site: why prediction markets, and how rewards work (#235). */
export const aboutPath = '/about';

/** The site's numbers, every one for every period (#372): the page the bar at the top and the footer link to. */
export const statsPath = '/stats';

/** What changed on the site, and what comes next (#221): the footer and the version in the header link to it. */
export const changelogPath = '/changelog';
/** The changelog as an Atom feed. */
export const changelogFeedPath = '/changelog/feed.xml';

/**
 * The header bar's tabs (issue #77's mockup): Markets, Portfolio, Ranking,
 * Open and Submit, and About (#366, as the footer had it alone). Portfolio only
 * for a signed-in viewer (`signedIn`); the rest for everyone. Open is `/create`,
 * which explains opening a market and asks to sign in when signed out (issue #72).
 */
export const NAV_LINKS = [
  { href: '/', label: 'Markets', title: 'Every market' },
  { href: portfolioPath, label: 'Portfolio', title: 'Your positions', signedIn: true },
  { href: rankingPath, label: 'Ranking', title: 'Traders by realised profit' },
  { href: createPath, label: 'Open', title: 'Open a market' },
  { href: submitPickerPath, label: 'Submit', title: 'Submit a proof' },
  { href: aboutPath, label: 'About', title: 'Why prediction markets, and how rewards work' },
] as const;

/** The tabs a viewer sees. */
export function navLinks(signedIn: boolean) {
  return NAV_LINKS.filter((l) => signedIn || !('signedIn' in l && l.signedIn));
}

/** One institution's board on the ranking (#239). */
export function institutionBoardPath(name: string): string {
  return `${rankingPath}?${new URLSearchParams({ institution: name })}`;
}
