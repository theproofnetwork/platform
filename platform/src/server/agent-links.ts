import { createHash, randomBytes, randomInt } from 'node:crypto';
import { and, eq, gt, isNull, lt, sql } from 'drizzle-orm';
import { getDb, type Database } from '@/db';
import { user } from '@/db/auth-schema';
import { agentLinks, type Account } from '@/db/schema';
import { acceptTerms, ensureAccountForUser, requireCurrentTerms } from './accounts';
import { agentKeyName } from './agent-codes';
import { requireUserNotBanned } from './bans';
import { ApiError } from './api/errors';
import { clientIp } from './api/http';
import { consume, rateLimitHeaders, type RateLimitConfig } from './ratelimit';
import { siteUrl } from './site';
import { mintToken, type MintedToken } from './tokens';

/**
 * Signing an agent in through the person's browser, like a device login
 * (after potentialpaper's `agent-links.ts`). The agent asks for a link
 * (`startAgentLink`) and gets two things: an address to open,
 * `/agent/connect/<id>`, and a secret it keeps. The person opens the address,
 * signs in there if they are not (or signs up: the sign-in link makes an
 * account for a new address, and `/verify-email` then asks for a name), and
 * approves (`answerAgentLink`, by session only). Meanwhile the agent polls
 * with its secret (`pollAgentLink`) and, once approved, gets a `read` +
 * `trade` key named after what the agent said it is (`agentKeyName`), the same as a code would give it.
 *
 * The id in the address is not a secret: approving needs the person's
 * session, and only the secret's holder gets the key. The danger is phishing:
 * someone starts a link with their own agent and gets a person to approve it,
 * and their agent then trades as that person. So the agent also gets a short
 * code to show the person, and a browser on a network other than the one the
 * agent asked from (`networkKey`) can approve only with that code typed in,
 * under a warning; on the same network, as with an agent on the person's own
 * computer, one click does. A phisher's victim never sees the code, and five
 * wrong ones end the link. A link works for {@link LINK_TTL_MS}, gives one
 * key, and is gone after. `agent_links` is written only here.
 */

/** How long a link may wait for the person. */
export const LINK_TTL_MS = 15 * 60 * 1000;
/** Characters in a link's id; Crockford base32, as agent codes. */
const ID_LENGTH = 8;
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
/** Characters in the code the agent shows; 30 bits, with five tries. */
const CODE_LENGTH = 6;
/** Wrong codes a link takes before it ends. */
export const CODE_TRIES = 5;
/** The longest description an agent may give of itself, shown to the person. */
export const AGENT_LABEL_MAX = 120;
/** Links asked for per client IP: 20, refilling over an hour. Anonymous, and each is a row. */
const START_BUDGET: RateLimitConfig = { burst: 20, perSecond: 20 / 3600 };
/** Polls per client IP: enough to ask every few seconds for a link's whole life. Secrets can't be guessed. */
const POLL_BUDGET: RateLimitConfig = { burst: 300, perSecond: 1 };

function hash(secret: string): string {
  return createHash('sha256').update(secret).digest('hex');
}

/** An id as typed or linked, in its one spelling (upper case, no dashes), or `null` if it cannot be one. */
export function normalizeLinkId(raw: string): string | null {
  const id = raw.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  return id.length === ID_LENGTH && [...id].every((c) => ALPHABET.includes(c)) ? id : null;
}

/** An id for display and in the address: `ABCD-EFGH`. */
export function formatLinkId(id: string): string {
  return `${id.slice(0, 4)}-${id.slice(4)}`;
}

/** A code as typed (any case, dashes, spaces, O for 0), or `null` if it cannot be one. */
export function normalizeLinkCode(raw: string): string | null {
  const code = raw.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  return code.length === CODE_LENGTH && [...code].every((c) => ALPHABET.includes(c)) ? code : null;
}

/**
 * The network an address is on, for comparing the agent's with the
 * browser's: an IPv4 address as is (also when written as IPv6), and an IPv6
 * address's /64, since one machine's IPv6 address changes within it. `null`
 * when unknown, which never matches.
 */
export function networkKey(ip: string | null | undefined): string | null {
  const raw = ip?.trim().toLowerCase();
  if (!raw) return null;
  const v4 = raw.match(/^(?:::ffff:)?(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (v4) return v4[1];
  if (!/^[0-9a-f:]+$/.test(raw) || !raw.includes(':')) return null;
  const [head, tail] = raw.split('::');
  if (raw.split('::').length > 2) return null;
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = tail === undefined ? left : [...left, ...Array(8 - left.length - right.length).fill('0'), ...right];
  if (groups.length !== 8 || groups.some((g) => g.length === 0 || g.length > 4)) return null;
  return `${groups
    .slice(0, 4)
    .map((g) => parseInt(g, 16).toString(16))
    .join(':')}::/64`;
}

/**
 * The network a request comes from. Under `next dev` there is no Cloudflare
 * in front, so no client IP: there the agent and the browser are taken to be
 * on the one machine. Anywhere else an unknown address stays unknown.
 */
function requestNetwork(ip: string | null | undefined): string | null {
  return networkKey(ip) ?? (process.env.NODE_ENV === 'development' ? 'local' : null);
}

/** Whether a browser at `ip` is on the network the link was asked from, so approving takes no code. */
export function sameNetwork(link: { network: string | null }, ip: string | null | undefined): boolean {
  const here = requestNetwork(ip);
  return link.network !== null && here === link.network;
}

export function agentLinkPath(id: string): string {
  return `/agent/connect/${formatLinkId(id)}`;
}

async function spend(req: Request | null, bucket: string, config: RateLimitConfig, what: string): Promise<void> {
  const budget = await consume(`${bucket}:${(req && clientIp(req)) ?? 'unknown'}`, config);
  if (!budget.allowed) {
    throw new ApiError(
      429,
      'rate_limited',
      `too many ${what}; try again later`,
      { retryAfterSeconds: budget.retryAfterSeconds },
      rateLimitHeaders(budget),
    );
  }
}

export interface StartedLink {
  url: string;
  /** Only the agent has it; it trades it for the key. */
  secret: string;
  /** For the person: the page asks for it when their browser is on another network. */
  code: string;
  expiresAt: Date;
}

export async function startAgentLink(
  input: { agent?: string },
  req: Request | null,
  database: Database = getDb(),
): Promise<StartedLink> {
  await spend(req, 'agent-link-start', START_BUDGET, 'sign-in links asked for');
  // Expired links are never read again; clear them as new ones come.
  await database.delete(agentLinks).where(lt(agentLinks.expiresAt, new Date()));
  const secret = `pxl_${randomBytes(32).toString('base64url')}`;
  const expiresAt = new Date(Date.now() + LINK_TTL_MS);
  const id = randomCode(ID_LENGTH);
  const code = randomCode(CODE_LENGTH);
  await database.insert(agentLinks).values({
    id,
    secretHash: hash(secret),
    network: requestNetwork(req && clientIp(req)),
    codeHash: hash(code),
    agent: (input.agent ?? '').trim().slice(0, AGENT_LABEL_MAX),
    expiresAt,
  });
  return { url: `${siteUrl()}${agentLinkPath(id)}`, secret, code: formatLinkCode(code), expiresAt };
}

function randomCode(length: number): string {
  let code = '';
  for (let i = 0; i < length; i += 1) code += ALPHABET[randomInt(ALPHABET.length)];
  return code;
}

/** A code for display: `K7Q-2MX`. */
export function formatLinkCode(code: string): string {
  return `${code.slice(0, 3)}-${code.slice(3)}`;
}

/** A live link, for `/agent/connect/<id>`, or `null` when there is none (never was, used, declined or too old). */
export async function agentLink(
  rawId: string,
  database: Database = getDb(),
): Promise<{ id: string; agent: string; network: string | null; approved: boolean; expiresAt: Date } | null> {
  const id = normalizeLinkId(rawId);
  if (!id) return null;
  const [row] = await database
    .select()
    .from(agentLinks)
    .where(and(eq(agentLinks.id, id), gt(agentLinks.expiresAt, new Date())));
  return row
    ? { id: row.id, agent: row.agent, network: row.network, approved: row.userId !== null, expiresAt: row.expiresAt }
    : null;
}

const closed = () =>
  new ApiError(410, 'link_closed', 'this sign-in link was already used, or is too old; ask your agent for a new one');

/**
 * The signed-in person lets the link's agent act as them (`approve`), or says
 * no, which ends the link. From a browser on another network than the agent's
 * (`req`'s client IP), approving needs the code the agent shows; a wrong one
 * is `invalid_code`, and the {@link CODE_TRIES}th ends the link. Declining
 * never needs it.
 *
 * Approving with `termsVersion`, the version of the terms of use the page
 * showed beside "Allow", is the person agreeing to it: their agent acts in
 * their name under it (recorded as `agent_link`). It must be the version in
 * force, checked before anything else.
 */
export async function answerAgentLink(
  input: { id: string; approve: boolean; code?: string; termsVersion?: string },
  account: Account,
  req: Request | null,
  database: Database = getDb(),
): Promise<void> {
  if (!account.userId) throw new ApiError(403, 'session_required', 'this account has no sign-in');
  const id = normalizeLinkId(input.id);
  if (!id) throw closed();
  const live = and(eq(agentLinks.id, id), gt(agentLinks.expiresAt, new Date()), isNull(agentLinks.userId));
  if (!input.approve) {
    const gone = await database.delete(agentLinks).where(live).returning({ id: agentLinks.id });
    if (gone.length === 0) throw closed();
    return;
  }
  if (input.termsVersion !== undefined) requireCurrentTerms(input.termsVersion);
  const [row] = await database.select().from(agentLinks).where(live);
  if (!row) throw closed();
  if (!sameNetwork(row, req && clientIp(req))) {
    const code = input.code === undefined ? null : normalizeLinkCode(input.code);
    if (code === null || hash(code) !== row.codeHash) {
      const [counted] = await database
        .update(agentLinks)
        .set({ wrongCodes: sql`${agentLinks.wrongCodes} + 1` })
        .where(live)
        .returning({ wrongCodes: agentLinks.wrongCodes });
      if (!counted) throw closed();
      const left = CODE_TRIES - counted.wrongCodes;
      if (left <= 0) {
        await database.delete(agentLinks).where(eq(agentLinks.id, id));
        throw new ApiError(
          410,
          'link_closed',
          'too many wrong codes: this link has ended; ask your agent for a new one',
        );
      }
      throw new ApiError(
        422,
        'invalid_code',
        input.code?.trim()
          ? `that is not the code your agent shows; ${left} ${left === 1 ? 'try' : 'tries'} left`
          : 'type the code your agent shows to approve from here',
        { triesLeft: left },
      );
    }
  }
  const done = await database
    .update(agentLinks)
    .set({ userId: account.userId })
    .where(live)
    .returning({ id: agentLinks.id });
  if (done.length === 0) throw closed();
  if (input.termsVersion !== undefined) {
    await acceptTerms(account, { version: input.termsVersion, how: 'agent_link' }, database);
  }
}

/**
 * The agent asks whether the person has approved: `pending` until they do,
 * then the key, once. `link_closed` when the link was declined, used or ran
 * out: start a new one.
 */
export async function pollAgentLink(
  input: { secret: string },
  req: Request | null,
  database: Database = getDb(),
): Promise<{ status: 'pending'; expiresAt: Date } | ({ status: 'approved'; accountId: string } & MintedToken)> {
  await spend(req, 'agent-link-poll', POLL_BUDGET, 'polls');
  const secretHash = hash(input.secret.trim());
  const [row] = await database.select().from(agentLinks).where(eq(agentLinks.secretHash, secretHash));
  if (!row || row.expiresAt.getTime() <= Date.now()) {
    throw new ApiError(
      410,
      'link_closed',
      'this sign-in link was declined, already used, or is too old; start a new one',
    );
  }
  if (!row.userId) return { status: 'pending', expiresAt: row.expiresAt };
  // Before it is used up: approved, then banned, it mints nothing and stays as it was (issue #80).
  await requireUserNotBanned(row.userId, database);
  // Used up before the key exists: a second poll racing this one finds nothing.
  const [taken] = await database
    .delete(agentLinks)
    .where(eq(agentLinks.secretHash, secretHash))
    .returning({ userId: agentLinks.userId, agent: agentLinks.agent });
  if (!taken?.userId) throw new ApiError(410, 'link_closed', 'this sign-in link was already used; start a new one');
  const [owner] = await database
    .select({ id: user.id, name: user.name, email: user.email, emailVerified: user.emailVerified })
    .from(user)
    .where(eq(user.id, taken.userId));
  if (!owner) throw new ApiError(410, 'link_closed', 'this sign-in link was already used; start a new one');
  const account = await ensureAccountForUser(owner, database);
  const minted = await mintToken({ account, name: agentKeyName(taken.agent), scopes: ['read', 'trade'], agent: true });
  return { status: 'approved', accountId: account.id, ...minted };
}
