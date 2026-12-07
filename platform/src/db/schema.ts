import type { StatementLocation } from '@/lib/contract';
import type { Prize } from '@/lib/prizes';
import { sql } from 'drizzle-orm';
import {
  check,
  bigint,
  bigserial,
  boolean,
  customType,
  date,
  halfvec,
  doublePrecision,
  type AnyPgColumn,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import type { Manifest } from '@/lib/contract';
import { MAX_CREATOR_FEE_SHARE_BPS } from '@/lib/fee';
import type { Values } from '@/lib/contract/parameters';
import type { RunResult } from '@/lib/runner';
import { user } from './auth-schema';

/**
 * Every monetary column below is a `BIGINT` of micro-units read as a `bigint`
 * (AGENTS.md invariant 2). The `double precision` columns are `markets.b` (a
 * cost-function parameter, not money) and probabilities.
 *
 * The core knows nothing about Lean (AGENTS.md): locators are opaque
 * references here, interpreted only by the verifier image a market is pinned to.
 */
const money = (name: string) => bigint(name, { mode: 'bigint' });

/** A Postgres `tsvector`, for full-text search. Written only by Postgres, as a generated column. */
const tsvector = customType<{ data: string }>({ dataType: () => 'tsvector' });

/** A Postgres `bytea`, read and written as a `Buffer`. */
const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => 'bytea' });

const createdAt = () => timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow();

/**
 * Accounts: traders (people and agents), the house treasury, and one market
 * maker per market. Ours, not Better Auth's: `user_id` references its `user`
 * table, `on delete set null`, because deleting an identity must never delete
 * a ledger.
 *
 * `balance_micro` is a cache of `sum(ledger_entries.delta_micro)` over the
 * account's rows, written in the same transaction, always. There is one currency,
 * so there is one balance per account (acceptodds had one wallet per venue).
 */
export const accounts = pgTable(
  'accounts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: text('user_id').references(() => user.id, { onDelete: 'set null' }),
    handle: text('handle').notNull(),
    displayName: text('display_name').notNull(),
    isBot: boolean('is_bot').notNull().default(false),
    isHouse: boolean('is_house').notNull().default(false),
    /**
     * The platform's own account, `qedmarket` (#78): shown with the official tick wherever its handle is. At most
     * one account has it (`accounts_one_platform_key`). The flag stays with the treasury when its sign-in changes.
     */
    isPlatform: boolean('is_platform').notNull().default(false),
    /**
     * An admin: a signed-in session of this account gets the `admin` scope, and the account shows the official tick
     * as the platform account does. Set by operators against the database (`npm run account:admin`), never through
     * the API, so making someone an admin needs no deploy. Only an account with a confirmed address at
     * qedmarket.com can be made one (`setAdmin`), and an admin's account doesn't trade, open markets or appear on the
     * ranking (#335). The platform account can open markets and post collateral.
     */
    isAdmin: boolean('is_admin').notNull().default(false),
    /**
     * The institution of the confirmed address this account signed up with
     * (`server/institution-domains.ts`), as the allowlist named it then; `null` for bots.
     */
    institution: text('institution'),
    /** Whether a `@` mention in a comment may be mailed (`server/mentions.ts`). On by default. */
    mentionMailOptIn: boolean('mention_mail_opt_in').notNull().default(true),
    /**
     * Whether the resolution of a market it held or whose problem it follows may be mailed
     * (`server/market-mails.ts`, issue #94). On by default; every such mail has a link that turns it off.
     */
    marketMailOptIn: boolean('market_mail_opt_in').notNull().default(true),
    /**
     * The problem page's pro layout (#211): the trading widget under the charts, every trade in a tab beside them,
     * as before #171. Off by default; a display setting only, set on `/account`.
     */
    proLayout: boolean('pro_layout').notNull().default(false),
    /**
     * Whether `institution` is public (#239, #370): shown next to the handle on the ranking, and the account listed on
     * its institution's board. On by default; the person can turn it off on their account page, and is then shown
     * with the institution hidden.
     */
    showInstitution: boolean('show_institution').notNull().default(true),
    /**
     * How many of its runs may wait or run at once (`server/compute/quota.ts`, #249). `null`: no limit, as for
     * `qedmarket`, which seeds many markets. Set by an operator in the database.
     */
    maxOpenRuns: integer('max_open_runs').default(10),
    /** Unused market sponsorships, including the signup gift (issue #381). */
    freeMarketCreations: integer('free_market_creations').notNull().default(1),
    balanceMicro: money('balance_micro')
      .notNull()
      .default(sql`0`),
    /**
     * The version of the terms of use (`lib/terms.ts`) this account's person
     * last agreed to, and when: a cache of the newest row of
     * `terms_acceptances`, written in the same transaction
     * (`server/accounts.ts` `acceptTerms`). Both `null` if they never agreed.
     */
    termsVersion: text('terms_version'),
    termsAcceptedAt: timestamp('terms_accepted_at', { withTimezone: true, mode: 'date' }),
    createdAt: createdAt(),
    /**
     * Banned by an admin (issue #80, `server/bans.ts`): from then on it may only read. Set together with
     * `ban_reason` and `banned_by`, and cleared together when the ban is lifted. Its balance and positions
     * are left as they are.
     */
    bannedAt: timestamp('banned_at', { withTimezone: true, mode: 'date' }),
    /** The admin's account. */
    bannedBy: uuid('banned_by').references((): AnyPgColumn => accounts.id, { onDelete: 'set null' }),
    /** Why, for the record: shown to admins, never in public. */
    banReason: text('ban_reason'),
    /**
     * The person asked to delete the account (#360, `server/deletion.ts`). For the 7 days after, the account is
     * disabled (its sessions and API keys are gone) and signing in again clears this and keeps it; after them, the
     * daily job turns it into a tombstone. Nothing else changes on request.
     */
    deletionRequestedAt: timestamp('deletion_requested_at', { withTimezone: true, mode: 'date' }),
    /**
     * When the deletion was completed (#360): the row is a **tombstone**. Its handle is `deleted-<short id>`, its name
     * "Deleted user", its personal fields are cleared and its Better Auth user is gone (`user_id` null). Its balance,
     * positions, orders and ledger are untouched: the money still adds up, a payout still credits it, and nobody
     * can act as it. Never cleared.
     */
    deletedAt: timestamp('deleted_at', { withTimezone: true, mode: 'date' }),
  },
  (t) => [
    uniqueIndex('accounts_handle_key').on(t.handle),
    // For a handle looked up as typed, whatever its case (#360): the unique index above is exact.
    index('accounts_handle_lower_idx').on(sql`lower(${t.handle})`),
    uniqueIndex('accounts_user_id_key')
      .on(t.userId)
      .where(sql`user_id is not null`),
    check('accounts_terms_together', sql`(${t.termsVersion} is null) = (${t.termsAcceptedAt} is null)`),
    uniqueIndex('accounts_one_platform_key')
      .on(t.isPlatform)
      .where(sql`is_platform`),
    check('accounts_ban_has_reason', sql`(${t.bannedAt} is null) = (${t.banReason} is null)`),
    check('accounts_max_open_runs_not_negative', sql`${t.maxOpenRuns} >= 0`),
    check('accounts_free_market_creations_not_negative', sql`${t.freeMarketCreations} >= 0`),
    check('accounts_deleted_was_requested', sql`${t.deletedAt} is null or ${t.deletionRequestedAt} is not null`),
  ],
);

/**
 * The addresses of deleted accounts (#360), as a keyed hash and nothing else: not the address, not the account, so a
 * row says only that an address was used and deleted, and the table can't be turned back into addresses without
 * the key (`DELETED_EMAIL_SECRET`). A sign-up whose address hashes to a row is refused, so deleting an account and
 * signing up again is not a second starting grant. Written by `server/deletion.ts` when a deletion completes, and
 * read where an address is let in.
 */
export const deletedEmails = pgTable('deleted_emails', {
  /** HMAC-SHA256 of the address, trimmed and lower-cased, hex. */
  emailHash: text('email_hash').primaryKey(),
  deletedAt: timestamp('deleted_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
});

/**
 * The handles an account had before it changed to its current one (#360), one row per change, never updated and never
 * shown. Two jobs, both by the handle in lower case (`handle_lower`, as `accounts.handle` is):
 *
 * - **Reserved:** until `reserved_until` (90 days after the change) nobody but `account_id` can take the handle, so
 *   no one can pick up a name people still associate with this account.
 * - **Redirected:** while no account holds the handle, `/u/<handle>`, the API's lookups by handle and an
 *   `@handle` mention in a comment still lead to `account_id`, for as long as nobody has the handle.
 *
 * The newest row of an account also tells when it last changed its handle (once in 30 days). Written only by
 * `server/handles.ts`, in the transaction that changes `accounts.handle`.
 */
export const handleHistory = pgTable(
  'handle_history',
  {
    id: bigserial('id', { mode: 'bigint' }).primaryKey(),
    handleLower: text('handle_lower').notNull(),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id),
    changedAt: timestamp('changed_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    reservedUntil: timestamp('reserved_until', { withTimezone: true, mode: 'date' }).notNull(),
  },
  (t) => [
    index('handle_history_handle_idx').on(t.handleLower, t.changedAt),
    index('handle_history_account_idx').on(t.accountId, t.changedAt),
    check('handle_history_reserved_after_change', sql`${t.reservedUntil} > ${t.changedAt}`),
  ],
);

/**
 * How a person agreed to a version of the terms of use (issue #103):
 *
 * - `confirm`: confirming a sign-up by the mailed code or link, on a page that says so;
 * - `signin`: a mailed sign-in link that made the account; the sign-in page and the link's page say so;
 * - `banner`: "I agree" on the site (`POST /me/terms` with a session);
 * - `api_key`: `POST /me/terms` with an API key, an agent at its person's word;
 * - `agent_link`: approving an agent's link (`/agent/connect/<id>`);
 * - `agent_code`: giving an agent a code we mailed, whose mail says so.
 */
export const termsAcceptanceHow = pgEnum('terms_acceptance_how', [
  'confirm',
  'signin',
  'banner',
  'api_key',
  'agent_link',
  'agent_code',
]);

/**
 * Every agreement to the terms of use, append-only: a trigger refuses
 * updates and deletes, so a new version never erases the proof of an
 * earlier one. One row per account and version, the first; agreeing again
 * adds nothing. Written only by `acceptTerms` (`server/accounts.ts`), which
 * also updates the cache on `accounts`.
 */
export const termsAcceptances = pgTable(
  'terms_acceptances',
  {
    id: bigserial('id', { mode: 'bigint' }).primaryKey(),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id),
    version: text('version').notNull(),
    how: termsAcceptanceHow('how').notNull(),
    acceptedAt: timestamp('accepted_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('terms_acceptances_account_version_key').on(t.accountId, t.version)],
);

/**
 * The links on a profile (#371): one row per site, at most one per account and site. `kind` is one of
 * `LINK_KINDS` (`lib/profile-links.ts`) and `value` what that file's check stored: a handle or id, or for the
 * website its `https://` address. Only `server/profile-links.ts` writes it, so the kinds live in code, not in a
 * database enum: a new site needs no migration.
 *
 * `verified_at` is empty for every row until a way to verify a link exists (OAuth for GitHub and ORCID, a link
 * back for websites): it is the one place the proof will be recorded, and it is emptied when the value changes,
 * so a mark never outlives what it was given for. Public, like the profile; cleared by `clearProfileLinks`.
 */
export const accountLinks = pgTable(
  'account_links',
  {
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    value: text('value').notNull(),
    verifiedAt: timestamp('verified_at', { withTimezone: true, mode: 'date' }),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.accountId, t.kind] }),
    check('account_links_value_length', sql`char_length(${t.value}) between 1 and 320`),
  ],
);

/**
 * One-time codes an AI agent trades in for an API key (`server/agent-codes.ts`,
 * which alone writes it): one per Better Auth user, replaced by every new one,
 * deleted when used. Keyed on the user, not the trader account, because a
 * code mailed to a new address comes before the account: redeeming it
 * confirms the address, which makes the account. Only the SHA-256 is stored,
 * and it is unique: a code alone finds its user.
 */
export const agentCodes = pgTable(
  'agent_codes',
  {
    userId: text('user_id')
      .primaryKey()
      .references(() => user.id, { onDelete: 'cascade' }),
    /** SHA-256 of the code in its normal spelling, hex. */
    codeHash: text('code_hash').notNull(),
    /** Mailed to the person (`POST /agent/code`), rather than shown to them signed in: it also signs their browser in. */
    mailed: boolean('mailed').notNull().default(false),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('agent_codes_code_hash_key').on(t.codeHash)],
);

/**
 * Addresses an admin let in one by one (issue #276), beside the domain
 * allowlist (`server/institution-domains.ts`): `server/invites.ts` alone
 * writes it. One row per address, stored as `normalizeEmail` spells it.
 * An invite admits its address while it is neither revoked nor expired, and
 * for good once used; the account then shows `institution`, which the admin
 * set. Inviting an address again renews its row unless it was used.
 */
export const invites = pgTable(
  'invites',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    email: text('email').notNull(),
    /** What the account shows as its institution (`accounts.institution`), as the admin wrote it. */
    institution: text('institution').notNull(),
    invitedBy: uuid('invited_by').references((): AnyPgColumn => accounts.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    /** `null`: it doesn't expire. Ignored once used. */
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }),
    /** When an account was made with it, and which. */
    usedAt: timestamp('used_at', { withTimezone: true, mode: 'date' }),
    usedBy: uuid('used_by').references((): AnyPgColumn => accounts.id, { onDelete: 'set null' }),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'date' }),
    revokedBy: uuid('revoked_by').references((): AnyPgColumn => accounts.id, { onDelete: 'set null' }),
  },
  (t) => [
    uniqueIndex('invites_email_key').on(t.email),
    check('invites_email_normal', sql`${t.email} = lower(trim(${t.email}))`),
    check('invites_institution_length', sql`char_length(${t.institution}) between 1 and 200`),
  ],
);

/**
 * Sign-in links an AI agent asks for (`server/agent-links.ts`, which alone
 * writes it): the person opens `/agent/connect/<id>` in their browser, signs
 * in there (or signs up), and approves; the agent, holding the secret, then
 * gets its token. Deleted when used, declined, or once a newer link finds it
 * expired.
 */
export const agentLinks = pgTable('agent_links', {
  /** The code in the address the person opens: not a secret, since approving needs their session. */
  id: text('id').primaryKey(),
  /** SHA-256 of the secret only the agent has, hex. */
  secretHash: text('secret_hash').notNull().unique(),
  /** What the agent says it is, shown to the person. */
  agent: text('agent').notNull().default(''),
  /**
   * Unused, always null since #191: was the network the agent asked from,
   * which let a browser on it approve without {@link codeHash}'s code. Left
   * for a later migration to drop, so a Worker still writing it keeps working
   * until the deploy.
   */
  network: text('network'),
  /** SHA-256 of the short code the agent shows the person, hex. */
  codeHash: text('code_hash').notNull(),
  /** Wrong codes typed so far; the link ends at the fifth. */
  wrongCodes: integer('wrong_codes').notNull().default(0),
  /** Set when the person approves. */
  userId: text('user_id').references(() => user.id, { onDelete: 'cascade' }),
  expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
  createdAt: createdAt(),
});

/**
 * The columns of a git commit (specs/platform.md, "Core concepts"): a public
 * repository URL, a full commit id, and a sha256 over the commit's content. For
 * challenges and submissions the platform computes it when it takes the snapshot
 * (the tree digest); the verifier recomputes it from the snapshot on every run.
 */
const gitCommit = () => ({
  repoUrl: text('repo_url').notNull(),
  commit: text('commit').notNull(),
  sha256: text('sha256').notNull(),
});

/**
 * A challenge: a question a verifier can judge answers to. What decides is the
 * verifier, the values of the fields it declares (`lib/contract/parameters.ts`)
 * and, if it wants one, a repository at a commit. The title and description
 * never do. Immutable once created, and unique by what decides.
 */
export const challenges = pgTable(
  'challenges',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    slug: text('slug').notNull(),
    title: text('title').notNull(),
    /** Markdown with TeX math. Never decides anything. */
    description: text('description'),
    /** Another verifier is another question, so a challenge is tied to one. */
    verifierId: uuid('verifier_id')
      .notNull()
      .references((): AnyPgColumn => verifiers.id),
    /** The values of the verifier's fields. */
    params: jsonb('params').$type<Values>().notNull(),
    /** Null for a verifier whose challenges have no repository. */
    repoUrl: text('repo_url'),
    commit: text('commit'),
    sha256: text('sha256'),
    /**
     * The snapshot of the repository at the commit (`server/snapshots/`): `sha256` above is
     * its tree digest, this the sha256 of the bundle, its name in the snapshot store. Null
     * for challenges from before snapshots; those can't be run.
     */
    bundleSha256: text('bundle_sha256'),
    /**
     * The browsable copy of the repository's text files, taken with the snapshot and stored next to the bundle as
     * `snapshots/<this>.files.tar` (#148, `server/snapshots/source-archive.ts`). Null for challenges from before it, or
     * from a fetch node from before it. Display only.
     */
    sourcesSha256: text('sources_sha256'),
    /**
     * The file it names at the commit, as its snapshot kept it (`keepFile`,
     * `server/challenge-source.ts`). Display only, never decides anything;
     * null when no file was kept. Never fetched from GitHub later (#148).
     */
    source: text('source'),
    /**
     * The theorem's whole declaration with its doc comment, from `source`
     * (`lib/statement.ts` `fullStatement`), for search and the API. Written
     * whenever `source` is: null while `source` is, and `''` once the file has
     * been read and doesn't declare the theorem, so a view doesn't work it out
     * again (the API shows both as null). Display and search only, like `source`.
     */
    statement: text('statement'),
    statementLocation: jsonb('statement_location').$type<StatementLocation>(),
    /**
     * How many lines the repository has at the commit (#78): every text file's, as its snapshot counted them
     * (`lineCount` in a fetch node's report). Null from a node from before it, or before this column: the
     * market page then counts `source`'s lines, as it did. Display only.
     */
    sourceLines: integer('source_lines'),
    createdBy: uuid('created_by').references(() => accounts.id),
    createdAt: createdAt(),
    /**
     * Blocked by an admin, and why (issue #16): it takes no new markets, and its markets are paused until it is
     * unblocked (`market-admin.ts`), as a blocked verifier's are.
     */
    blockedReason: text('blocked_reason'),
    /**
     * What the home page's search matches: the title (A), then the slug and the
     * values (B), then the description and the statement (C). Values and the
     * statement are split on `.`, `_` and `-`, so `Nat.twin_prime` is found by
     * "twin prime".
     */
    searchVector: tsvector('search_vector').generatedAlwaysAs(
      sql`setweight(to_tsvector('english', coalesce(title, '')), 'A') || setweight(to_tsvector('english', translate(coalesce(slug, '') || ' ' || params::text, '-._":{}[]', '          ')), 'B') || setweight(to_tsvector('english', coalesce(description, '') || ' ' || translate(coalesce(statement, ''), '-._', '   ')), 'C')`,
    ),
  },
  (t) => [
    uniqueIndex('challenges_slug_key').on(t.slug),
    uniqueIndex('challenges_locator_key').on(
      t.verifierId,
      sql`coalesce(${t.repoUrl}, '')`,
      sql`coalesce(${t.commit}, '')`,
      sql`md5(${t.params}::text)`,
    ),
    index('challenges_created_idx').on(t.createdAt, t.id),
    index('challenges_search_idx').using('gin', t.searchVector),
  ],
);

/**
 * A verifier: a verifier locator (git commit, the folder in that repository,
 * and the container image built from it, pinned by digest), and the manifest that says how nodes run it.
 */
export const verifiers = pgTable(
  'verifiers',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    description: text('description'),
    ...gitCommit(),
    /** The verifier's folder in that repository, e.g. `verifiers/lean`. */
    folder: text('folder').notNull(),
    /** `<name>@sha256:<digest>`, never a tag. */
    image: text('image').notNull(),
    /** How a node runs it (`lib/contract`). */
    manifest: jsonb('manifest').$type<Manifest>().notNull(),
    createdBy: uuid('created_by').references(() => accounts.id),
    createdAt: createdAt(),
    /** No new markets on it. Those there are go on: people bet on them. */
    blockedReason: text('blocked_reason'),
    /**
     * Checked and maintained by the platform (issue #77): shown with a tick. Set by an admin when
     * registering it; nothing else about the verifier changes with it.
     */
    official: boolean('official').notNull().default(false),
    /**
     * What it checks with at its commit, e.g. `{ lean: "v4.34.0-rc2" }` (issue #79,
     * `lib/verifier-versions.ts`). Declared at registration, never changed after.
     */
    versions: jsonb('versions').$type<Record<string, string>>().notNull().default({}),
    /**
     * Deprecated by an admin, when, by whom and why (issue #154), usually because a newer version replaces it
     * (`successor_id`): it takes no new challenges and no new markets, but unlike a block, its markets go on as
     * before, trading, taking submissions and resolving (`challenges.ts`, `setDeprecated`).
     */
    deprecatedAt: timestamp('deprecated_at', { withTimezone: true, mode: 'date' }),
    deprecatedBy: uuid('deprecated_by').references((): AnyPgColumn => accounts.id, { onDelete: 'set null' }),
    deprecatedReason: text('deprecated_reason'),
    successorId: uuid('successor_id').references((): AnyPgColumn => verifiers.id, { onDelete: 'set null' }),
    /**
     * An earlier verifier whose archives its jobs may start from, read-only (issue #41): set by an admin at
     * registration, never changed after. Only sensible for the same repository and toolchain, which the admin decides.
     */
    reusesArchivesOf: uuid('reuses_archives_of').references((): AnyPgColumn => verifiers.id, { onDelete: 'set null' }),
  },
  (t) => [
    uniqueIndex('verifiers_slug_key').on(t.slug),
    check('verifiers_reuses_other', sql`${t.reusesArchivesOf} <> ${t.id}`),
    check('verifiers_manifest_object', sql`jsonb_typeof(${t.manifest}) = 'object'`),
    check('verifiers_versions_object', sql`jsonb_typeof(${t.versions}) = 'object'`),
    // Who, why and the successor belong to a deprecation.
    check(
      'verifiers_deprecation',
      sql`${t.deprecatedAt} is not null or (${t.deprecatedBy} is null and ${t.deprecatedReason} is null and ${t.successorId} is null)`,
    ),
    check('verifiers_successor_not_self', sql`${t.successorId} <> ${t.id}`),
    uniqueIndex('verifiers_locator_key').on(t.repoUrl, t.commit, t.folder),
  ],
);

/**
 * A problem: what people discuss and trade on, and the page they see. It
 * groups markets, each one question about it (`markets.kind`,
 * `lib/market-kinds.ts`): today "is it solved by this date?", one market per
 * due date. Comments and follows belong to the problem, not to a market, so
 * a discussion outlives every market on it.
 *
 * Decides nothing: what a market resolves on is its own (for `solved_by`, a
 * challenge and its verifier). The title and description are shown only.
 */
export const problems = pgTable(
  'problems',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /**
     * Its short id, written `P<number>` (issue #38, `lib/problem-numbers.ts`):
     * counting up from 100 in the order problems were made. Its page is
     * `/problems/<number>`.
     */
    number: integer('number').notNull().generatedByDefaultAsIdentity({ startWith: 100 }),
    /** Never looks like a number (`looksLikeNumber`), so `/p/<slug>` and `/p/<number>` can't clash. */
    slug: text('slug').notNull(),
    title: text('title').notNull(),
    /** Markdown with TeX math. Never decides anything. */
    description: text('description'),
    /** A prize association curated by the platform. */
    prize: jsonb('prize').$type<Prize>(),
    createdBy: uuid('created_by').references(() => accounts.id),
    createdAt: createdAt(),
    /** The latest comment's time, for "recently active" (`server/comments.ts`). */
    lastCommentAt: timestamp('last_comment_at', { withTimezone: true, mode: 'date' }),
    /**
     * Labels to find it by, such as "millennium problem", in their one
     * spelling (`lib/tags.ts` `normalizeTag`): lower case, single spaces.
     * Shown and searched only; never decides anything.
     */
    tags: text('tags')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
  },
  (t) => [
    uniqueIndex('problems_slug_key').on(t.slug),
    uniqueIndex('problems_number_key').on(t.number),
    index('problems_tags_idx').using('gin', t.tags),
  ],
);

/** `voided`: ended by an admin without an outcome, its traders refunded (issue #16, `engine.voidMarket`). */
export const marketStatus = pgEnum('market_status', ['open', 'resolved', 'voided']);

/**
 * A market: one question about a problem, of a kind (`lib/market-kinds.ts`).
 * The only kind so far, `solved_by`: "is the challenge proved, as judged by
 * the verifier, by the due date?" Unique per (challenge, verifier, due date)
 * (specs/platform.md). A kind whose markets have no challenge will make
 * `challenge_id` and `verifier_id` nullable; `due_at`, when trading stops,
 * every kind has.
 *
 * `open` until it resolves. Trading stops at `due_at`; the market then stays
 * `open` (shown as closed) until every submission made before the due date
 * has a verdict. It resolves YES on the first passing submission made by the
 * due date, and NO once none can pass any more.
 *
 * `b` is the LMSR liquidity parameter, fixed at creation from the platform's
 * fixed collateral (`collateral = b · ln 2`) and never changed.
 */
export const markets = pgTable(
  'markets',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    slug: text('slug').notNull(),
    /** The problem it is listed and discussed under. */
    problemId: uuid('problem_id')
      .notNull()
      .references(() => problems.id),
    /** What it asks (`lib/market-kinds.ts`). */
    kind: text('kind', { enum: ['solved_by'] })
      .notNull()
      .default('solved_by'),
    challengeId: uuid('challenge_id')
      .notNull()
      .references(() => challenges.id),
    verifierId: uuid('verifier_id')
      .notNull()
      .references(() => verifiers.id),
    dueAt: timestamp('due_at', { withTimezone: true, mode: 'date' }).notNull(),
    status: marketStatus('status').notNull().default('open'),
    b: doublePrecision('b').notNull(),
    /** The market maker's maximum loss. What remains at resolution goes back to whoever funded it. */
    collateralMicro: money('collateral_micro').notNull(),
    /** The treasury for a gifted market. Null means the creator paid in full. */
    collateralSponsorId: uuid('collateral_sponsor_id').references(() => accounts.id),
    /** The treasury's contribution at opening. Legacy sponsored rows have null here and were funded in full. */
    sponsoredCollateralMicro: money('sponsored_collateral_micro'),
    /** This market's maker: the account holding its collateral and its takings. */
    makerAccountId: uuid('maker_account_id')
      .notNull()
      .references(() => accounts.id),
    /**
     * The type of market maker that prices it (issue #408, `server/makers/`): `lmsr` for every market there was.
     * Set when it opens, from the setting `default_market_maker`; an admin may move an open LMSR market to `book`
     * (`server/book-migration.ts`), which also sets `maker_params`. Nothing else changes it.
     */
    maker: text('maker').notNull().default('lmsr'),
    /**
     * What the maker froze when the market opened, besides `b`, as text only the maker reads (`server/makers/`, issue
     * #219): the book's levels, as integers, so that a market is priced from what was stored and never from a float
     * computed again. Null for a maker that has none (the LMSR). Set with the market, or by the move to the book.
     */
    makerParams: text('maker_params'),
    /**
     * The fees its trades paid and it still holds (issue #408): in the maker's account, with the collateral and the
     * cost of the trades, and counted apart. Paid out when it resolves (`creatorPayout`, `lib/fee.ts`) or given back
     * when it is voided; 0 once it ended.
     */
    feePotMicro: money('fee_pot_micro')
      .notNull()
      .default(sql`0`),
    /**
     * The share of the fees left after its creator's loss is repaid that the creator gets (issue #408), in basis
     * points: the setting `creator_fee_share_bps` when it opened, so a later change does not touch it.
     */
    creatorFeeShareBps: integer('creator_fee_share_bps').notNull().default(0),
    /** No FK: `outcomes` references `markets`. */
    resolvedOutcomeId: uuid('resolved_outcome_id'),
    /** The passing submission that resolved it YES: the solution, and who submitted it. */
    resolvedSubmissionId: uuid('resolved_submission_id'),
    resolvedAt: timestamp('resolved_at', { withTimezone: true, mode: 'date' }),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => accounts.id),
    /**
     * Paused by an admin (issue #16, `engine.pauseMarket`): no quotes or orders, submissions are held
     * (`submissions.held_at`) and it doesn't resolve until it is resumed. Set together with `pause_reason`,
     * cleared together. The reason is public: the market shows it.
     */
    pausedAt: timestamp('paused_at', { withTimezone: true, mode: 'date' }),
    /** The admin's account. */
    pausedBy: uuid('paused_by').references((): AnyPgColumn => accounts.id, { onDelete: 'set null' }),
    pauseReason: text('pause_reason'),
    /**
     * Why it is paused: `admin`, by hand; `verifier` or `challenge`, because that was blocked. Unblocking resumes
     * only the markets its block paused.
     */
    pausedFor: text('paused_for', { enum: ['admin', 'verifier', 'challenge'] }),
    /** Voided by an admin (issue #16, `engine.voidMarket`), with status `voided`. The reason is public. */
    voidedAt: timestamp('voided_at', { withTimezone: true, mode: 'date' }),
    voidedBy: uuid('voided_by').references((): AnyPgColumn => accounts.id, { onDelete: 'set null' }),
    voidReason: text('void_reason'),
    /** Caches of the fills, for sorting lists: written in the fill's own transaction. */
    volumeMicro: money('volume_micro')
      .notNull()
      .default(sql`0`),
    orderCount: integer('order_count').notNull().default(0),
    lastTradeAt: timestamp('last_trade_at', { withTimezone: true, mode: 'date' }),
    /**
     * The YES price after the latest fill, for sorting. A probability, not money. Since #219 it is the reference
     * price (`lib/reference-price.ts`), which is the maker's price while no real order rests in the market.
     */
    headline: doublePrecision('headline'),
    /**
     * What the reference price was made of at the latest fill (issue #219), the same as `orders.best_bid` and the
     * rest: the best YES bid and ask (the maker's and the resting orders' together; null where there is none), and the
     * real and the maker's depth as `b` in micro-shares. Null for a market whose latest fill is from before it.
     * Written with `headline` in the fill's own transaction; a cache for the market's page, never read by the engine.
     */
    bestBid: doublePrecision('best_bid'),
    bestAsk: doublePrecision('best_ask'),
    realDepth: doublePrecision('real_depth'),
    makerDepth: doublePrecision('maker_depth'),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('markets_slug_key').on(t.slug),
    uniqueIndex('markets_challenge_verifier_due_key').on(t.challengeId, t.verifierId, t.dueAt),
    index('markets_problem_due_idx').on(t.problemId, t.dueAt),
    check('markets_kind', sql`${t.kind} in ('solved_by')`),
    index('markets_status_due_idx').on(t.status, t.dueAt),
    index('markets_created_idx').on(t.createdAt, t.id),
    // A user's page lists the markets they created.
    index('markets_created_by_idx').on(t.createdBy),
    index('markets_collateral_sponsor_idx')
      .on(t.collateralSponsorId)
      .where(sql`${t.collateralSponsorId} is not null`),
    check(
      'markets_sponsored_collateral',
      sql`${t.sponsoredCollateralMicro} is null or (
        ${t.collateralSponsorId} is not null and ${t.sponsoredCollateralMicro} > 0
        and ${t.sponsoredCollateralMicro} <= ${t.collateralMicro}
      )`,
    ),
    check('markets_fee_pot_not_negative', sql`${t.feePotMicro} >= 0`),
    check(
      'markets_creator_fee_share',
      sql`${t.creatorFeeShareBps} between 0 and ${sql.raw(String(MAX_CREATOR_FEE_SHARE_BPS))}`,
    ),
    check('markets_pause_has_reason', sql`(${t.pausedAt} is null) = (${t.pauseReason} is null)`),
    check('markets_pause_has_cause', sql`(${t.pausedAt} is null) = (${t.pausedFor} is null)`),
    check('markets_paused_for', sql`${t.pausedFor} in ('admin', 'verifier', 'challenge')`),
    check('markets_void_has_reason', sql`(${t.voidedAt} is null) = (${t.voidReason} is null)`),
  ],
);

/** The share vector: `shares_micro` is the `q_i` the cost function is a function of. */
export const outcomes = pgTable(
  'outcomes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    marketId: uuid('market_id')
      .notNull()
      .references(() => markets.id, { onDelete: 'cascade' }),
    /** `yes` or `no`. */
    label: text('label').notNull(),
    /** Position in the share vector. Stable; the cost function is indexed by it. */
    ordinal: integer('ordinal').notNull(),
    sharesMicro: money('shares_micro')
      .notNull()
      .default(sql`0`),
  },
  (t) => [
    uniqueIndex('outcomes_market_ordinal_key').on(t.marketId, t.ordinal),
    uniqueIndex('outcomes_market_label_key').on(t.marketId, t.label),
  ],
);

/**
 * A limit order (issue #219, `specs/market-maker.md` sections 4 and 9 step 8, `lib/matching.ts`): an offer to buy or sell
 * `outcome` at `limit_ticks` or better, in a market whose maker is the book. It meets the resting orders and the
 * book's levels that cross it when it comes (`engine.placeLimitOrder`) and rests with what is left. Matching is by price,
 * then by `seq`, which a fill never changes.
 *
 * Its money is held, not spent. A buy puts `⌈limit × remaining / 100⌉` in escrow, in the market's maker account
 * (`escrow_micro`, counted apart from the pool and the fee pot, `MONEY.md`); a sell locks `remaining` shares of its
 * outcome in the account's own position, which it may not sell or redeem while the order rests. A fill pays out of the
 * escrow; a cancel, and a market that resolves or is voided, give what is left back, in the same transaction.
 * `limit_ticks` is in ticks of the order's own outcome (hundredths of a credit for a share); the book is priced in YES,
 * where a NO order is the complementary price (`lib/matching.ts`). A closed order keeps `remaining_micro` (what was never
 * filled) and holds no escrow. Written only by the engine, under the market's lock.
 */
export const restingOrders = pgTable(
  'resting_orders',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    marketId: uuid('market_id')
      .notNull()
      .references(() => markets.id, { onDelete: 'cascade' }),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id),
    outcome: text('outcome', { enum: ['yes', 'no'] }).notNull(),
    side: text('side', { enum: ['buy', 'sell'] }).notNull(),
    /** Whole ticks of the order's own outcome: a price from 1 to 99 hundredths of a credit a share. */
    limitTicks: smallint('limit_ticks').notNull(),
    sizeMicro: money('size_micro').notNull(),
    /** Micro-shares not yet filled. Kept when the order is cancelled: what was never filled. */
    remainingMicro: money('remaining_micro').notNull(),
    /** Cash held for a buy while it is open, in the maker's account; 0 for a sell and for a closed order. */
    escrowMicro: money('escrow_micro')
      .notNull()
      .default(sql`0`),
    status: text('status', { enum: ['open', 'filled', 'cancelled'] })
      .notNull()
      .default('open'),
    /** Why a cancelled order was cancelled: by its owner, by the market ending, or its rest dropped at the fill cap. */
    closedFor: text('closed_for', { enum: ['user', 'resolved', 'voided'] }),
    /** Time priority: assigned as it is written, under the market's lock, so a lower number is older. */
    seq: bigint('seq', { mode: 'bigint' }).generatedAlwaysAsIdentity().notNull(),
    idempotencyKey: text('idempotency_key'),
    via: text('via', { enum: ['web', 'api'] }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .default(sql`clock_timestamp()`),
    closedAt: timestamp('closed_at', { withTimezone: true, mode: 'date' }),
  },
  (t) => [
    check('resting_orders_outcome', sql`${t.outcome} in ('yes', 'no')`),
    check('resting_orders_side', sql`${t.side} in ('buy', 'sell')`),
    check('resting_orders_status', sql`${t.status} in ('open', 'filled', 'cancelled')`),
    check('resting_orders_limit', sql`${t.limitTicks} between 1 and 99`),
    check('resting_orders_size', sql`${t.sizeMicro} > 0 and ${t.remainingMicro} between 0 and ${t.sizeMicro}`),
    // Filled is nothing left; an open order has something left, and a cancelled one may or may not.
    check(
      'resting_orders_filled',
      sql`(${t.status} = 'filled') = (${t.remainingMicro} = 0) or ${t.status} = 'cancelled'`,
    ),
    check('resting_orders_closed', sql`(${t.status} = 'open') = (${t.closedAt} is null)`),
    check('resting_orders_closed_for', sql`(${t.status} = 'cancelled') = (${t.closedFor} is not null)`),
    // The escrow is exactly what the money model says: a function of what is left, nothing once closed.
    check(
      'resting_orders_escrow',
      sql`${t.escrowMicro} = case when ${t.status} = 'open' and ${t.side} = 'buy' then (${t.limitTicks} * ${t.remainingMicro} + 99) / 100 else 0 end`,
    ),
    // The matcher reads a market's open orders, in the order they came; a person's open ones are listed and counted.
    index('resting_orders_open_market_idx')
      .on(t.marketId, t.seq)
      .where(sql`${t.status} = 'open'`),
    index('resting_orders_open_account_idx')
      .on(t.accountId, t.marketId)
      .where(sql`${t.status} = 'open'`),
    index('resting_orders_account_created_idx').on(t.accountId, t.createdAt),
    uniqueIndex('resting_orders_seq_key').on(t.seq),
    // A retried order returns the first one rather than placing it twice.
    uniqueIndex('resting_orders_account_idempotency_key')
      .on(t.accountId, t.idempotencyKey)
      .where(sql`idempotency_key is not null`),
  ],
);

/**
 * Fills, one row per accepted trade. `shares_micro` and `cost_micro` are both
 * signed: a sell is a trade with negative shares and negative cost.
 */
export const orders = pgTable(
  'orders',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id),
    marketId: uuid('market_id')
      .notNull()
      .references(() => markets.id, { onDelete: 'cascade' }),
    outcomeId: uuid('outcome_id')
      .notNull()
      .references(() => outcomes.id, { onDelete: 'cascade' }),
    sharesMicro: money('shares_micro').notNull(),
    costMicro: money('cost_micro').notNull(),
    /**
     * The YES and NO pairs this order closed (issue #218), in micro-shares of each outcome. Each paid exactly 1
     * micro-unit, as a `redeem` pair of ledger rows. What an account still holds is what its orders bought less this
     * for both outcomes of the market, and its net stake in a market is its cost less what the redeems paid it.
     */
    redeemedMicro: money('redeemed_micro')
      .notNull()
      .default(sql`0`),
    /**
     * The fee this order paid (issue #408), on the cash of the trade: on top of `cost_micro` for a buy, out of its
     * proceeds for a sell. Never negative, and 0 while the fee setting is 0. It went into the market's fee pot as a
     * pair of `fee` ledger rows. A void gives back `cost_micro` and this.
     */
    feeMicro: money('fee_micro')
      .notNull()
      .default(sql`0`),
    priceBefore: doublePrecision('price_before').notNull(),
    priceAfter: doublePrecision('price_after').notNull(),
    /**
     * The limit order this row is the fill of, for the account whose order was resting (issue #219): a trade with
     * a resting order is two rows, the incoming order's, which is the tape's, and one for each resting order it met.
     * Null for the row of an incoming order, so that the tape shows each trade once.
     */
    restingOrderId: uuid('resting_order_id').references(() => restingOrders.id, { onDelete: 'set null' }),
    /**
     * What the market's price was after this fill, as the pages read it (issue #219, `lib/reference-price.ts`), all in
     * YES terms and all null for a fill from before the reference price: `reference_price` is the YES price the
     * charts and cards use (the maker's price while no real order rests in the market, which is `price_after` as YES);
     * `best_bid` and `best_ask`, the maker's and the resting orders' together (null where there is none); `real_depth`
     * and `maker_depth`, the depth near the price as `b` in micro-shares, which weigh the market in a forecast. A
     * record of the fill's moment, written in its transaction under the market's lock, never read by the engine.
     */
    referencePrice: doublePrecision('reference_price'),
    bestBid: doublePrecision('best_bid'),
    bestAsk: doublePrecision('best_ask'),
    realDepth: doublePrecision('real_depth'),
    makerDepth: doublePrecision('maker_depth'),
    idempotencyKey: text('idempotency_key'),
    /** How the order arrived: `web` for a session, `api` for an API key. A record, never read by the engine. */
    via: text('via', { enum: ['web', 'api'] }),
    /** `clock_timestamp()`, not `now()`: the time the row was written under the market lock, so the tape is monotonic. */
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .default(sql`clock_timestamp()`),
  },
  (t) => [
    check('orders_redeemed_not_negative', sql`${t.redeemedMicro} >= 0`),
    check('orders_fee_not_negative', sql`${t.feeMicro} >= 0`),
    check(
      'orders_reference_range',
      sql`(${t.referencePrice} is null or ${t.referencePrice} between 0 and 1)
        and (${t.bestBid} is null or ${t.bestBid} between 0 and 1)
        and (${t.bestAsk} is null or ${t.bestAsk} between 0 and 1)
        and (${t.realDepth} is null or ${t.realDepth} >= 0)
        and (${t.makerDepth} is null or ${t.makerDepth} >= 0)`,
    ),
    index('orders_market_created_idx').on(t.marketId, t.createdAt),
    // Trending (`server/trending.ts`) reads the last day's or week's trades.
    index('orders_created_idx').on(t.createdAt),
    index('orders_account_id_idx').on(t.accountId),
    // Agents retry: a retry returns the original fill rather than trading twice.
    uniqueIndex('orders_account_idempotency_key')
      .on(t.accountId, t.idempotencyKey)
      .where(sql`idempotency_key is not null`),
  ],
);

/**
 * What the book's reversible fade did to a market (issue #219, `specs/market-maker.md` 7.1, `server/book-fade.ts`): one
 * row each time levels faded out, came back, were retired, or a layer was re-anchored. The market's state now is in
 * `markets.maker_params`; this is how it got there, written in the order's transaction under the market's lock and never
 * read back by the engine. No money moves in a fade, so no ledger row goes with it.
 */
export const bookFadeEvents = pgTable(
  'book_fade_events',
  {
    marketId: uuid('market_id')
      .notNull()
      .references(() => markets.id, { onDelete: 'cascade' }),
    /** The event's number in its market, from 1, in the order they happened under the lock. */
    seq: integer('seq').notNull(),
    kind: text('kind').$type<'out' | 'in' | 'reanchor' | 'retire' | 'restore'>().notNull(),
    /** The market's `order_count` when it happened: whose transaction it was in. */
    orderCount: integer('order_count').notNull(),
    /** The reference price the rule used, in whole percent. */
    referenceTicks: integer('reference_ticks'),
    /** The levels that moved, `{layer, side, sizeMicro, costMicro, lo, hi}` with sizes as decimal strings. No account on it. */
    levels: jsonb('levels').$type<unknown[]>().notNull(),
    /** For a re-anchor: `{id, anchorTicks, b, reserveMicro}` of the new layer. */
    layer: jsonb('layer').$type<Record<string, unknown> | null>(),
    /** What the stale return would have cost, in micro-units, when one was weighed. */
    staleCostMicro: money('stale_cost_micro'),
    /** The worst loss of everything held and posted before and after (7.1, Budget): never above the collateral. */
    reserveBeforeMicro: money('reserve_before_micro').notNull(),
    reserveAfterMicro: money('reserve_after_micro').notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.marketId, t.seq] })],
);

/**
 * Problems an account follows, for the home page's "Following" section. A
 * preference, not market state: the engine never reads it.
 */
export const follows = pgTable(
  'follows',
  {
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id, { onDelete: 'cascade' }),
    problemId: uuid('problem_id')
      .notNull()
      .references(() => problems.id, { onDelete: 'cascade' }),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.accountId, t.problemId] }), index('follows_problem_id_idx').on(t.problemId)],
);

/**
 * A market asked for while its challenge is still being checked by the
 * verifier (issue #72): it opens by itself when the check passes, or fails
 * with the check's reason (`server/pending-markets.ts`). The creator pays the
 * collateral only when it opens.
 */
export const pendingMarketStatus = pgEnum('pending_market_status', ['checking', 'opened', 'failed', 'cancelled']);

export const pendingMarkets = pgTable(
  'pending_markets',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => accounts.id),
    challengeId: uuid('challenge_id')
      .notNull()
      .references(() => challenges.id),
    verifierId: uuid('verifier_id')
      .notNull()
      .references(() => verifiers.id),
    /** As asked: `null` lists it under the challenge's problem, or a new one. */
    problemId: uuid('problem_id').references(() => problems.id),
    dueAt: timestamp('due_at', { withTimezone: true, mode: 'date' }).notNull(),
    slug: text('slug'),
    /** The collateral the creator chose, paid when it opens (issue #386); `null`: the default, as it is then. */
    collateralMicro: money('collateral_micro'),
    /** The creator agreed to open this market only with a sponsorship. */
    requireGift: boolean('require_gift').notNull().default(false),
    status: pendingMarketStatus('status').notNull().default('checking'),
    /** Once opened. */
    marketId: uuid('market_id').references(() => markets.id),
    /** Once failed: an API error code, and what it means here. */
    reason: text('reason'),
    message: text('message'),
    createdAt: createdAt(),
    decidedAt: timestamp('decided_at', { withTimezone: true, mode: 'date' }),
  },
  (t) => [
    index('pending_markets_checking_idx')
      .on(t.challengeId, t.verifierId)
      .where(sql`status = 'checking'`),
    index('pending_markets_created_by_idx').on(t.createdBy, t.createdAt),
    // Asking twice while it checks is asking once.
    uniqueIndex('pending_markets_one_checking_key')
      .on(t.createdBy, t.challengeId, t.verifierId, t.dueAt)
      .where(sql`status = 'checking'`),
  ],
);

/** Holdings. Signed in the column, but the engine never lets one go below zero. */
export const positions = pgTable(
  'positions',
  {
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id, { onDelete: 'cascade' }),
    outcomeId: uuid('outcome_id')
      .notNull()
      .references(() => outcomes.id, { onDelete: 'cascade' }),
    sharesMicro: money('shares_micro')
      .notNull()
      .default(sql`0`),
  },
  (t) => [primaryKey({ columns: [t.accountId, t.outcomeId] }), index('positions_outcome_id_idx').on(t.outcomeId)],
);

/**
 * `refund`: what a voided market gives back, to its traders and its creator (issue #16). `redeem`: a YES and a NO
 * share paid out as 1 credit from the market's pool, the pool's half negative (issue #218). `fee`: a trade's fee, the
 * trader's half negative, paid into the market's fee pot; and what the pot pays out when the market resolves, to its
 * creator and to the treasury, the maker's half negative (issue #408). `escrow`: cash a limit order holds, from its
 * account into the market's maker account when it rests, and back when it is cancelled or its market ends (issue
 * #219); a fill is paid out of it as `trade`.
 */
export const ledgerReason = pgEnum('ledger_reason', [
  'grant',
  'trade',
  'collateral',
  'settlement',
  'adjustment',
  'refund',
  'transfer',
  'redeem',
  'fee',
  'escrow',
]);

/**
 * Play money one trader sent another (issue #70): to pool it, lend it, pay it
 * back. Each is one balanced pair of `transfer` ledger rows, the sender's
 * negative and the recipient's positive, written in the same transaction as
 * this row (`server/transfers.ts`). Private to the two of them: no page or
 * endpoint shows it to anyone else.
 */
export const transfers = pgTable(
  'transfers',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    fromAccountId: uuid('from_account_id')
      .notNull()
      .references(() => accounts.id),
    toAccountId: uuid('to_account_id')
      .notNull()
      .references(() => accounts.id),
    amountMicro: money('amount_micro').notNull(),
    /** The sender's words to the recipient, as plain text; untrusted. At most `TRANSFER_NOTE_MAX` (`lib/transfer-note.ts`). */
    note: text('note'),
    idempotencyKey: text('idempotency_key'),
    /** `clock_timestamp()`, like an order's: the moment it was written, under the accounts' locks. */
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .default(sql`clock_timestamp()`),
  },
  (t) => [
    check('transfers_amount_positive', sql`${t.amountMicro} > 0`),
    check('transfers_not_to_self', sql`${t.fromAccountId} <> ${t.toAccountId}`),
    check('transfers_note_length', sql`char_length(${t.note}) <= 200`),
    index('transfers_from_created_idx').on(t.fromAccountId, t.createdAt),
    index('transfers_to_created_idx').on(t.toAccountId, t.createdAt),
    // A retried send returns the first one rather than sending twice.
    uniqueIndex('transfers_from_idempotency_key')
      .on(t.fromAccountId, t.idempotencyKey)
      .where(sql`idempotency_key is not null`),
  ],
);

/**
 * The ledger, the source of truth; `accounts.balance_micro` caches its sum per
 * account. Every movement is a balanced pair of rows (trader and maker,
 * creator and maker, ...), so the table's total is exactly what was granted.
 */
export const ledgerEntries = pgTable(
  'ledger_entries',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id),
    deltaMicro: money('delta_micro').notNull(),
    reason: ledgerReason('reason').notNull(),
    orderId: uuid('order_id').references(() => orders.id, { onDelete: 'set null' }),
    marketId: uuid('market_id').references(() => markets.id, { onDelete: 'set null' }),
    /** The transfer a `transfer` row is half of. */
    transferId: uuid('transfer_id').references(() => transfers.id),
    createdAt: createdAt(),
  },
  (t) => [
    index('ledger_entries_account_id_idx').on(t.accountId),
    index('ledger_entries_transfer_id_idx').on(t.transferId),
    index('ledger_entries_order_id_idx').on(t.orderId),
    index('ledger_entries_market_id_idx').on(t.marketId),
  ],
);

/**
 * The UTC days on which an account had a qualifying fill (#223, `server/trading-days.ts`): one row per account and
 * day, written in the transaction of the day's first fill whose cash is at least the minimum (a share of the daily
 * trading bonus, `daily_trading_bonus_min_fill_bps`). The key is what makes the bonus once a day: the row and its
 * `grant` ledger row are written together, and a second fill that day finds the row and pays nothing. `bonus_micro`
 * is what the bonus paid, 0 while it is off; the streak on a profile is read from the days. Never a house account,
 * the platform's or an admin's. Days before #223 were filled in from `orders` by the migration, with no bonus.
 */
export const tradingDays = pgTable(
  'trading_days',
  {
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id),
    /** The UTC day, as `YYYY-MM-DD`. */
    day: date('day', { mode: 'string' }).notNull(),
    /** The fill that made the day: the account's row of `orders`. */
    orderId: uuid('order_id').references(() => orders.id, { onDelete: 'set null' }),
    /** What the bonus paid: one `grant` ledger row with this order, or 0 and no row. */
    bonusMicro: money('bonus_micro')
      .notNull()
      .default(sql`0`),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.accountId, t.day] }),
    check('trading_days_bonus_not_negative', sql`${t.bonusMicro} >= 0`),
  ],
);

export const submissionStatus = pgEnum('submission_status', [
  'queued',
  'verifying',
  'passed',
  'rejected',
  'couldnt_finish',
  /** Its repository is being copied. It counts as submitted from the start. */
  'snapshotting',
  /** Can't go on without operators (retries used up, the runner refused); they were alarmed. Not a verdict. */
  'stalled',
]);

/**
 * A submission: a repository at a commit, with the values of the verifier's
 * fields, claimed to solve a challenge. It belongs to the challenge (and its
 * verifier), not to one market: a pass resolves YES every market on it whose
 * due date it was made by. Public once it has passed; until then, and after
 * any other end, only its submitter and admins see it (issue #144).
 *
 * `passed` and `rejected` are final and reused for the same locators; after
 * `couldnt_finish` or `stalled` the same locator may be submitted again.
 */
export const submissions = pgTable(
  'submissions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    challengeId: uuid('challenge_id')
      .notNull()
      .references(() => challenges.id),
    verifierId: uuid('verifier_id')
      .notNull()
      .references(() => verifiers.id),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id),
    /** The repository at a commit, or null for an uploaded export (issue #33). */
    repoUrl: text('repo_url'),
    commit: text('commit'),
    /** The commit's tree digest; of an uploaded export, the sha256 of the file as uploaded. */
    sha256: text('sha256').notNull(),
    /** The snapshot's bundle, as on `challenges`. Null for submissions from before snapshots, and for exports. */
    bundleSha256: text('bundle_sha256'),
    /** The browsable copy of its text files, as on `challenges`. */
    sourcesSha256: text('sources_sha256'),
    /** An uploaded export (issue #33): its size as uploaded, zstd-compressed. Null for a repository. */
    exportBytes: bigint('export_bytes', { mode: 'number' }),
    /** Where its submitter says the export's source is. Never checked, and shown as such. */
    exportSource: text('export_source'),
    /** The values of the verifier's fields for a submission. */
    params: jsonb('params').$type<Values>().notNull(),
    /** The method in the pinned manifest. Null uses the original method for the source type. */
    method: text('method'),
    status: submissionStatus('status').notNull().default('queued'),
    /** A stable reason code from the verifier or runner, such as `disallowed_axiom`. */
    reason: text('reason'),
    message: text('message'),
    /** The verdict's permanent evidence (F-005-AC6): `GET /api/v1/submissions/{id}/evidence`. */
    evidenceUrl: text('evidence_url'),
    /** When it was made. */
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .default(sql`clock_timestamp()`),
    /**
     * The submission time that counts against a market's due date: its `createdAt`, except for the
     * same code submitted again after a `couldnt_finish`, within 2 days of that result
     * (`RESUBMIT_WINDOW_MS`), which keeps the earlier one's (issue #85, `server/verification/outcome.ts`).
     */
    countsAt: timestamp('counts_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .default(sql`clock_timestamp()`),
    /** Why it stalled: `retries_exhausted`. */
    stalledReason: text('stalled_reason'),
    decidedAt: timestamp('decided_at', { withTimezone: true, mode: 'date' }),
    /**
     * Held (issue #16): stored, its repository copied, but its run not started, because every open market it
     * counts for is paused. Cleared when its run starts, or when it ends without one (`server/submissions.ts`,
     * `releaseHeld`). Status `queued` meanwhile, so the markets it counts for wait for it.
     */
    heldAt: timestamp('held_at', { withTimezone: true, mode: 'date' }),
  },
  (t) => [
    index('submissions_pair_created_idx').on(t.challengeId, t.verifierId, t.createdAt),
    index('submissions_held_idx')
      .on(t.challengeId, t.verifierId)
      .where(sql`held_at is not null`),
    index('submissions_queue_idx')
      .on(t.createdAt, t.id)
      .where(sql`status in ('queued', 'verifying')`),
    index('submissions_account_id_idx').on(t.accountId),
    // One live submission per account, locator and pair: whose quota a run needs must not matter to others. One without a verdict may be tried again.
    uniqueIndex('submissions_locator_key')
      .on(
        t.challengeId,
        t.verifierId,
        t.accountId,
        t.repoUrl,
        t.commit,
        sql`coalesce(${t.method}, '')`,
        sql`md5(${t.params}::text)`,
      )
      .where(sql`status not in ('couldnt_finish', 'stalled')`),
    // The same for exports, which have no repository: one live submission per account, file and pair.
    uniqueIndex('submissions_export_key')
      .on(
        t.challengeId,
        t.verifierId,
        t.accountId,
        t.sha256,
        sql`coalesce(${t.method}, '')`,
        sql`md5(${t.params}::text)`,
      )
      .where(sql`export_bytes is not null and status not in ('couldnt_finish', 'stalled')`),
    check(
      'submissions_repository_or_export',
      sql`(${t.repoUrl} is not null and ${t.commit} is not null and ${t.exportBytes} is null) or (${t.repoUrl} is null and ${t.commit} is null and ${t.exportBytes} is not null)`,
    ),
  ],
);

/**
 * The resolutions to mail to the holders and followers of a problem (`server/market-mails.ts`,
 * issue #94): one row per resolved market, written in the transaction that resolved it, so a
 * rollback leaves nothing to send. At most one per market.
 *
 * `holders` are the accounts that held shares of the market when it resolved: resolving zeroes the
 * positions, so who held them is only known in that transaction. Followers are read when the row is
 * grouped (`grouped_at`): each recipient gets a {@link marketMailItems} row in its next
 * {@link marketMailDeliveries} for the problem. `by_proof`: it resolved YES by a passing proof.
 */
export const marketMails = pgTable(
  'market_mails',
  {
    id: bigserial('id', { mode: 'bigint' }).primaryKey(),
    problemId: uuid('problem_id')
      .notNull()
      .references(() => problems.id, { onDelete: 'cascade' }),
    marketId: uuid('market_id')
      .notNull()
      .references(() => markets.id, { onDelete: 'cascade' }),
    holders: uuid('holders')
      .array()
      .notNull()
      .default(sql`'{}'::uuid[]`),
    byProof: boolean('by_proof').notNull().default(false),
    /** Set when grouped into deliveries; null while waiting. */
    groupedAt: timestamp('grouped_at', { withTimezone: true, mode: 'date' }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('market_mails_market_key').on(t.marketId),
    index('market_mails_waiting_idx')
      .on(t.problemId, t.createdAt)
      .where(sql`grouped_at is null`),
  ],
);

/**
 * One mail to one account about one problem, listing the markets in its {@link marketMailItems}.
 * While it is `pending` and not claimed, new resolutions of the problem join it, so an account gets at
 * most one mail per problem a day (`MARKET_MAIL_GAP_MS`) unless a proof passed: `next_try_at` is when
 * it may go. A sender claims it (`claimed_at`, counting a try) before sending; a claim older than ten
 * minutes is taken to have crashed. `pending` until sent, `failed` after its last try
 * (`MARKET_MAIL_TRIES`, waiting longer after each), `skipped` when its recipient could no longer be
 * mailed. Over its budget it waits; `budgeted` once it took its one mail from the budget.
 */
export const marketMailDeliveries = pgTable(
  'market_mail_deliveries',
  {
    id: bigserial('id', { mode: 'bigint' }).primaryKey(),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id, { onDelete: 'cascade' }),
    problemId: uuid('problem_id')
      .notNull()
      .references(() => problems.id, { onDelete: 'cascade' }),
    /** What the mail is, for its budget. Only `resolution` so far. */
    kind: text('kind', { enum: ['resolution'] })
      .notNull()
      .default('resolution'),
    status: text('status', { enum: ['pending', 'sent', 'failed', 'skipped'] })
      .notNull()
      .default('pending'),
    tries: integer('tries').notNull().default(0),
    budgeted: boolean('budgeted').notNull().default(false),
    nextTryAt: timestamp('next_try_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    claimedAt: timestamp('claimed_at', { withTimezone: true, mode: 'date' }),
    sentAt: timestamp('sent_at', { withTimezone: true, mode: 'date' }),
    createdAt: createdAt(),
  },
  (t) => [
    index('market_mail_deliveries_pending_idx')
      .on(t.problemId, t.id)
      .where(sql`status = 'pending'`),
    index('market_mail_deliveries_account_idx').on(t.accountId, t.problemId),
    check('market_mail_deliveries_kind', sql`${t.kind} in ('resolution')`),
    check('market_mail_deliveries_status', sql`${t.status} in ('pending', 'sent', 'failed', 'skipped')`),
  ],
);

/**
 * A market that waited past its due date for a `couldnt_finish` to be submitted again (issue #85), from
 * the moment it started to: admins are told once per market and can look it over. Written by
 * `verification/outcome.ts` (`settleDue`); `notified_at` is set once they were told. Whether it still waits is
 * `Market.resubmitUntil`, worked out from the submissions.
 */
export const marketHolds = pgTable('market_holds', {
  marketId: uuid('market_id')
    .primaryKey()
    .references(() => markets.id),
  /** The submission that couldn't finish and made the market wait. */
  submissionId: uuid('submission_id')
    .notNull()
    .references(() => submissions.id),
  createdAt: createdAt(),
  /** When admins were told, set only once the alarm went out; until then each settling pass tries again. */
  notifiedAt: timestamp('notified_at', { withTimezone: true, mode: 'date' }),
});

/**
 * A market in a delivery. Unique per (market, account), so a market mails an account at most once,
 * however often it is queued or grouped.
 */
export const marketMailItems = pgTable(
  'market_mail_items',
  {
    marketId: uuid('market_id')
      .notNull()
      .references(() => markets.id, { onDelete: 'cascade' }),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id, { onDelete: 'cascade' }),
    deliveryId: bigint('delivery_id', { mode: 'bigint' })
      .notNull()
      .references(() => marketMailDeliveries.id, { onDelete: 'cascade' }),
  },
  (t) => [primaryKey({ columns: [t.marketId, t.accountId] }), index('market_mail_items_delivery_idx').on(t.deliveryId)],
);

/**
 * Uploads of exports an account asked for (issue #33): what its quota counts. The file itself is in the store
 * (`server/exports.ts`), under its hash, for a few days.
 */
export const exportUploads = pgTable(
  'export_uploads',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id),
    sha256: text('sha256').notNull(),
    bytes: bigint('bytes', { mode: 'number' }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [index('export_uploads_account_created_idx').on(t.accountId, t.createdAt)],
);

/**
 * The global log, never a source of truth. No payload and no foreign keys, as
 * in acceptodds: a log insert must never take a lock the engine holds.
 */
export const events = pgTable(
  'events',
  {
    id: bigserial('id', { mode: 'bigint' }).primaryKey(),
    kind: text('kind').notNull(),
    accountId: uuid('account_id'),
    marketId: uuid('market_id'),
    createdAt: createdAt(),
  },
  (t) => [index('events_kind_created_idx').on(t.kind, t.createdAt)],
);

/**
 * Every pause, resume and void of a market, for the record (issue #16, `engine.ts`): who did it and why.
 * `markets.pause_reason` holds only the pause in force; this keeps all of them. A table of its own, not
 * `events`, which never carries a payload. Written in the action's own transaction, never changed.
 */
export const marketAdminEvents = pgTable(
  'market_admin_events',
  {
    id: bigserial('id', { mode: 'bigint' }).primaryKey(),
    marketId: uuid('market_id')
      .notNull()
      .references(() => markets.id),
    /** `void_refused`: an admin with a stake in the market tried to void it, flagged for the other admins. */
    action: text('action', { enum: ['paused', 'resumed', 'voided', 'void_refused'] }).notNull(),
    /** The admin's account. */
    actorId: uuid('actor_id').references(() => accounts.id, { onDelete: 'set null' }),
    reason: text('reason').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index('market_admin_events_market_idx').on(t.marketId, t.createdAt),
    check('market_admin_events_action', sql`${t.action} in ('paused', 'resumed', 'voided', 'void_refused')`),
  ],
);

/**
 * Every ban and every lifted ban, for the record (issue #80, `server/bans.ts`):
 * who did it, why, and the reason it replaced. `accounts.ban_reason` holds
 * only the ban in force; this keeps what it was before, a ban given again
 * included. A table of its own, not `events`, which never carries a payload.
 * Written in the ban's own transaction, never changed.
 */
export const accountBanEvents = pgTable(
  'account_ban_events',
  {
    id: bigserial('id', { mode: 'bigint' }).primaryKey(),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id),
    /** `banned`: a ban set, or given again with a new reason; `unbanned`: lifted. */
    action: text('action', { enum: ['banned', 'unbanned'] }).notNull(),
    /** The admin's account. */
    actorId: uuid('actor_id').references(() => accounts.id, { onDelete: 'set null' }),
    /** The reason given; `null` when lifted. */
    reason: text('reason'),
    /** The reason of the ban in force before, if there was one. */
    previousReason: text('previous_reason'),
    createdAt: createdAt(),
  },
  (t) => [
    index('account_ban_events_account_idx').on(t.accountId, t.createdAt),
    check('account_ban_events_action', sql`${t.action} in ('banned', 'unbanned')`),
    check('account_ban_events_reason', sql`(${t.action} = 'banned') = (${t.reason} is not null)`),
  ],
);

/**
 * A problem's discussion, ported from acceptodds without its pseudonyms or
 * backings: a comment is text attached to a problem by an account, shown
 * under the author's handle and their positions in the problem's markets
 * (`server/comments.ts`). On the problem, not a market, so it outlives every
 * market's due date. Not market state: the engine never reads it.
 *
 * **Replies nest.** `parent_id` is null on a top-level comment and names the
 * comment answered, on the same problem, at any depth.
 */
export const comments = pgTable(
  'comments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    problemId: uuid('problem_id')
      .notNull()
      .references(() => problems.id, { onDelete: 'cascade' }),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id),
    parentId: uuid('parent_id').references((): AnyPgColumn => comments.id, { onDelete: 'cascade' }),
    /** Markdown with TeX math, as written. Rendered by the client. */
    body: text('body').notNull(),
    /**
     * How it was posted: `web` for a session, `api` for an API key. A comment sent with an API key is an agent's
     * (#262), shown as one whoever's account it is on. `null` for comments from before it was recorded.
     */
    via: text('via', { enum: ['web', 'api'] }),
    /** `clock_timestamp()`: two comments in one transaction still order. */
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .default(sql`clock_timestamp()`),
    /**
     * Removed by an admin (#314, `removeComment`): when, by whom and why. A soft delete: the row stays, so its
     * replies keep their thread, and `body` stays for the record, but it is never served again. Set once, never
     * cleared.
     */
    removedAt: timestamp('removed_at', { withTimezone: true, mode: 'date' }),
    removedBy: uuid('removed_by').references(() => accounts.id, { onDelete: 'set null' }),
    removedReason: text('removed_reason'),
    /**
     * Up votes minus down votes (#365): a count kept here and changed in the same transaction as the vote
     * (`vote`), so a list never counts rows. Never recomputed: a banned or deleted account's votes still count.
     */
    score: integer('score').notNull().default(0),
  },
  (t) => [
    index('comments_problem_created_idx').on(t.problemId, t.createdAt),
    index('comments_parent_created_idx').on(t.parentId, t.createdAt, t.id),
    index('comments_account_id_idx').on(t.accountId),
    // The feed across markets, newest first (`GET /comments`).
    index('comments_created_idx').on(t.createdAt, t.id),
    check('comments_removed_has_reason', sql`(${t.removedAt} is null) = (${t.removedReason} is null)`),
  ],
);

/**
 * Who a comment `@`-mentions: one row per (comment, account), for the
 * mentioned account's inbox (`GET /me/mentions`) and its mail. Resolved once,
 * when the comment is posted, from the handles in its body. Never the author.
 * Written by `server/comments.ts` only, in the comment's own transaction.
 */
export const commentMentions = pgTable(
  'comment_mentions',
  {
    commentId: uuid('comment_id')
      .notNull()
      .references(() => comments.id, { onDelete: 'cascade' }),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id, { onDelete: 'cascade' }),
  },
  (t) => [
    primaryKey({ columns: [t.commentId, t.accountId] }),
    index('comment_mentions_account_id_idx').on(t.accountId, t.commentId),
  ],
);

/**
 * Emoji reactions to comments, as on WhatsApp: at most one per account and
 * comment (a new one replaces it), from the set in `lib/reactions.ts`, which
 * the API checks (no constraint here, so the set can grow without a
 * migration). Written by `server/comments.ts` only. Not market state.
 */
export const commentReactions = pgTable(
  'comment_reactions',
  {
    commentId: uuid('comment_id')
      .notNull()
      .references(() => comments.id, { onDelete: 'cascade' }),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id, { onDelete: 'cascade' }),
    emoji: text('emoji').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.commentId, t.accountId] }),
    index('comment_reactions_account_id_idx').on(t.accountId),
  ],
);

/**
 * Up and down votes on comments (#365), as on Reddit: at most one per account and comment, +1 or -1, changeable
 * and removable (a removed vote is no row). `comments.score` is their sum, kept by `vote` in
 * `server/comments.ts`, the only writer. Not market state, and nothing here is money. The vote of an account
 * that is banned or later deleted stays in `comments.score`, which is never recomputed.
 */
export const commentVotes = pgTable(
  'comment_votes',
  {
    commentId: uuid('comment_id')
      .notNull()
      .references(() => comments.id, { onDelete: 'cascade' }),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id, { onDelete: 'cascade' }),
    value: smallint('value').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.commentId, t.accountId] }),
    index('comment_votes_account_id_idx').on(t.accountId),
    check('comment_votes_value', sql`${t.value} in (-1, 1)`),
  ],
);

/**
 * The problems a challenge's description links to: what the challenge builds
 * on (issue #18, `server/links.ts`). Recorded once, when the challenge is
 * created, since a description never changes. Navigation only.
 */
export const challengeLinks = pgTable(
  'challenge_links',
  {
    challengeId: uuid('challenge_id')
      .notNull()
      .references(() => challenges.id, { onDelete: 'cascade' }),
    problemId: uuid('problem_id')
      .notNull()
      .references(() => problems.id, { onDelete: 'cascade' }),
  },
  (t) => [
    primaryKey({ columns: [t.challengeId, t.problemId] }),
    index('challenge_links_problem_id_idx').on(t.problemId),
  ],
);

/** The problems a comment links to, as `challenge_links`; written in the comment's own transaction. */
export const commentLinks = pgTable(
  'comment_links',
  {
    commentId: uuid('comment_id')
      .notNull()
      .references(() => comments.id, { onDelete: 'cascade' }),
    problemId: uuid('problem_id')
      .notNull()
      .references(() => problems.id, { onDelete: 'cascade' }),
  },
  (t) => [primaryKey({ columns: [t.commentId, t.problemId] }), index('comment_links_problem_id_idx').on(t.problemId)],
);

/**
 * Who took part in a problem, and when last: an account that traded on one of
 * its markets or commented on it (`server/participants.ts`), for sorting by
 * recent participants. Written in the trade's or the comment's own
 * transaction. Navigation only.
 */
export const problemParticipants = pgTable(
  'problem_participants',
  {
    problemId: uuid('problem_id')
      .notNull()
      .references(() => problems.id, { onDelete: 'cascade' }),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id, { onDelete: 'cascade' }),
    lastActiveAt: timestamp('last_active_at', { withTimezone: true, mode: 'date' }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.problemId, t.accountId] }),
    // The recent days' rows, with their problem: the sort reads only these.
    index('problem_participants_recent_idx').on(t.lastActiveAt, t.problemId),
  ],
);

/**
 * The evidence of every verdict (F-005-AC6): the verdict and the runner's
 * result of every run (logs, hashes, versions, re-run command). Written once,
 * never changed; served at `GET /api/v1/submissions/{id}/evidence`.
 */
export const verificationEvidence = pgTable('verification_evidence', {
  submissionId: uuid('submission_id')
    .primaryKey()
    .references(() => submissions.id),
  verdict: text('verdict').notNull(),
  reason: text('reason').notNull(),
  message: text('message').notNull(),
  runs: jsonb('runs').$type<RunResult[]>().notNull(),
  decidedAt: timestamp('decided_at', { withTimezone: true, mode: 'date' }).notNull(),
});

/** Per-account token buckets for the API rate limit (F-002-AC6). Bookkeeping, no foreign keys. */
export const rateLimitBuckets = pgTable('rate_limit_buckets', {
  key: text('key').primaryKey(),
  tokens: doublePrecision('tokens').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull(),
});

/**
 * Settings an admin changes without a deploy (issue #408): one row per key, the value as JSON. Read by
 * `server/settings.ts`, which alone knows the keys, their types and their defaults; a key without a row has its
 * default. Every change is also in the `events` log (`settings.changed`), under the admin; the row keeps only who
 * made the last one and when.
 */
export const settings = pgTable('settings', {
  key: text('key').primaryKey(),
  value: jsonb('value').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  /** The admin's account. */
  updatedBy: uuid('updated_by').references(() => accounts.id, { onDelete: 'set null' }),
});

export type Account = typeof accounts.$inferSelect;
/** Derived search data, never used by verification or settlement. */
export const searchDocuments = pgTable(
  'search_documents',
  {
    challengeId: uuid('challenge_id')
      .primaryKey()
      .references(() => challenges.id, { onDelete: 'cascade' }),
    version: text('version').notNull(),
    contentHash: text('content_hash').notNull(),
    document: text('document').notNull(),
    names: text('names')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    terms: jsonb('terms').$type<Record<string, number>>().notNull(),
    length: integer('length').notNull(),
    embedding: halfvec('embedding', { dimensions: 1024 }),
    embeddingStatus: text('embedding_status').notNull().default('pending'),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
    lease: uuid('lease'),
  },
  (t) => [
    index('search_documents_version_idx').on(t.version, t.challengeId, t.length),
    index('search_documents_names_idx').using('gin', t.names),
    index('search_documents_pending_idx')
      .on(t.nextAttemptAt)
      .where(sql`embedding_status = 'pending'`),
  ],
);

export const searchTerms = pgTable(
  'search_terms',
  {
    term: text('term').notNull(),
    challengeId: uuid('challenge_id')
      .notNull()
      .references(() => searchDocuments.challengeId, { onDelete: 'cascade' }),
    frequency: integer('frequency').notNull(),
  },
  (t) => [primaryKey({ columns: [t.term, t.challengeId] }), index('search_terms_challenge_idx').on(t.challengeId)],
);

export const searchDirty = pgTable('search_dirty', {
  challengeId: uuid('challenge_id')
    .primaryKey()
    .references(() => challenges.id, { onDelete: 'cascade' }),
  changedAt: timestamp('changed_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * The icon of an institution, taken from its own website and served from ours (`app/institutions/[name]/logo/route.ts`).
 * One row per institution name, exactly as `accounts.institution` has it, made by `server/institution-logos.ts`:
 *
 * - **Found:** `bytes` and `mime` are the vetted icon (at most 150 kB; PNG, JPEG, WebP or an SVG that passed the check),
 *   `domain` the registrable domain it was taken from, `source_url` the icon's address on that site, `fetched_at` when
 *   it was last confirmed (asked again after 90 days, with `etag`/`last_modified` as validators).
 * - **Not found:** `bytes` is null and `not_found_at` says when; the name is looked up again after 30 days.
 *   `not_found_reason` is for the admins.
 * - **Blocked:** an admin turned it off (`PUT /admin/institution-logos/{name}`): never served, never fetched again.
 *
 * Only the domain is kept of where it came from: never an address, never which accounts, never how many.
 */
export const institutionLogos = pgTable('institution_logos', {
  name: text('name').primaryKey(),
  domain: text('domain'),
  sourceUrl: text('source_url'),
  mime: text('mime'),
  bytes: bytea('bytes'),
  etag: text('etag'),
  lastModified: text('last_modified'),
  fetchedAt: timestamp('fetched_at', { withTimezone: true, mode: 'date' }),
  notFoundAt: timestamp('not_found_at', { withTimezone: true, mode: 'date' }),
  notFoundReason: text('not_found_reason'),
  blocked: boolean('blocked').notNull().default(false),
  blockedReason: text('blocked_reason'),
  blockedAt: timestamp('blocked_at', { withTimezone: true, mode: 'date' }),
  blockedBy: uuid('blocked_by').references(() => accounts.id, { onDelete: 'set null' }),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
});

export type InstitutionLogo = typeof institutionLogos.$inferSelect;

export type Transfer = typeof transfers.$inferSelect;
export type Challenge = typeof challenges.$inferSelect;
export type Verifier = typeof verifiers.$inferSelect;
export type Problem = typeof problems.$inferSelect;
export type Market = typeof markets.$inferSelect;
export type PendingMarket = typeof pendingMarkets.$inferSelect;
export type Outcome = typeof outcomes.$inferSelect;
export type Submission = typeof submissions.$inferSelect;
export type Comment = typeof comments.$inferSelect;
export type RestingOrder = typeof restingOrders.$inferSelect;
