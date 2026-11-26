import { and, asc, desc, eq, exists, gt, inArray, lt, lte, not, or, sql, type AnyColumn, type SQL } from 'drizzle-orm';
import { getDb } from '@/db';
import { parametersOf, valueOf, type Fields, type Values } from '@/lib/contract/parameters';
import { verifierState } from './challenges';
import {
  accounts,
  challenges,
  follows,
  markets,
  orders,
  outcomes,
  positions,
  problems,
  submissions,
  verificationEvidence,
  verifiers,
  type Challenge,
  type Market,
  type Outcome,
  type Problem,
  type Submission,
  type Verifier,
} from '@/db/schema';
import { sourceUrl, type Verdict } from '@/lib/locators';
import { marketLabel, marketQuestion, problemQuestion, type MarketKind } from '@/lib/market-kinds';
import { costToTrade, prices } from '@/lib/lmsr';
import { costToMicro, microToFloat } from '@/lib/money';
import { containsPattern, parseSearch, prefixOf, websearchOf, type SearchNode } from '@/lib/query';
import type { Db } from './ledger';

/**
 * Read models for the API and the pages. Reads only: every write goes through
 * the engine, `challenges.ts`, `submissions.ts` or `verification/`.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ---------------------------------------------------------------------------
// keyset pagination: newest first, by (created_at, id)
// ---------------------------------------------------------------------------

export function encodeCursor(createdAt: Date, id: string): string {
  return Buffer.from(`${createdAt.toISOString()}|${id}`).toString('base64url');
}

function decodeCursor(cursor: string | undefined): { createdAt: Date; id: string } | null {
  if (!cursor) return null;
  const [iso, id] = Buffer.from(cursor, 'base64url').toString().split('|');
  const createdAt = new Date(iso);
  return id && !Number.isNaN(createdAt.getTime()) && UUID.test(id) ? { createdAt, id } : null;
}

function before(col: { createdAt: AnyColumn; id: AnyColumn }, cursor: string | undefined): SQL | undefined {
  const c = decodeCursor(cursor);
  if (!c) return undefined;
  return or(lt(col.createdAt, c.createdAt), and(eq(col.createdAt, c.createdAt), lt(col.id, c.id)));
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

function page<T extends { createdAt: Date; id: string }, U>(rows: T[], limit: number, map: (r: T) => U): Page<U> {
  const more = rows.length > limit;
  const items = rows.slice(0, limit);
  const last = items[items.length - 1];
  return { items: items.map(map), nextCursor: more && last ? encodeCursor(last.createdAt, last.id) : null };
}

// ---------------------------------------------------------------------------
// challenges and verifiers
// ---------------------------------------------------------------------------

/** The snapshot a challenge or submission was taken as; null for one from before snapshots. */
function snapshotOf(r: { commit: string | null; sha256: string | null; bundleSha256: string | null }) {
  return r.bundleSha256 && r.commit && r.sha256
    ? { commit: r.commit, sha256: r.sha256, bundleSha256: r.bundleSha256 }
    : null;
}

/** A link to the file it names, if the verifier's fields say which. */
function linkOf(git: { repoUrl: string; commit: string } | null, fields: Fields, params: Values): string | null {
  const moduleName = valueOf(fields, 'lean_module', params);
  return git && moduleName ? sourceUrl(git, moduleName) : null;
}

export function presentChallenge(c: Challenge, v: Verifier) {
  const git = c.repoUrl && c.commit ? { repoUrl: c.repoUrl, commit: c.commit } : null;
  return {
    id: c.id,
    slug: c.slug,
    title: c.title,
    description: c.description,
    verifierId: c.verifierId,
    locator: { git, params: c.params },
    snapshot: snapshotOf(c),
    sourceUrl: linkOf(git, parametersOf(v).challenge.fields, c.params),
    createdAt: c.createdAt,
  };
}

export function presentVerifier(v: Verifier) {
  return {
    id: v.id,
    slug: v.slug,
    name: v.name,
    description: v.description,
    locator: {
      git: { repoUrl: v.repoUrl, commit: v.commit, sha256: v.sha256 },
      folder: v.folder,
      image: v.image,
    },
    createdAt: v.createdAt,
  };
}

/** With whether it takes new markets. */
export async function presentVerifierDetail(v: Verifier, database: Db = getDb()) {
  const { state, reason } = await verifierState(v, database);
  return { ...presentVerifier(v), state, stateReason: reason, parameters: parametersOf(v) };
}

function byRef<T extends AnyColumn>(id: T, slug: AnyColumn, ref: string): SQL {
  return UUID.test(ref) ? eq(id, ref) : eq(slug, ref);
}

export async function findChallenge(ref: string, database: Db = getDb()): Promise<Challenge | null> {
  const [row] = await database
    .select()
    .from(challenges)
    .where(byRef(challenges.id, challenges.slug, ref));
  return row ?? null;
}

export async function findVerifier(ref: string, database: Db = getDb()): Promise<Verifier | null> {
  const [row] = await database
    .select()
    .from(verifiers)
    .where(byRef(verifiers.id, verifiers.slug, ref));
  return row ?? null;
}

export async function listVerifiers(database: Db = getDb()) {
  const rows = await database.select().from(verifiers).orderBy(desc(verifiers.createdAt), desc(verifiers.id));
  return { items: await Promise.all(rows.map((v) => presentVerifierDetail(v, database))) };
}

// ---------------------------------------------------------------------------
// markets
// ---------------------------------------------------------------------------

/** `closed`: past its due date, waiting for verdicts on the submissions made by then. Derived, not stored. */
export function marketPhase(m: Market, now = new Date()): 'open' | 'closed' | 'resolved' {
  if (m.status === 'resolved') return 'resolved';
  return now.getTime() >= m.dueAt.getTime() ? 'closed' : 'open';
}

function presentMarket(
  m: Market,
  p: Problem,
  c: Challenge,
  v: Verifier,
  rows: Outcome[],
  solution: { submissionId: string; handle: string } | null,
) {
  const sorted = rows.toSorted((a, b) => a.ordinal - b.ordinal);
  const ps = prices(
    sorted.map((r) => microToFloat(r.sharesMicro)),
    m.b,
  );
  const resolved = sorted.find((r) => r.id === m.resolvedOutcomeId);
  return {
    id: m.id,
    slug: m.slug,
    kind: m.kind,
    problem: { id: p.id, slug: p.slug, title: p.title },
    label: marketLabel(m.kind, m),
    question: marketQuestion(m.kind, p.title, m),
    status: marketPhase(m),
    challenge: presentChallenge(c, v),
    verifier: presentVerifier(v),
    dueAt: m.dueAt,
    b: m.b,
    collateralMicro: m.collateralMicro,
    outcomes: sorted.map((r, i) => ({
      id: r.id,
      label: r.label as 'yes' | 'no',
      sharesMicro: r.sharesMicro,
      price: m.status === 'resolved' ? (r.id === m.resolvedOutcomeId ? 1 : 0) : ps[i],
    })),
    volumeMicro: m.volumeMicro,
    orderCount: m.orderCount,
    lastTradeAt: m.lastTradeAt,
    resolvedOutcome: (resolved?.label ?? null) as 'yes' | 'no' | null,
    resolvedAt: m.resolvedAt,
    solution,
    createdAt: m.createdAt,
  };
}

export type MarketView = ReturnType<typeof presentMarket>;

type MarketRow = { market: Market; problem: Problem; challenge: Challenge; verifier: Verifier };

async function hydrate(rows: MarketRow[], database: Db): Promise<MarketView[]> {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.market.id);
  const outcomeRows = await database.select().from(outcomes).where(inArray(outcomes.marketId, ids));
  const solutionIds = rows.map((r) => r.market.resolvedSubmissionId).filter((x): x is string => !!x);
  const solvers = solutionIds.length
    ? await database
        .select({ id: submissions.id, handle: accounts.handle })
        .from(submissions)
        .innerJoin(accounts, eq(accounts.id, submissions.accountId))
        .where(inArray(submissions.id, solutionIds))
    : [];
  const solverBy = new Map(solvers.map((s) => [s.id, s.handle]));
  return rows.map((r) => {
    const sid = r.market.resolvedSubmissionId;
    return presentMarket(
      r.market,
      r.problem,
      r.challenge,
      r.verifier,
      outcomeRows.filter((o) => o.marketId === r.market.id),
      sid ? { submissionId: sid, handle: solverBy.get(sid) ?? '' } : null,
    );
  });
}

function marketQuery(database: Db) {
  return database
    .select({ market: markets, problem: problems, challenge: challenges, verifier: verifiers })
    .from(markets)
    .innerJoin(problems, eq(problems.id, markets.problemId))
    .innerJoin(challenges, eq(challenges.id, markets.challengeId))
    .innerJoin(verifiers, eq(verifiers.id, markets.verifierId));
}

export async function findMarket(ref: string, database: Db = getDb()): Promise<MarketView | null> {
  const rows = await marketQuery(database).where(byRef(markets.id, markets.slug, ref));
  const [view] = await hydrate(rows, database);
  return view ?? null;
}

/** A market list's status filter: one phase (`marketPhase`), or every market. */
export type MarketStatusFilter = ReturnType<typeof marketPhase> | 'all';

function phaseWhere(status: MarketStatusFilter | undefined): SQL | undefined {
  switch (status) {
    case 'resolved':
      return eq(markets.status, 'resolved');
    case 'open':
      return and(eq(markets.status, 'open'), gt(markets.dueAt, sql`now()`));
    case 'closed':
      return and(eq(markets.status, 'open'), lte(markets.dueAt, sql`now()`));
    default:
      return undefined;
  }
}

/** A `to_tsquery` text node of the search syntax, with the prefix alternative when it has one. */
function tsquery(node: { include: string[]; exclude: string[] }): SQL {
  const websearch = websearchOf(node);
  const prefix = prefixOf(node);
  return prefix
    ? sql`(websearch_to_tsquery('english', ${websearch}) || to_tsquery('english', ${prefix}))`
    : sql`websearch_to_tsquery('english', ${websearch})`;
}

const COMPARE_SQL = { '=': '=', '!=': '<>', '>': '>', '<': '<', '>=': '>=', '<=': '<=' } as const;

/** The YES price in %: the latest fill's, or 100/0 once resolved. */
const YES_PERCENT = sql`(case when ${markets.status} = 'resolved'
  then (select case when o.label = 'yes' then 100 else 0 end from ${outcomes} o where o.id = ${markets.resolvedOutcomeId})
  else ${markets.headline} * 100 end)`;

/** `due` against a day, month or year `[from, to)`: `<` is before it starts, `>` after it ends. */
function dueWhere(node: Extract<SearchNode, { kind: 'due' }>): SQL {
  const due = markets.dueAt;
  const within = sql`(${due} >= ${node.from}::timestamptz and ${due} < ${node.to}::timestamptz)`;
  return {
    '=': within,
    '!=': sql`not ${within}`,
    '>': sql`${due} >= ${node.to}::timestamptz`,
    '>=': sql`${due} >= ${node.from}::timestamptz`,
    '<': sql`${due} < ${node.from}::timestamptz`,
    '<=': sql`${due} < ${node.to}::timestamptz`,
  }[node.op];
}

/**
 * A parsed search (`lib/query.ts`) as a predicate on a market, joined to its
 * challenge and verifier. Every value is a bound parameter; operators come
 * from the fixed map above. Words and phrases match `challenges.search_vector`
 * (GIN-indexed).
 */
function searchPredicate(node: SearchNode): SQL {
  switch (node.kind) {
    case 'and':
    case 'or':
      return sql`(${sql.join(node.items.map(searchPredicate), node.kind === 'and' ? sql` and ` : sql` or `)})`;
    case 'not':
      return sql`not ${searchPredicate(node.item)}`;
    case 'text':
      // Only exclusions: the challenge may contain none of them.
      return node.include.length > 0
        ? sql`${challenges.searchVector} @@ ${tsquery(node)}`
        : sql`not (${challenges.searchVector} @@ websearch_to_tsquery('english', ${node.exclude.join(' or ')}))`;
    case 'match': {
      const column = {
        title: sql`${problems.title}`,
        theorem: sql`(${challenges.params}->>'theorem')`,
        module: sql`(${challenges.params}->>'module')`,
        repo: sql`${challenges.repoUrl}`,
        verifier: sql`(${verifiers.name} || ' ' || ${verifiers.slug})`,
        creator: sql`(select a.handle from ${accounts} a where a.id = ${markets.createdBy})`,
      }[node.field];
      return sql`coalesce(${column} ${node.op === '=' ? sql`ilike` : sql`not ilike`} ${containsPattern(node.value)}, false)`;
    }
    case 'status':
      return node.op === '=' ? phaseWhere(node.value)! : sql`not ${phaseWhere(node.value)!}`;
    case 'due':
      return dueWhere(node);
    case 'compare': {
      const [column, value] = {
        yes: [YES_PERCENT, sql`${node.value}::float8`],
        // `bigint` against `numeric`: no float touches money (AGENTS.md invariant 2).
        volume: [sql`${markets.volumeMicro}`, sql`${node.value}::numeric * 1000000`],
        trades: [sql`${markets.orderCount}`, sql`${node.value}::bigint`],
      }[node.field];
      return sql`coalesce(${column} ${sql.raw(COMPARE_SQL[node.op])} ${value}, false)`;
    }
  }
}

/** A query in the search syntax as a predicate; `undefined` when nothing in it searches. */
function searchWhere(q: string | undefined): SQL | undefined {
  const node = q ? parseSearch(q).node : null;
  return node ? searchPredicate(node) : undefined;
}

/** Markets on a problem the account follows. */
const followedBy = (accountId: string) =>
  exists(
    sql`(select 1 from ${follows} where ${follows.problemId} = ${markets.problemId} and ${follows.accountId} = ${accountId})`,
  );

const heldBy = (accountId: string) =>
  exists(
    sql`(select 1 from ${positions} join ${outcomes} on ${outcomes.id} = ${positions.outcomeId}
         where ${outcomes.marketId} = ${markets.id} and ${positions.accountId} = ${accountId} and ${positions.sharesMicro} > 0)`,
  );

export interface MarketListFilter {
  status?: MarketStatusFilter;
  problem?: string;
  challenge?: string;
  verifier?: string;
  /** A query in the search syntax (`lib/query.ts`), already normalized (`normalizeSearch`). */
  q?: string;
  /** Only markets this account follows, or holds shares in; or neither of those. */
  followedBy?: string;
  heldBy?: string;
  exceptFollowedBy?: string;
  exceptHeldBy?: string;
  /**
   * One market per problem: of those matching the rest of the filter, the
   * next deadline, open markets first.
   */
  grouped?: boolean;
  cursor?: string;
  limit: number;
}

/**
 * The markets that stand for their problem in a grouped list. The window
 * runs after the filter's WHERE, so a problem is listed by its first match,
 * and pagination and counts see one row per problem.
 */
function firstDueWhere(q: Omit<MarketListFilter, 'cursor' | 'limit'>): SQL {
  const open = sql`case when ${markets.status} <> 'resolved' and ${markets.dueAt} > now() then 0 else 1 end`;
  return sql`${markets.id} in (
    select ranked.id from (
      select ${markets.id} as id, row_number() over (
        partition by ${markets.problemId}
        order by ${open}, ${markets.dueAt}, ${markets.id}
      ) as rk
      from ${markets}
      inner join ${problems} on ${problems.id} = ${markets.problemId}
      inner join ${challenges} on ${challenges.id} = ${markets.challengeId}
      inner join ${verifiers} on ${verifiers.id} = ${markets.verifierId}
      where ${marketWhere({ ...q, grouped: false }) ?? sql`true`}
    ) ranked where ranked.rk = 1
  )`;
}

/** How many markets (in any phase) each listed market's problem has, keyed by market id. */
export async function problemMarketCounts(items: MarketView[], database: Db = getDb()): Promise<Map<string, number>> {
  if (items.length === 0) return new Map();
  const rows = await database
    .select({ problemId: markets.problemId, n: sql<number>`count(*)::int` })
    .from(markets)
    .where(
      inArray(
        markets.problemId,
        items.map((m) => m.problem.id),
      ),
    )
    .groupBy(markets.problemId);
  const n = new Map(rows.map((r) => [r.problemId, r.n]));
  return new Map(items.map((m) => [m.id, n.get(m.problem.id) ?? 1]));
}

function marketWhere(q: Omit<MarketListFilter, 'cursor' | 'limit'>): SQL | undefined {
  return and(
    phaseWhere(q.status),
    q.problem ? eq(markets.problemId, q.problem) : undefined,
    q.challenge ? eq(markets.challengeId, q.challenge) : undefined,
    q.verifier ? eq(markets.verifierId, q.verifier) : undefined,
    searchWhere(q.q),
    q.followedBy ? followedBy(q.followedBy) : undefined,
    q.heldBy ? heldBy(q.heldBy) : undefined,
    q.exceptFollowedBy ? not(followedBy(q.exceptFollowedBy)) : undefined,
    q.exceptHeldBy ? not(heldBy(q.exceptHeldBy)) : undefined,
    q.grouped ? firstDueWhere(q) : undefined,
  );
}

export async function listMarkets(q: MarketListFilter, database: Db = getDb()): Promise<Page<MarketView>> {
  const rows = await marketQuery(database)
    .where(and(marketWhere(q), before(markets, q.cursor)))
    .orderBy(desc(markets.createdAt), desc(markets.id))
    .limit(q.limit + 1);
  const more = rows.length > q.limit;
  const items = await hydrate(rows.slice(0, q.limit), database);
  const last = items[items.length - 1];
  return { items, nextCursor: more && last ? encodeCursor(last.createdAt, last.id) : null };
}

/** How many markets match a list's filter, for a section's heading. */
export async function countMarkets(
  q: Omit<MarketListFilter, 'cursor' | 'limit'>,
  database: Db = getDb(),
): Promise<number> {
  const [row] = await database
    .select({ n: sql<number>`count(*)::int` })
    .from(markets)
    .innerJoin(problems, eq(problems.id, markets.problemId))
    .innerJoin(challenges, eq(challenges.id, markets.challengeId))
    .innerJoin(verifiers, eq(verifiers.id, markets.verifierId))
    .where(marketWhere(q));
  return row?.n ?? 0;
}

/** Whether `accountId` follows the problem. */
export async function isFollowing(accountId: string, problemId: string, database: Db = getDb()): Promise<boolean> {
  const [row] = await database
    .select({ one: sql`1` })
    .from(follows)
    .where(and(eq(follows.accountId, accountId), eq(follows.problemId, problemId)));
  return row !== undefined;
}

// ---------------------------------------------------------------------------
// problems
// ---------------------------------------------------------------------------

export async function findProblem(ref: string, database: Db = getDb()): Promise<Problem | null> {
  const [row] = await database
    .select()
    .from(problems)
    .where(byRef(problems.id, problems.slug, ref));
  return row ?? null;
}

/**
 * A problem with every market on it, in any phase, the soonest due first. Not
 * paged: each market locks up its creator's collateral, so there are few.
 */
export async function presentProblem(p: Problem, database: Db = getDb()) {
  const rows = await marketQuery(database)
    .where(eq(markets.problemId, p.id))
    .orderBy(asc(markets.dueAt), asc(markets.id));
  const items = await hydrate(rows, database);
  return {
    id: p.id,
    slug: p.slug,
    title: p.title,
    description: p.description,
    question: problemQuestion(
      p.title,
      items.map((m) => m.kind as MarketKind),
    ),
    markets: items,
    createdAt: p.createdAt,
  };
}

export type ProblemView = Awaited<ReturnType<typeof presentProblem>>;

/** The price tape: fills after a cursor, oldest first, or newest first with `order: 'desc'`. */
export async function marketOrders(
  marketId: string,
  q: { after?: string; limit: number; order?: 'asc' | 'desc' },
  database: Db = getDb(),
) {
  const c = decodeCursor(q.after);
  const newestFirst = q.order === 'desc';
  const past = newestFirst ? lt : gt;
  const dir = newestFirst ? desc : asc;
  const rows = await database
    .select({ order: orders, label: outcomes.label })
    .from(orders)
    .innerJoin(outcomes, eq(outcomes.id, orders.outcomeId))
    .where(
      and(
        eq(orders.marketId, marketId),
        c
          ? or(past(orders.createdAt, c.createdAt), and(eq(orders.createdAt, c.createdAt), past(orders.id, c.id)))
          : undefined,
      ),
    )
    .orderBy(dir(orders.createdAt), dir(orders.id))
    .limit(q.limit + 1);
  const more = rows.length > q.limit;
  const items = rows.slice(0, q.limit).map(({ order, label }) => ({
    id: order.id,
    outcome: label,
    sharesMicro: order.sharesMicro,
    costMicro: order.costMicro,
    priceBefore: order.priceBefore,
    priceAfter: order.priceAfter,
    createdAt: order.createdAt,
  }));
  const last = rows[q.limit - 1]?.order;
  return { items, nextCursor: more && last ? encodeCursor(last.createdAt, last.id) : null };
}

// ---------------------------------------------------------------------------
// the authenticated account
// ---------------------------------------------------------------------------

/**
 * A trader's public profile, by handle: who they are, never their balance or
 * exact holdings (comments show those coarsened, `lib/stake.ts`). `null` for
 * no such account and for the house's own accounts (treasury, market makers).
 */
export async function findProfile(handle: string, database: Db = getDb()) {
  const [a] = await database
    .select()
    .from(accounts)
    .where(and(eq(accounts.handle, handle), eq(accounts.isHouse, false)));
  if (!a) return null;
  const [counts] = await database
    .select({
      comments: sql<number>`(select count(*)::int from comments c where c.account_id = ${a.id})`,
      submissions: sql<number>`(select count(*)::int from submissions s where s.account_id = ${a.id})`,
    })
    .from(sql`(select 1) one`);
  return {
    id: a.id,
    handle: a.handle,
    displayName: a.displayName,
    isBot: a.isBot,
    commentCount: counts.comments,
    submissionCount: counts.submissions,
    createdAt: a.createdAt,
  };
}

export type ProfileView = NonNullable<Awaited<ReturnType<typeof findProfile>>>;

export function presentAccount(a: typeof accounts.$inferSelect) {
  return { id: a.id, handle: a.handle, displayName: a.displayName, isBot: a.isBot, balanceMicro: a.balanceMicro };
}

/**
 * Open positions, each with its mark (`shares × price`) and, separately, what
 * selling it all now would pay (`saleValueMicro`, slippage included). The two
 * are different numbers and stay differently named (AGENTS.md invariant 6).
 */
export async function accountPositions(accountId: string, database: Db = getDb()) {
  const held = await database
    .select({ position: positions, outcome: outcomes, market: markets, problemSlug: problems.slug })
    .from(positions)
    .innerJoin(outcomes, eq(outcomes.id, positions.outcomeId))
    .innerJoin(markets, eq(markets.id, outcomes.marketId))
    .innerJoin(problems, eq(problems.id, markets.problemId))
    .where(and(eq(positions.accountId, accountId), gt(positions.sharesMicro, 0n)))
    .orderBy(desc(markets.createdAt));
  if (held.length === 0) return [];
  const boards = await database
    .select()
    .from(outcomes)
    .where(
      inArray(
        outcomes.marketId,
        held.map((h) => h.market.id),
      ),
    );
  return held.map(({ position, outcome, market, problemSlug }) => {
    const board = boards.filter((o) => o.marketId === market.id).sort((a, b) => a.ordinal - b.ordinal);
    const q = board.map((o) => microToFloat(o.sharesMicro));
    const price = prices(q, market.b)[outcome.ordinal];
    const shares = microToFloat(position.sharesMicro);
    return {
      marketId: market.id,
      marketSlug: market.slug,
      marketLabel: marketLabel(market.kind, market),
      problemId: market.problemId,
      problemSlug,
      marketStatus: marketPhase(market),
      outcome: outcome.label,
      sharesMicro: position.sharesMicro,
      price,
      markMicro: BigInt(Math.floor(shares * price)),
      saleValueMicro:
        marketPhase(market) === 'open' ? -costToMicro(costToTrade(q, outcome.ordinal, -shares, market.b)) : null,
    };
  });
}

export async function accountOrders(accountId: string, q: { cursor?: string; limit: number }, database: Db = getDb()) {
  const rows = await database
    .select({ order: orders, label: outcomes.label, slug: markets.slug })
    .from(orders)
    .innerJoin(outcomes, eq(outcomes.id, orders.outcomeId))
    .innerJoin(markets, eq(markets.id, orders.marketId))
    .where(and(eq(orders.accountId, accountId), before(orders, q.cursor)))
    .orderBy(desc(orders.createdAt), desc(orders.id))
    .limit(q.limit + 1);
  return page(
    rows.map((r) => ({ ...r, createdAt: r.order.createdAt, id: r.order.id })),
    q.limit,
    ({ order, label, slug }) => ({
      id: order.id,
      marketId: order.marketId,
      marketSlug: slug,
      outcome: label,
      sharesMicro: order.sharesMicro,
      costMicro: order.costMicro,
      priceBefore: order.priceBefore,
      priceAfter: order.priceAfter,
      createdAt: order.createdAt,
    }),
  );
}

// ---------------------------------------------------------------------------
// submissions
// ---------------------------------------------------------------------------

/** Submissions are public: the locator points at a public repository anyway. */
export function presentSubmission(s: Submission, handle: string, v: Verifier) {
  return {
    id: s.id,
    challengeId: s.challengeId,
    verifierId: s.verifierId,
    submitter: handle,
    locator: { git: { repoUrl: s.repoUrl, commit: s.commit }, params: s.params },
    snapshot: snapshotOf(s),
    sourceUrl: linkOf(s, parametersOf(v).submission.fields, s.params),
    status: s.status,
    reason: s.reason,
    message: s.message,
    evidenceUrl: s.evidenceUrl,
    createdAt: s.createdAt,
    decidedAt: s.decidedAt,
  };
}

export type SubmissionView = ReturnType<typeof presentSubmission>;

export async function findSubmission(id: string, database: Db = getDb()): Promise<SubmissionView | null> {
  if (!UUID.test(id)) return null;
  const [row] = await database
    .select({ submission: submissions, handle: accounts.handle, verifier: verifiers })
    .from(submissions)
    .innerJoin(accounts, eq(accounts.id, submissions.accountId))
    .innerJoin(verifiers, eq(verifiers.id, submissions.verifierId))
    .where(eq(submissions.id, id));
  return row ? presentSubmission(row.submission, row.handle, row.verifier) : null;
}

export async function listSubmissions(
  q: {
    challengeId?: string;
    verifierId?: string;
    accountId?: string;
    status?: Submission['status'];
    cursor?: string;
    limit: number;
  },
  database: Db = getDb(),
) {
  const rows = await database
    .select({ submission: submissions, handle: accounts.handle, verifier: verifiers })
    .from(submissions)
    .innerJoin(accounts, eq(accounts.id, submissions.accountId))
    .innerJoin(verifiers, eq(verifiers.id, submissions.verifierId))
    .where(
      and(
        q.challengeId ? eq(submissions.challengeId, q.challengeId) : undefined,
        q.verifierId ? eq(submissions.verifierId, q.verifierId) : undefined,
        q.accountId ? eq(submissions.accountId, q.accountId) : undefined,
        q.status ? eq(submissions.status, q.status) : undefined,
        before(submissions, q.cursor),
      ),
    )
    .orderBy(desc(submissions.createdAt), desc(submissions.id))
    .limit(q.limit + 1);
  return page(
    rows.map((r) => ({ ...r, createdAt: r.submission.createdAt, id: r.submission.id })),
    q.limit,
    (r) => presentSubmission(r.submission, r.handle, r.verifier),
  );
}

/** A verdict's evidence (F-005-AC6), or null before the verdict. */
export async function findEvidence(submissionId: string, database: Db = getDb()) {
  const [row] = await database
    .select({ evidence: verificationEvidence, submission: submissions, challenge: challenges, verifier: verifiers })
    .from(verificationEvidence)
    .innerJoin(submissions, eq(submissions.id, verificationEvidence.submissionId))
    .innerJoin(challenges, eq(challenges.id, submissions.challengeId))
    .innerJoin(verifiers, eq(verifiers.id, submissions.verifierId))
    .where(eq(verificationEvidence.submissionId, submissionId));
  if (!row) return null;
  const { evidence: e } = row;
  return {
    submissionId: e.submissionId,
    job: {
      challenge: { snapshot: snapshotOf(row.challenge), params: row.challenge.params },
      submission: { snapshot: snapshotOf(row.submission), params: row.submission.params },
      verifier: presentVerifier(row.verifier).locator,
    },
    verdict: e.verdict as Verdict,
    reason: e.reason,
    message: e.message,
    runs: e.runs,
    decidedAt: e.decidedAt,
  };
}
