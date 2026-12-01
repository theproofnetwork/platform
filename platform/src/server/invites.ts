import { and, desc, eq, gt, isNotNull, isNull, lte, or, sql } from 'drizzle-orm';
import { getDb } from '@/db';
import { user as authUser } from '@/db/auth-schema';
import { invites } from '@/db/schema';
import { inviteMail } from '@/lib/auth-mails';
import { hasSubaddress, normalizeEmail } from '@/lib/email-address';
import { ApiError } from './api/errors';
import * as events from './events';
import { institutionForEmail, type Institution } from './institution-domains';
import type { Executor } from './ledger';
import { sendMail } from './mail';
import { siteUrl } from './site';

/**
 * Invites (issue #276): an admin lets in one address, beside the domain
 * allowlist, and says which institution its account shows. Everything that
 * asks whether an address may have an account asks `institutionFor`: sign-up
 * (`onboarding.ts`), sign-in links and user creation (`better-auth.ts`), an
 * agent's mailed code (`agent-codes.ts`), and the account itself
 * (`accounts.ensureAccountForUser`), which also marks the invite used.
 *
 * An invite admits its exact address, never others on its domain, and never
 * the address with a `+tag`. It admits while it is neither revoked nor
 * expired, and for good once used, so revoking or expiry never locks out an
 * account already made. An invited account is like any other: it gets the
 * starting grant and trades.
 */

/** As `invites_institution_length`. */
export const MAX_INSTITUTION = 200;
/** How many invites an admin's list shows, newest first. */
export const INVITE_LIST_LIMIT = 200;

export type InviteState = 'open' | 'used' | 'revoked' | 'expired';
export type Invite = typeof invites.$inferSelect;

export function inviteState(invite: Invite, now: Date = new Date()): InviteState {
  if (invite.usedAt) return 'used';
  if (invite.revokedAt) return 'revoked';
  if (invite.expiresAt && invite.expiresAt <= now) return 'expired';
  return 'open';
}

/** An invite that admits now: used, or neither revoked nor expired. */
function admits(now: Date) {
  return or(
    isNotNull(invites.usedAt),
    and(isNull(invites.revokedAt), or(isNull(invites.expiresAt), gt(invites.expiresAt, now))),
  );
}

/** The invite for `email` that admits it now, if any. */
async function admittingInvite(email: string, database: Executor, now: Date): Promise<Invite | null> {
  const [row] = await database
    .select()
    .from(invites)
    .where(and(eq(invites.email, email), admits(now)));
  return row ?? null;
}

/**
 * The institution an address may have an account at: its invite's, set by
 * the admin, or else the one its domain is on the allowlist for. `null`: it
 * may not have one. An address with a `+tag` never may.
 */
export async function institutionFor(
  rawEmail: string,
  database: Executor = getDb(),
  now: Date = new Date(),
): Promise<Institution | null> {
  const email = normalizeEmail(rawEmail);
  if (hasSubaddress(email)) return null;
  const invite = await admittingInvite(email, database, now);
  if (invite) return { domain: email.slice(email.lastIndexOf('@') + 1), name: invite.institution };
  return institutionForEmail(email);
}

/**
 * Marks the open invite for `email` used by `accountId`. Called once, when
 * the account is made; an address without an invite, or with one already
 * used, changes nothing.
 */
export async function markInviteUsed(
  rawEmail: string,
  accountId: string,
  database: Executor = getDb(),
  now: Date = new Date(),
): Promise<void> {
  const used = await database
    .update(invites)
    .set({ usedAt: now, usedBy: accountId })
    .where(and(eq(invites.email, normalizeEmail(rawEmail)), isNull(invites.usedAt), admits(now)))
    .returning({ id: invites.id });
  if (used.length > 0) events.log('invite.used', { accountId });
}

export interface InviteInput {
  email: string;
  institution: string;
  /** `null` or absent: it doesn't expire. */
  expiresAt?: Date | null;
}

/**
 * Invites an address, or renews its invite (a new institution and expiry,
 * no longer revoked) unless it was used, and mails it a sign-up link.
 * Refused for an address with a `+tag`, one with a confirmed user already,
 * an expiry in the past, and an invite already used.
 */
export async function createInvite(
  input: InviteInput,
  adminAccountId: string,
  database: Executor = getDb(),
  now: Date = new Date(),
): Promise<Invite> {
  const email = normalizeEmail(input.email);
  const institution = input.institution.trim();
  if (hasSubaddress(email)) {
    throw new ApiError(422, 'validation_error', 'invite the address without the “+…” part: one inbox, one account');
  }
  if (!institution || institution.length > MAX_INSTITUTION) {
    throw new ApiError(422, 'validation_error', `the institution needs 1 to ${MAX_INSTITUTION} characters`);
  }
  if (input.expiresAt && input.expiresAt <= now) {
    throw new ApiError(422, 'validation_error', 'an invite can’t expire in the past');
  }
  const [person] = await database
    .select({ id: authUser.id })
    .from(authUser)
    .where(and(eq(authUser.email, email), eq(authUser.emailVerified, true)));
  if (person) throw new ApiError(409, 'account_exists', 'this address has an account already');

  const values = {
    institution,
    invitedBy: adminAccountId,
    createdAt: now,
    expiresAt: input.expiresAt ?? null,
    revokedAt: null,
    revokedBy: null,
  };
  const [invite] = await database
    .insert(invites)
    .values({ email, ...values })
    .onConflictDoUpdate({ target: invites.email, set: values, setWhere: isNull(invites.usedAt) })
    .returning();
  // No row back: the address's invite was used, so the conflict changed nothing.
  if (!invite) throw new ApiError(409, 'invite_used', 'this address’s invite was used already');

  await sendMail({ to: email, ...inviteMail(institution, `${siteUrl()}/sign-up`) });
  events.log('invite.created', { accountId: adminAccountId });
  return invite;
}

/** Revokes an invite not yet used; one revoked already stays as it is. */
export async function revokeInvite(
  id: string,
  adminAccountId: string,
  database: Executor = getDb(),
  now: Date = new Date(),
): Promise<Invite> {
  const [invite] = await database.select().from(invites).where(eq(invites.id, id));
  if (!invite) throw new ApiError(404, 'not_found', 'no such invite');
  if (invite.usedAt) throw new ApiError(409, 'invite_used', 'this invite was used: its account stays');
  if (invite.revokedAt) return invite;
  const [revoked] = await database
    .update(invites)
    .set({ revokedAt: now, revokedBy: adminAccountId })
    .where(and(eq(invites.id, id), isNull(invites.usedAt), isNull(invites.revokedAt)))
    .returning();
  // Used or revoked in the meantime: as it is now.
  if (!revoked) return revokeInvite(id, adminAccountId, database, now);
  events.log('invite.revoked', { accountId: adminAccountId });
  return revoked;
}

/** One invite as admins see it, with who invited and who used it by handle. */
export interface InviteView extends Invite {
  state: InviteState;
  invitedByHandle: string | null;
  usedByHandle: string | null;
}

/** One invite as admins see it, or `null`. */
export async function findInvite(id: string, database: Executor = getDb(), now: Date = new Date()) {
  const [view] = await listInvites({ id }, database, now);
  return view ?? null;
}

/** The newest invites first, with their state; `state` keeps only those, `id` only that one. */
export async function listInvites(
  { state, id }: { state?: InviteState; id?: string } = {},
  database: Executor = getDb(),
  now: Date = new Date(),
): Promise<InviteView[]> {
  const where = {
    open: and(
      isNull(invites.usedAt),
      isNull(invites.revokedAt),
      or(isNull(invites.expiresAt), gt(invites.expiresAt, now)),
    ),
    used: isNotNull(invites.usedAt),
    revoked: and(isNull(invites.usedAt), isNotNull(invites.revokedAt)),
    expired: and(isNull(invites.usedAt), isNull(invites.revokedAt), lte(invites.expiresAt, now)),
  };
  const rows = await database
    .select({
      invite: invites,
      invitedByHandle: sql<string | null>`(select handle from accounts where id = ${invites.invitedBy})`,
      usedByHandle: sql<string | null>`(select handle from accounts where id = ${invites.usedBy})`,
    })
    .from(invites)
    .where(and(state ? where[state] : undefined, id ? eq(invites.id, id) : undefined))
    .orderBy(desc(invites.createdAt), desc(invites.id))
    .limit(INVITE_LIST_LIMIT);
  return rows.map((r) => ({
    ...r.invite,
    state: inviteState(r.invite, now),
    invitedByHandle: r.invitedByHandle,
    usedByHandle: r.usedByHandle,
  }));
}
