/**
 * The people who run qedmarket, and what that means for their account (#335).
 *
 * Only an address at `qedmarket.com` can belong to an admin (`server/admins.ts` checks it when the flag is set), and
 * an admin's account runs the platform: it doesn't trade or open markets. The platform's own account, `@qedmarket`,
 * is the one exception, because it opens the markets the site seeds.
 */

/** The domain of the addresses that may belong to an admin. */
export const STAFF_EMAIL_DOMAIN = 'qedmarket.com';

/** Whether this is an address at `qedmarket.com`: the part after the last `@`, whatever its case. */
export function isStaffAddress(email: string | null | undefined): boolean {
  const address = (email ?? '').trim().toLowerCase();
  const at = address.lastIndexOf('@');
  return at > 0 && address.slice(at + 1) === STAFF_EMAIL_DOMAIN;
}

/**
 * Whether the account is kept from trading and from opening markets: an admin's, except the platform's own. It can
 * still read, comment and do what its admin scope allows.
 */
export function tradingBarred(account: { isAdmin: boolean; isPlatform: boolean }): boolean {
  return account.isAdmin && !account.isPlatform;
}

/** What the API says to such an account. */
export const TRADING_BARRED_MESSAGE =
  'admin accounts run the platform and don’t trade or open markets: use your own account for that';
