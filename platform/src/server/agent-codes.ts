import { TOKEN_NAME_MAX } from '@/lib/token-name';
import { createHash, randomInt } from 'node:crypto';
import { and, eq, or, sql } from 'drizzle-orm';
import { getDb, type Database } from '@/db';
import { apikey, user } from '@/db/auth-schema';
import { agentCodes, type Account } from '@/db/schema';
import { agentCodeMail } from '@/lib/auth-mails';
import { normalizeEmail } from '@/lib/email-address';
import { TERMS_VERSION } from '@/lib/terms';
import { acceptTerms, ensureAccountForUser } from './accounts';
import { ApiError } from './api/errors';
import { clientIp } from './api/http';
import { isUserBanned, requireUserNotBanned } from './bans';
import { browserSignInUrl, revokeUnprovenAccess } from './better-auth';
import { refuseDeletedAddress } from './deletion';
import { institutionFor } from './invites';
import { sendMail } from './mail';
import { userForEmail } from './onboarding';
import { consume, rateLimitHeaders, type RateLimitConfig } from './ratelimit';
import { siteUrl } from './site';
import { AGENT_KEY_METADATA, mintToken, type MintedToken } from './tokens';
import { CONTACT_EMAIL } from '@/lib/contact';

/**
 * How an AI agent signs in for a person with a code (after potentialpaper's
 * `agent-codes.ts`). A signed-in person's prompt carries a code
 * (`issueAgentCode`) and nothing else; a signed-out person's agent asks them
 * for their email, and `requestAgentCode` mails that address a code. Either
 * way `redeemAgentCode` trades the code alone for a `read` + `trade` API key
 * named after the agent (`agentKeyName`): a code is {@link CODE_LENGTH} characters of
 * Crockford base32 (60 bits), so it names its user by itself and no email
 * has to travel with it. The inbox (or the signed-in session) is the proof,
 * as for every sign-in here; the agent never sees a password or a session.
 *
 * An address with no account gets a code too: asking makes a Better Auth
 * user for it (no name, no credential, unconfirmed, as onboarding does), and
 * redeeming the code confirms the address, which makes the trader account
 * and its starting grant (`ensureAccountForUser`). So a person can start with
 * their agent alone, and there is still no account before confirmation.
 *
 * The other way in is the person's browser (`agent-links.ts`).
 *
 * One outstanding code per user, for {@link MAILED_TTL_MS} (mailed) or
 * {@link PROMPT_TTL_MS} (in a prompt); asking again replaces it. Guessing is
 * bounded per client IP ({@link REDEEM_BUDGET}) rather than per code, since a
 * guess names no user: 20 an hour against 2^60 codes. `agent_codes` is
 * written only here.
 */

/** The name of the API key an agent signs in for when it doesn't say what it is, as the account page lists it. */
export const AGENT_KEY_NAME = 'ai-agent';

/**
 * The name of an agent's key: what the agent says it is ("Claude Code"),
 * without control or direction characters, its spaces collapsed, at most
 * {@link TOKEN_NAME_MAX} UTF-16 units; {@link AGENT_KEY_NAME} when that leaves
 * nothing.
 */
export function agentKeyName(agent: string | null | undefined): string {
  const clean = (agent ?? '')
    .normalize('NFC')
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  let name = '';
  // Whole code points only, never half an emoji.
  for (const char of clean) {
    if (name.length + char.length > TOKEN_NAME_MAX) break;
    name += char;
  }
  name = name.trim();
  return name === '' ? AGENT_KEY_NAME : name;
}

/** How long a mailed code works. */
export const MAILED_TTL_MS = 30 * 60 * 1000;
/** How long a code in a signed-in person's prompt works. */
export const PROMPT_TTL_MS = 60 * 60 * 1000;
/** Characters in a code; with 32 symbols, 60 bits. */
export const CODE_LENGTH = 12;
/** Crockford's base32: no I, L, O or U, so a code read aloud or retyped survives. */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
/** Redemptions per client IP, right or wrong: 20, refilling over an hour. */
const REDEEM_BUDGET: RateLimitConfig = { burst: 20, perSecond: 20 / 3600 };
/** Agent-code mails per address: 5, refilling over a day, like sign-in links. */
const MAIL_BUDGET: RateLimitConfig = { burst: 5, perSecond: 5 / 86_400 };

/** Whether the account has onboarded an AI agent: it holds a live key an agent sign-in minted. */
export async function hasAgentKey(account: Account, database: Database = getDb()): Promise<boolean> {
  if (!account.userId) return false;
  const [row] = await database
    .select({ one: sql`1` })
    .from(apikey)
    .where(
      and(
        eq(apikey.referenceId, account.userId),
        // Keys from before agents named them carry only the name.
        or(eq(apikey.metadata, JSON.stringify(AGENT_KEY_METADATA)), eq(apikey.name, AGENT_KEY_NAME)),
        eq(apikey.enabled, true),
      ),
    )
    .limit(1);
  return row !== undefined;
}

/**
 * A code as typed, in its one spelling: upper case, without spaces or dashes,
 * with the letters Crockford's base32 reads as digits (O → 0, I and L → 1).
 * `null` if it cannot be a code.
 */
export function normalizeAgentCode(raw: string): string | null {
  const code = raw.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  return code.length === CODE_LENGTH && [...code].every((c) => ALPHABET.includes(c)) ? code : null;
}

/** A code for display, in groups of four: `7K2M-QX9D-4HTB`. */
export function formatAgentCode(code: string): string {
  return code.match(/.{1,4}/g)!.join('-');
}

function newCode(): string {
  let code = '';
  for (let i = 0; i < CODE_LENGTH; i += 1) code += ALPHABET[randomInt(ALPHABET.length)];
  return code;
}

function hashCode(code: string): string {
  return createHash('sha256').update(code).digest('hex');
}

/**
 * Mails `email` a code for an agent, replacing any outstanding one. An
 * address with no user gets one made (unconfirmed), and its mail says the
 * code also makes the account; the answer is the same either way, so only
 * the inbox learns which. Unlisted domains are refused (the list is public),
 * and each address has a mail budget of its own.
 */
export async function requestAgentCode(rawEmail: string, database: Database = getDb()): Promise<void> {
  const email = normalizeEmail(rawEmail);
  if (!(await institutionFor(email, database))) {
    throw new ApiError(
      422,
      'email_domain_not_allowed',
      `accounts are open to approved institutional email domains and invited addresses only, without a +tag; to apply for access, email ${CONTACT_EMAIL} with the address and an affiliation`,
    );
  }
  // As at sign-up: an address whose account was deleted makes no new one (#360).
  await refuseDeletedAddress(email, database);
  const budget = await consume(`agent-code-mail:${email}`, MAIL_BUDGET);
  if (!budget.allowed) {
    throw new ApiError(
      429,
      'rate_limited',
      'too many agent codes mailed to this address; try again later',
      { retryAfterSeconds: budget.retryAfterSeconds },
      rateLimitHeaders(budget),
    );
  }

  const person = await userForEmail(email, database);
  // A banned person can't redeem one (issue #80): no code, and no mail. Answered as if sent, as for anyone,
  // so the answer doesn't tell which address is banned.
  if (await isUserBanned(person.id, database)) return;
  const { code } = await storeCode(person.id, MAILED_TTL_MS, true, database);
  await sendMail({ to: email, ...agentCodeMail(code, siteUrl(), { newAccount: !person.emailVerified }) });
}

/**
 * A code for a signed-in person's own prompt (`OnboardAgent`, the account
 * page; by session only), which the agent redeems as it would a mailed one.
 * It works for an hour, since it is made before the person pastes it. It
 * sits on a clipboard and in a chat log, so it is all the prompt carries.
 */
export async function issueAgentCode(
  account: Account,
  database: Database = getDb(),
): Promise<{ email: string; code: string; expiresAt: Date }> {
  const [login] = account.userId
    ? await database.select({ id: user.id, email: user.email }).from(user).where(eq(user.id, account.userId))
    : [];
  if (!login) throw new ApiError(403, 'session_required', 'this account has no sign-in');
  return { email: normalizeEmail(login.email), ...(await storeCode(login.id, PROMPT_TTL_MS, false, database)) };
}

/** A new code for this user, replacing any it had. Returned formatted, in groups of four. */
async function storeCode(
  userId: string,
  ttlMs: number,
  mailed: boolean,
  database: Database,
): Promise<{ code: string; expiresAt: Date }> {
  const code = newCode();
  const row = { codeHash: hashCode(code), mailed, expiresAt: new Date(Date.now() + ttlMs), createdAt: new Date() };
  await database
    .insert(agentCodes)
    .values({ userId, ...row })
    .onConflictDoUpdate({ target: agentCodes.userId, set: row });
  return { code: formatAgentCode(code), expiresAt: row.expiresAt };
}

/**
 * A code for a new API key, used up by it. Every failure is the same
 * `invalid_code`, whether the code was never issued, replaced, too old, or
 * belongs to an address other than `email` (which agents may still send, as
 * before codes named their user); each try, right or wrong, spends one of the
 * client IP's {@link REDEEM_BUDGET}. A code given with the wrong address is
 * not used up.
 *
 * The right code for an unconfirmed address confirms it, as a confirmation
 * link would: first dropping any password or session set before the inbox
 * was proven (`revokeUnprovenAccess`), then making the trader account.
 *
 * A mailed code also brings `signInUrl`, a one-time sign-in link for the
 * agent to open in the person's browser, so whoever signs in their agent this
 * way (or makes an account through it) is signed in on the site too. The
 * code came from the inbox, which is all a mailed sign-in link proves. A code
 * from a signed-in person's prompt brings none: they are signed in already,
 * and a code in a chat log should not open a browser session.
 */
export async function redeemAgentCode(
  input: { code: string; email?: string; agent?: string },
  req: Request | null,
  database: Database = getDb(),
): Promise<MintedToken & { accountId: string; signInUrl?: string }> {
  const budget = await consume(`agent-code-redeem:${(req && clientIp(req)) ?? 'unknown'}`, REDEEM_BUDGET);
  if (!budget.allowed) {
    throw new ApiError(
      429,
      'rate_limited',
      'too many agent codes tried; try again later',
      { retryAfterSeconds: budget.retryAfterSeconds },
      rateLimitHeaders(budget),
    );
  }
  const code = normalizeAgentCode(input.code);
  const email = input.email === undefined ? null : normalizeEmail(input.email);
  const person = !code
    ? null
    : await database.transaction(async (tx) => {
        const [found] = await tx
          .select()
          .from(agentCodes)
          .where(eq(agentCodes.codeHash, hashCode(code)))
          .for('update');
        if (!found) return null;
        const [owner] = await tx
          .select({ id: user.id, name: user.name, email: user.email, emailVerified: user.emailVerified })
          .from(user)
          .where(eq(user.id, found.userId));
        if (!owner || (email !== null && normalizeEmail(owner.email) !== email)) return null;
        // Before it is used up: a banned person's code stays as it was (issue #80).
        await requireUserNotBanned(owner.id, tx);
        // Used up before the key exists: a failed mint costs a new code, never a second key.
        await tx.delete(agentCodes).where(eq(agentCodes.userId, found.userId));
        if (found.expiresAt.getTime() <= Date.now()) return null;
        if (!owner.emailVerified) {
          await revokeUnprovenAccess(owner.id, tx);
          await tx.update(user).set({ emailVerified: true }).where(eq(user.id, owner.id));
        }
        return { ...owner, mailed: found.mailed };
      });
  if (!person) {
    throw new ApiError(422, 'invalid_code', 'that code is not a live agent code; ask for a new one');
  }
  // After the commit, like Better Auth's `afterEmailVerification`; idempotent, and repeated lazily by any session.
  let account = await ensureAccountForUser(person, database);
  // The mail with the code says that giving it to an agent is agreeing to the
  // terms of use (`agentCodeMail`), and only the inbox had it (#103). A code
  // from a signed-in person's prompt agrees to nothing here: that person is
  // asked on the site.
  if (person.mailed) account = await acceptTerms(account, { version: TERMS_VERSION, how: 'agent_code' }, database);
  const minted = await mintToken({ account, name: agentKeyName(input.agent), scopes: ['read', 'trade'], agent: true });
  const signInUrl = person.mailed ? await browserSignInUrl(person.email) : undefined;
  return { ...minted, accountId: account.id, ...(signInUrl ? { signInUrl } : {}) };
}
