import { createPath } from './paths';

/** The ranking of traders (issue #77). */
export const rankingPath = '/ranking';
/** Pick a problem to submit a proof for (issue #77); each problem's own form is `submitPath`. */
export const submitPickerPath = '/submit';
export const portfolioPath = '/portfolio';
export const accountPath = '/account';

/**
 * The header bar's tabs (issue #77's mockup): Markets, Portfolio, Ranking,
 * Open, Submit, and Admin. Portfolio only for a signed-in viewer (`signedIn`), Admin only for an admin
 * (`admin`); the rest for everyone. Open is `/create`, which explains opening a market and asks to
 * sign in when signed out (issue #72).
 */
export const NAV_LINKS = [
  { href: '/', label: 'Markets', title: 'Every market' },
  { href: portfolioPath, label: 'Portfolio', title: 'Your positions', signedIn: true },
  { href: rankingPath, label: 'Ranking', title: 'Traders by realised profit' },
  { href: createPath, label: 'Open', title: 'Open a market' },
  { href: submitPickerPath, label: 'Submit', title: 'Submit a proof' },
  // The admin board (issue #81), for admins only.
  { href: '/admin', label: 'Admin', title: 'The admin board', admin: true },
] as const;

/** The tabs a viewer sees. */
export function navLinks(signedIn: boolean, admin = false) {
  return NAV_LINKS.filter(
    (l) => (signedIn || !('signedIn' in l && l.signedIn)) && (admin || !('admin' in l && l.admin)),
  );
}

/** One institution's board on the ranking (#239). */
export function institutionBoardPath(name: string): string {
  return `${rankingPath}?${new URLSearchParams({ institution: name })}`;
}
