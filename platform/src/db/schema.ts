import { sql } from 'drizzle-orm';
import {
  bigint,
  bigserial,
  check,
  boolean,
  customType,
  doublePrecision,
  type AnyPgColumn,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import type { CurrentRun, RunResult } from '@/lib/runner';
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
     * The institution of the confirmed address this account signed up with
     * (`server/institution-domains.ts`), as the allowlist named it then; `null` for bots.
     */
    institution: text('institution'),
    /** Whether a `@` mention in a comment may be mailed (`server/mentions.ts`). On by default. */
    mentionMailOptIn: boolean('mention_mail_opt_in').notNull().default(true),
    balanceMicro: money('balance_micro')
      .notNull()
      .default(sql`0`),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('accounts_handle_key').on(t.handle),
    uniqueIndex('accounts_user_id_key')
      .on(t.userId)
      .where(sql`user_id is not null`),
  ],
);

/**
 * One-time codes an AI agent trades in for an API key (`server/agent-codes.ts`,
 * which alone writes it): one per Better Auth user, replaced by every new one,
 * deleted when used. Keyed on the user, not the trader account, because a
 * code mailed to a new address comes before the account: redeeming it
 * confirms the address, which makes the account. Only the SHA-256 is stored.
 */
export const agentCodes = pgTable('agent_codes', {
  userId: text('user_id')
    .primaryKey()
    .references(() => user.id, { onDelete: 'cascade' }),
  codeHash: text('code_hash').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
  /** Wrong codes tried against this one. */
  attempts: integer('attempts').notNull().default(0),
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
 * A challenge: a challenge locator (git commit, Lean module, theorem name)
 * plus a human title and description. The locator is what decides; the title
 * and description never do. Immutable once created, and unique by locator.
 */
export const challenges = pgTable(
  'challenges',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    slug: text('slug').notNull(),
    title: text('title').notNull(),
    /** Markdown with TeX math. Never decides anything. */
    description: text('description'),
    ...gitCommit(),
    /**
     * The snapshot of the repository at the commit (`server/snapshots/`): `sha256` above is
     * its tree digest, this the sha256 of the bundle, its name in the snapshot store. Null
     * for challenges from before snapshots; those can't be run.
     */
    bundleSha256: text('bundle_sha256'),
    module: text('module').notNull(),
    theorem: text('theorem').notNull(),
    /**
     * The module's Lean file at the commit, fetched from GitHub the first time
     * the market page shows it (`server/challenge-source.ts`). Display only,
     * never decides anything; null until fetched or when it can't be.
     */
    source: text('source'),
    /**
     * The theorem's whole declaration with its doc comment, from `source`
     * (`lib/statement.ts` `fullStatement`), for search and the API. Written
     * whenever `source` is; null while it is, or when the file doesn't declare
     * the theorem. Display and search only, like `source`.
     */
    statement: text('statement'),
    createdBy: uuid('created_by').references(() => accounts.id),
    createdAt: createdAt(),
    /**
     * What the search matches: the title (A), then the slug and the Lean names
     * (B), then the description and the statement (C). Lean names are split
     * on `.`, `_` and `-`, so `Nat.twin_prime` is found by "twin prime".
     */
    searchVector: tsvector('search_vector').generatedAlwaysAs(
      sql`setweight(to_tsvector('english', coalesce(title, '')), 'A') || setweight(to_tsvector('english', translate(coalesce(slug, '') || ' ' || coalesce(theorem, '') || ' ' || coalesce(module, ''), '-._', '   ')), 'B') || setweight(to_tsvector('english', coalesce(description, '') || ' ' || translate(coalesce(statement, ''), '-._', '   ')), 'C')`,
    ),
  },
  (t) => [
    uniqueIndex('challenges_slug_key').on(t.slug),
    uniqueIndex('challenges_locator_key').on(t.repoUrl, t.commit, t.module, t.theorem),
    index('challenges_created_idx').on(t.createdAt, t.id),
    index('challenges_search_idx').using('gin', t.searchVector),
  ],
);

/**
 * A verifier: a verifier locator (git commit, the folder in that repository,
 * and the container image built from it, pinned by digest). The runner runs the image (F-003). Registered by
 * admins only: the platform builds verifier images itself (F-004).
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
    createdBy: uuid('created_by').references(() => accounts.id),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('verifiers_slug_key').on(t.slug),
    uniqueIndex('verifiers_locator_key').on(t.repoUrl, t.commit, t.folder),
  ],
);

export const marketStatus = pgEnum('market_status', ['open', 'resolved']);

/**
 * A market: "is the challenge proved, as judged by the verifier, by the due
 * date?" Unique per (challenge, verifier, due date) (specs/platform.md).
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
    challengeId: uuid('challenge_id')
      .notNull()
      .references(() => challenges.id),
    verifierId: uuid('verifier_id')
      .notNull()
      .references(() => verifiers.id),
    dueAt: timestamp('due_at', { withTimezone: true, mode: 'date' }).notNull(),
    status: marketStatus('status').notNull().default('open'),
    b: doublePrecision('b').notNull(),
    /** What the creator paid in: the market maker's maximum loss. Back to the creator, less payouts, at resolution. */
    collateralMicro: money('collateral_micro').notNull(),
    /** This market's maker: the account holding its collateral and its takings. */
    makerAccountId: uuid('maker_account_id')
      .notNull()
      .references(() => accounts.id),
    /** No FK: `outcomes` references `markets`. */
    resolvedOutcomeId: uuid('resolved_outcome_id'),
    /** The passing submission that resolved it YES: the solution, and who submitted it. */
    resolvedSubmissionId: uuid('resolved_submission_id'),
    resolvedAt: timestamp('resolved_at', { withTimezone: true, mode: 'date' }),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => accounts.id),
    /** Caches of the fills, for sorting lists: written in the fill's own transaction. */
    volumeMicro: money('volume_micro')
      .notNull()
      .default(sql`0`),
    orderCount: integer('order_count').notNull().default(0),
    lastTradeAt: timestamp('last_trade_at', { withTimezone: true, mode: 'date' }),
    /** The YES price after the latest fill, for sorting. A probability, not money. */
    headline: doublePrecision('headline'),
    /** The latest comment's time, beside `last_trade_at`, for "recently active". */
    lastCommentAt: timestamp('last_comment_at', { withTimezone: true, mode: 'date' }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('markets_slug_key').on(t.slug),
    uniqueIndex('markets_challenge_verifier_due_key').on(t.challengeId, t.verifierId, t.dueAt),
    index('markets_status_due_idx').on(t.status, t.dueAt),
    index('markets_created_idx').on(t.createdAt, t.id),
    // A user's page lists the markets they created.
    index('markets_created_by_idx').on(t.createdBy),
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
    priceBefore: doublePrecision('price_before').notNull(),
    priceAfter: doublePrecision('price_after').notNull(),
    idempotencyKey: text('idempotency_key'),
    /** How the order arrived: `web` for a session, `api` for an API key. A record, never read by the engine. */
    via: text('via', { enum: ['web', 'api'] }),
    /** `clock_timestamp()`, not `now()`: the time the row was written under the market lock, so the tape is monotonic. */
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .default(sql`clock_timestamp()`),
  },
  (t) => [
    index('orders_market_created_idx').on(t.marketId, t.createdAt),
    index('orders_account_id_idx').on(t.accountId),
    // Agents retry: a retry returns the original fill rather than trading twice.
    uniqueIndex('orders_account_idempotency_key')
      .on(t.accountId, t.idempotencyKey)
      .where(sql`idempotency_key is not null`),
  ],
);

/**
 * Markets an account follows, for the home page's "Following" section. A
 * preference, not market state: the engine never reads it.
 */
export const follows = pgTable(
  'follows',
  {
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id, { onDelete: 'cascade' }),
    marketId: uuid('market_id')
      .notNull()
      .references(() => markets.id, { onDelete: 'cascade' }),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.accountId, t.marketId] }), index('follows_market_id_idx').on(t.marketId)],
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

export const ledgerReason = pgEnum('ledger_reason', ['grant', 'trade', 'collateral', 'settlement', 'adjustment']);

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
    createdAt: createdAt(),
  },
  (t) => [
    index('ledger_entries_account_id_idx').on(t.accountId),
    index('ledger_entries_order_id_idx').on(t.orderId),
    index('ledger_entries_market_id_idx').on(t.marketId),
  ],
);

export const submissionStatus = pgEnum('submission_status', [
  'queued',
  'verifying',
  'passed',
  'rejected',
  'couldnt_finish',
  /** Can't go on without operators (retries used up, the runner refused); they were alarmed. Not a verdict. */
  'stalled',
]);

/**
 * A submission: a submission locator (git commit, Lean module) claimed to
 * prove a challenge under a verifier. It belongs to the (challenge, verifier)
 * pair, not to one market: a pass resolves YES every market on the pair whose
 * due date it was made by. Public from the start; the locator points at a
 * public repository anyway.
 *
 * Verification (F-005, `server/verification/`) sends `queued` rows to the
 * runner in order of `created_at`; `verifying` means a run is at the runner.
 * A first pass goes back to `queued` for its confirming second run, as does a
 * retry after `infrastructure_error`. `passed` and `rejected` are final and
 * reused for the same locators; after `couldnt_finish` the same locator may be
 * submitted again.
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
    ...gitCommit(),
    /** The snapshot's bundle, as on `challenges`. Null for submissions from before snapshots. */
    bundleSha256: text('bundle_sha256'),
    module: text('module').notNull(),
    status: submissionStatus('status').notNull().default('queued'),
    /** A stable reason code from the verifier or runner, such as `disallowed_axiom`. */
    reason: text('reason'),
    message: text('message'),
    /** The verdict's permanent evidence (F-005-AC6): `GET /api/v1/submissions/{id}/evidence`. */
    evidenceUrl: text('evidence_url'),
    /** The submission time that counts against a market's due date. */
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .default(sql`clock_timestamp()`),
    /** Runs sent to the runner so far: first, second and retries. Numbers the idempotency keys. */
    attempts: integer('attempts').notNull().default(0),
    /** `infrastructure_error`s so far; past 3 the submission stalls (F-005-AC4). */
    infraFailures: integer('infra_failures').notNull().default(0),
    /** The run at the runner, stored before it is sent, so a restart sends the same key (F-005-AC7). */
    currentRun: jsonb('current_run').$type<CurrentRun>(),
    /** The first run's result once it passed, waiting for the confirming second run (F-005-AC5). */
    firstRun: jsonb('first_run').$type<RunResult>(),
    /** Why it stalled: `retries_exhausted` or `runner_refused`. */
    stalledReason: text('stalled_reason'),
    decidedAt: timestamp('decided_at', { withTimezone: true, mode: 'date' }),
  },
  (t) => [
    index('submissions_pair_created_idx').on(t.challengeId, t.verifierId, t.createdAt),
    index('submissions_queue_idx')
      .on(t.createdAt, t.id)
      .where(sql`status in ('queued', 'verifying')`),
    index('submissions_account_id_idx').on(t.accountId),
    // One live submission per locator and pair; a `couldnt_finish` one may be retried.
    uniqueIndex('submissions_locator_key')
      .on(t.challengeId, t.verifierId, t.repoUrl, t.commit, t.module)
      .where(sql`status <> 'couldnt_finish'`),
  ],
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
 * Market discussion, ported from acceptodds without its pseudonyms or
 * backings: a comment is text attached to a market by an account, shown
 * under the author's handle (`server/comments.ts`). Not market state: the
 * engine never reads it.
 *
 * **Replies nest.** `parent_id` is null on a top-level comment and names the
 * comment answered, on the same market, at any depth.
 */
export const comments = pgTable(
  'comments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    marketId: uuid('market_id')
      .notNull()
      .references(() => markets.id, { onDelete: 'cascade' }),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id),
    parentId: uuid('parent_id').references((): AnyPgColumn => comments.id, { onDelete: 'cascade' }),
    /** Markdown with TeX math, as written. Rendered by the client. */
    body: text('body').notNull(),
    /** `clock_timestamp()`: two comments in one transaction still order. */
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .default(sql`clock_timestamp()`),
  },
  (t) => [
    index('comments_market_created_idx').on(t.marketId, t.createdAt),
    index('comments_parent_created_idx').on(t.parentId, t.createdAt, t.id),
    index('comments_account_id_idx').on(t.accountId),
    // The feed across markets, newest first (`GET /comments`).
    index('comments_created_idx').on(t.createdAt, t.id),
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
 * The markets a challenge's description links to: what the challenge builds
 * on (issue #18, `server/links.ts`). Recorded once, when the challenge is
 * created, since a description never changes. Navigation only.
 */
export const challengeLinks = pgTable(
  'challenge_links',
  {
    challengeId: uuid('challenge_id')
      .notNull()
      .references(() => challenges.id, { onDelete: 'cascade' }),
    marketId: uuid('market_id')
      .notNull()
      .references(() => markets.id, { onDelete: 'cascade' }),
  },
  (t) => [primaryKey({ columns: [t.challengeId, t.marketId] }), index('challenge_links_market_id_idx').on(t.marketId)],
);

/**
 * Who took part in a market, and when last: an account that traded on it or
 * commented on it (`server/participants.ts`), for sorting by recent
 * participants. Written in the trade's or the comment's own transaction.
 * Navigation only.
 */
export const marketParticipants = pgTable(
  'market_participants',
  {
    marketId: uuid('market_id')
      .notNull()
      .references(() => markets.id, { onDelete: 'cascade' }),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id, { onDelete: 'cascade' }),
    lastActiveAt: timestamp('last_active_at', { withTimezone: true, mode: 'date' }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.marketId, t.accountId] }),
    // The recent days' rows, with their market: the sort reads only these.
    index('market_participants_recent_idx').on(t.lastActiveAt, t.marketId),
  ],
);

/** The markets a comment links to, as `challenge_links`; written in the comment's own transaction. */
export const commentLinks = pgTable(
  'comment_links',
  {
    commentId: uuid('comment_id')
      .notNull()
      .references(() => comments.id, { onDelete: 'cascade' }),
    marketId: uuid('market_id')
      .notNull()
      .references(() => markets.id, { onDelete: 'cascade' }),
  },
  (t) => [primaryKey({ columns: [t.commentId, t.marketId] }), index('comment_links_market_id_idx').on(t.marketId)],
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

/**
 * What runs cost per budget month (F-005-AC3), in cents: reserved plus spent.
 * One row per UTC month, changed only by single conditional updates, so the
 * limit holds across restarts and concurrent workers. Real money for machines,
 * not play money: no link to the ledger (AGENTS.md invariant 5).
 */
export const verificationBudget = pgTable(
  'verification_budget',
  {
    /** `YYYY-MM`, UTC. */
    month: text('month').primaryKey(),
    usedCents: bigint('used_cents', { mode: 'number' }).notNull().default(0),
  },
  (t) => [check('verification_budget_used_cents', sql`${t.usedCents} >= 0`)],
);

/** Per-credential token buckets for the API rate limit. Bookkeeping, no foreign keys. */
export const rateLimitBuckets = pgTable('rate_limit_buckets', {
  key: text('key').primaryKey(),
  tokens: doublePrecision('tokens').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull(),
});

export type Account = typeof accounts.$inferSelect;
export type Challenge = typeof challenges.$inferSelect;
export type Verifier = typeof verifiers.$inferSelect;
export type Market = typeof markets.$inferSelect;
export type Outcome = typeof outcomes.$inferSelect;
export type Submission = typeof submissions.$inferSelect;
export type Comment = typeof comments.$inferSelect;
