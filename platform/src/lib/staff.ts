/**
 * The people who run qedmarket, and what that means for their account (#335).
 *
 * Only an address at `qedmarket.com` can belong to an admin (`server/admins.ts` checks it when the flag is set), and
 * an admin's account runs the platform: it doesn't trade or open markets. The platform's own account, `@qedmarket`,
 * can open and fund markets. Official accounts cannot place trades.
 */

/** The domain of the addresses that may belong to an admin. */
export const STAFF_EMAIL_DOMAIN = 'qedmarket.com';

/** Whether this is an address at `qedmarket.com`: the part after the last `@`, whatever its case. */
export function isStaffAddress(email: string | null | undefined): boolean {
  const address = (email ?? '').trim().toLowerCase();
  const at = address.lastIndexOf('@');
  return at > 0 && address.slice(at + 1) === STAFF_EMAIL_DOMAIN;
}

type StaffFlags = { isAdmin: boolean; isPlatform: boolean };

export function tradingBarred(account: StaffFlags): boolean {
  return account.isAdmin || account.isPlatform;
}

export function marketOpeningBarred(account: StaffFlags): boolean {
  return account.isAdmin && !account.isPlatform;
}

export const TRADING_BARRED_MESSAGE = 'official accounts cannot trade: use your own account to place an order';
export const MARKET_OPENING_BARRED_MESSAGE = 'use your own account to open markets';
