import { CONTACT_EMAIL } from './contact';

/**
 * Deleting an account (#360). Pure and client-safe: what the site says and the names a tombstone gets.
 */

/** From the request, the account is disabled; signing in again within these days cancels it, after them it is deleted. */
export const DELETION_GRACE_DAYS = 7;

/** What a deleted account is called wherever its name was shown: a comment, a proof, a market it opened. */
export const DELETED_NAME = 'Deleted user';

/** The handle of a tombstone: `deleted-` and the start of the account's id (`handle`: nobody may choose one that starts so). */
export function tombstoneHandle(accountId: string, length = 8): string {
  return `deleted-${accountId.replace(/-/g, '').slice(0, length)}`;
}

/** What a sign-up is told when its address belonged to an account that was deleted. */
export const ADDRESS_USED_MESSAGE = `This address was used by an account that was deleted, so it cannot sign up again. If that is a mistake, write to ${CONTACT_EMAIL}.`;
