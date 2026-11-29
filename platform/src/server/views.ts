import { semanticParts } from '@/lib/semantic-search';
import type { SearchMode } from '@/lib/search-ranking';
import { SEARCH_VERSION, defaultSearchMode } from '@/lib/search-ranking';
import { queryEmbedding, searchAIAvailable } from './embeddings';
import { retrieveChallenges, lexicalCandidateIds } from './search-retrieval';
import {
  and,
  asc,
  desc,
  eq,
  exists,
  getTableColumns,
  gt,
  inArray,
  isNotNull,
  lte,
  not,
  or,
  sql,
  type AnyColumn,
  type SQL,
} from 'drizzle-orm';
import { getDb } from '@/db';
import { parametersOf, valueOf, type Fields, type Values } from '@/lib/contract/parameters';
import { verifierState } from './challenges';
import {
  accounts,
  challengeLinks,
  challenges,
  comments,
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
import { costBasis } from '@/lib/cost-basis';
import { costToMicro, microToFloat } from '@/lib/money';
import { isCursorTime } from '@/lib/cursor-time';
import { marketPath, problemPath, problemSharePath, submissionPath, tradePath } from '@/lib/paths';
import { numberOfRef } from '@/lib/problem-numbers';
import { prefixTsquery } from '@/lib/search';
import {
  containsPattern,
  parseSearch,
  prefixOf,
  rankTerms,
  websearchOf,
  type MarketSort,
  type SearchNode,
} from '@/lib/query';
import type { PgTable as AnyTable } from 'drizzle-orm/pg-core';
import type { Db } from './ledger';
import { recentParticipantsJoin } from './participants';
import { pageUrl } from './site';
import { marketCollateralMicro } from './engine';

/**
 * Read models for the API and the pages. Reads only: every write goes through
 * the engine, `challenges.ts`, `submissions.ts` or `verification/`.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ---------------------------------------------------------------------------
// keyset pagination: newest first, by (created_at, id)
// ---------------------------------------------------------------------------

/**
 * A row's `created_at` as Postgres keeps it, to the microsecond, for a keyset
 * cursor. A JS `Date` keeps milliseconds: a cursor made from one skips a row of
 * the same millisecond whose microseconds come before the page's last, and,
 * oldest first, repeats a page forever (the review of #24).
 */
const createdAtText = (column: AnyColumn) =>
  sql<string>`to_char(${column} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/** A keyset cursor: the last row's `created_at` (best from {@link createdAtText}) and id. */
export function encodeCursor(createdAt: Date | string, id: string): string {
  const at = typeof createdAt === 'string' ? createdAt : createdAt.toISOString();
  return Buffer.from(`${at}|${id}`).toString('base64url');
}

/** The cursor's time, as written (it goes to Postgres as text: `isCursorTime`), and id; null for anything else. */
function decodeCursor(cursor: string | undefined): { createdAt: string; id: string } | null {
  if (!cursor) return null;
  const [at, id] = Buffer.from(cursor, 'base64url').toString().split('|');
  return id && UUID.test(id) && isCursorTime(at) ? { createdAt: at, id } : null;
}

function before(col: { createdAt: AnyColumn; id: AnyColumn }, cursor: string | undefined): SQL | undefined {
  const c = decodeCursor(cursor);
  if (!c) return undefined;
  return sql`(${col.createdAt}, ${col.id}) < (${c.createdAt}::timestamptz, ${c.id}::uuid)`;
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

/**
 * A page of `rows` (one more than `limit` was asked for), with a cursor after
 * its last row. Give `createdAt` as `createdAtText`, not a `Date`, so the cursor
 * keeps the microseconds.
 */
function page<T extends { createdAt: Date | string; id: string }, U>(
  rows: T[],
  limit: number,
  map: (r: T) => U,
): Page<U> {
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

/**
 * How much of its challenge's text a market comes with (issue #24's review):
 * one market everything (`all`); a list the description but not the Lean
 * statement (`description`); a summary, for lists that show only titles and
 * prices, neither (`none`). A challenge's text never changes, so a page that has
 * it polls summaries.
 */
export type ChallengeTexts = 'all' | 'description' | 'none';

/** A challenge as markets load it: never its Lean source (up to 512 kB) or search vector. */
type ChallengeFields = Omit<Challenge, 'source' | 'searchVector'>;

/** A link to the file it names, if the verifier's fields say which. */
function linkOf(git: { repoUrl: string; commit: string } | null, fields: Fields, params: Values): string | null {
  const moduleName = valueOf(fields, 'lean_module', params);
  return git && moduleName ? sourceUrl(git, moduleName) : null;
}

export function presentChallenge(
  c: ChallengeFields,
  v: Verifier,
  texts: ChallengeTexts = 'all',
  creatorBanned = false,
) {
  const git = c.repoUrl && c.commit ? { repoUrl: c.repoUrl, commit: c.commit } : null;
  return {
    id: c.id,
    slug: c.slug,
    title: c.title,
    creatorBanned,
    ...(texts !== 'none' && { description: c.description }),
    verifierId: c.verifierId,
    locator: { git, params: c.params },
    snapshot: snapshotOf(c),
    sourceUrl: linkOf(git, parametersOf(v).challenge.fields, c.params),
    // `''`: the file was read and doesn't declare the theorem (`schema.ts`).
    ...(texts === 'all' && { statement: c.statement || null }),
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
  return {
    items: await Promise.all(rows.map((v) => presentVerifierDetail(v, database))),
    marketCollateralMicro: marketCollateralMicro(),
  };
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
  c: ChallengeFields,
  v: Verifier,
  rows: Outcome[],
  solution: { submissionId: string; handle: string } | null,
  texts: ChallengeTexts,
  banned: ReadonlySet<string> = new Set(),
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
    url: pageUrl(marketPath(p, m.slug)),
    kind: m.kind,
    problem: { id: p.id, number: p.number, slug: p.slug, title: p.title, url: pageUrl(problemPath(p)), tags: p.tags },
    label: marketLabel(m.kind, m),
    question: marketQuestion(m.kind, p.title, m),
    status: marketPhase(m),
    creatorBanned: banned.has(m.createdBy),
    challenge: presentChallenge(c, v, texts, c.createdBy !== null && banned.has(c.createdBy)),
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

type MarketRow = { market: Market; problem: Problem; challenge: ChallengeFields; verifier: Verifier };

async function hydrate(rows: MarketRow[], database: Db, texts: ChallengeTexts): Promise<MarketView[]> {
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
  // Whose markets and challenges these are, among them the banned accounts (issue #80).
  const creatorIds = [
    ...new Set(rows.flatMap((r) => [r.market.createdBy, r.challenge.createdBy]).filter((x): x is string => !!x)),
  ];
  const banned = new Set(
    creatorIds.length
      ? (
          await database
            .select({ id: accounts.id })
            .from(accounts)
            .where(and(inArray(accounts.id, creatorIds), isNotNull(accounts.bannedAt)))
        ).map((a) => a.id)
      : [],
  );
  return rows.map((r) => {
    const sid = r.market.resolvedSubmissionId;
    return presentMarket(
      r.market,
      r.problem,
      r.challenge,
      r.verifier,
      outcomeRows.filter((o) => o.marketId === r.market.id),
      sid ? { submissionId: sid, handle: solverBy.get(sid) ?? '' } : null,
      texts,
      banned,
    );
  });
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars -- the two left out
const { source, searchVector, ...challengeFields } = getTableColumns(challenges);

/** Markets with their challenge and verifier; texts not shown are not read (`null`, then left out). */
function marketQuery(database: Db, texts: ChallengeTexts) {
  const challenge = {
    ...challengeFields,
    description: texts === 'none' ? sql<string | null>`null` : challenges.description,
    statement: texts === 'all' ? challenges.statement : sql<string | null>`null`,
  };
  return database
    .select({
      market: markets,
      problem: problems,
      challenge,
      verifier: verifiers,
      createdAtText: createdAtText(markets.createdAt),
    })
    .from(markets)
    .innerJoin(problems, eq(problems.id, markets.problemId))
    .innerJoin(challenges, eq(challenges.id, markets.challengeId))
    .innerJoin(verifiers, eq(verifiers.id, markets.verifierId));
}

export async function findMarket(
  ref: string,
  database: Db = getDb(),
  texts: ChallengeTexts = 'all',
): Promise<MarketView | null> {
  const rows = await marketQuery(database, texts).where(byRef(markets.id, markets.slug, ref));
  const [view] = await hydrate(rows, database, texts);
  return view ?? null;
}

/** Every market on a (challenge, verifier) pair, the soonest due first: what its submissions can count for. */
export async function marketsOnPair(
  pair: { challengeId: string; verifierId: string },
  database: Db = getDb(),
): Promise<MarketView[]> {
  const rows = await marketQuery(database, 'none')
    .where(and(eq(markets.challengeId, pair.challengeId), eq(markets.verifierId, pair.verifierId)))
    .orderBy(asc(markets.dueAt), asc(markets.id));
  return hydrate(rows, database, 'none');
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
    case 'text': {
      // Only exclusions: the challenge may contain none of them.
      if (node.include.length === 0)
        return sql`not (${challenges.searchVector} @@ websearch_to_tsquery('english', ${node.exclude.join(' or ')}))`;
      const words = sql`${challenges.searchVector} @@ ${tsquery(node)}`;
      // A problem's short id (`P123`, issue #38) finds that problem as well.
      const numbers = node.include
        .flatMap((w) => (/^p\d+$/i.test(w) ? [numberOfRef(w)] : []))
        .filter((n) => n !== null);
      return numbers.length > 0 ? sql`(${words} or ${inArray(problems.number, numbers)})` : words;
    }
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
    case 'tag':
      return node.op === '=' ? hasTag(node.value) : sql`not ${hasTag(node.value)}`;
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

/** Markets on a problem with the tag (normalized, `lib/tags.ts`); the GIN index on `problems.tags` serves it. */
const hasTag = (tag: string) =>
  exists(sql`(select 1 from ${problems} tp where tp.id = ${markets.problemId} and tp.tags @> array[${tag}]::text[])`);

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
  /** Only markets this account created. */
  createdBy?: string;
  /** Only markets whose challenge's description links to this problem (an id): what builds on it. */
  linksTo?: string;
  /** Only markets on a problem that the description of a challenge on this problem (an id) links to: what it builds on. */
  linkedFrom?: string;
  /** Without one: `relevance` when `q` has words, else `new`. */
  sort?: MarketSort;
  search?: SearchMode;
  semanticAllowed?: boolean;
  /** A query in the search syntax (`lib/query.ts`), already normalized (`normalizeSearch`). */
  q?: string;
  /** Only markets on a problem with this tag (normalized, `lib/tags.ts`). */
  tag?: string;
  /**
   * Only markets on a problem this account follows, or markets it holds
   * shares in; or neither of those. Grouped, `exceptHeldBy` leaves out the
   * whole problem when the account holds shares in any market on it that
   * matches the rest of the filter, so a problem is not listed both by the
   * market held and by another one.
   */
  followedBy?: string;
  heldBy?: string;
  exceptFollowedBy?: string;
  exceptHeldBy?: string;
  /**
   * One market per problem: of those matching the rest of the filter, the
   * next deadline: open markets first, then those past their due date and
   * being verified, then resolved ones.
   */
  grouped?: boolean;
  /** Without the challenges' descriptions (`ChallengeTexts`); a list never has their statements. */
  summary?: boolean;
  cursor?: string;
  limit: number;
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

/** Markets whose challenge's description links to problem `to` (`server/links.ts`). */
const linksToProblem = (to: string) =>
  exists(
    sql`(select 1 from ${challengeLinks} l where l.challenge_id = ${markets.challengeId} and l.problem_id = ${to})`,
  );

/** Markets on a problem that the description of a challenge with a market on problem `from` links to. */
const linkedFromProblem = (from: string) =>
  exists(
    sql`(select 1 from ${challengeLinks} l join ${markets} s on s.challenge_id = l.challenge_id
         where s.problem_id = ${from} and l.problem_id = ${markets.problemId})`,
  );

function marketWhere(q: Omit<MarketListFilter, 'cursor' | 'limit'>): SQL | undefined {
  return and(
    phaseWhere(q.status),
    q.problem ? eq(markets.problemId, q.problem) : undefined,
    q.tag ? hasTag(q.tag) : undefined,
    q.challenge ? eq(markets.challengeId, q.challenge) : undefined,
    q.verifier ? eq(markets.verifierId, q.verifier) : undefined,
    q.createdBy ? eq(markets.createdBy, q.createdBy) : undefined,
    q.linksTo ? linksToProblem(q.linksTo) : undefined,
    q.linkedFrom ? linkedFromProblem(q.linkedFrom) : undefined,
    searchWhere(q.q),
    q.followedBy ? followedBy(q.followedBy) : undefined,
    q.heldBy ? heldBy(q.heldBy) : undefined,
    q.exceptFollowedBy ? not(followedBy(q.exceptFollowedBy)) : undefined,
    // Grouped, per problem, after the filter (`groupedPage`, `countMarkets`).
    q.exceptHeldBy && !q.grouped ? not(heldBy(q.exceptHeldBy)) : undefined,
  );
}

/**
 * For a grouped list with `exceptHeldBy`: whether the account holds shares in
 * any of the problem's markets that match the filter, as a window aggregate
 * over `window` (`groupedPage`) or a group aggregate (`countMarkets`).
 */
function heldInProblem(q: Pick<MarketListFilter, 'exceptHeldBy'>, window?: SQL): SQL | null {
  if (!q.exceptHeldBy) return null;
  return window ? sql`bool_or(${heldBy(q.exceptHeldBy)}) over ${window}` : sql`bool_or(${heldBy(q.exceptHeldBy)})`;
}

/** One key a market list is sorted by: a value of a market row (`m`), and its direction. */
interface SortKey {
  value: (m: SQL) => SQL;
  direction: 'asc' | 'desc';
  /** Set when the value reads the market's challenge or problem, or its recent participants, which then have to be joined. */
  reads?: 'challenge' | 'participants';
  /** In a grouped list, how a problem combines its markets' values; without, the row's own counts. */
  perQuestion?: 'max' | 'sum';
}

/**
 * The keys of a ranked sort (`MARKET_SORTS`), or null for newest first, which
 * pages by keyset. Relevance is `ts_rank` over the weighted search vector
 * against the search's words OR-ed, so a title match outranks a description
 * match. Participants are the accounts that traded on the market's problem or
 * commented on it in the last week (`server/participants.ts`). Recently active
 * is the latest trade on the market or comment on its problem. In a grouped
 * list (one row per problem) `active` ranks a problem by its market that
 * matches the filter and has the latest; `ending` goes by the due date the row
 * shows, the next one.
 */
function sortKeys(sort: MarketSort, terms: string[]): SortKey[] | null {
  const column = (name: string) => (m: SQL) => sql`${m}.${sql.identifier(name)}`;
  switch (sort) {
    case 'relevance': {
      if (terms.length === 0) return null;
      // As the search itself (`tsquery` above), a half-typed last word matches as a prefix.
      const prefix = prefixTsquery(terms[terms.length - 1]);
      const words = sql`websearch_to_tsquery('english', ${terms.join(' or ')})`;
      const query = prefix ? sql`(${words} || to_tsquery('english', ${prefix}))` : words;
      return [
        { value: () => sql`ts_rank(${challenges.searchVector}, ${query})`, direction: 'desc', reads: 'challenge' },
      ];
    }
    case 'participants':
      return [
        {
          value: () => sql`coalesce(recent_participants.n, 0)`,
          direction: 'desc',
          reads: 'participants',
          perQuestion: 'max',
        },
      ];
    case 'ending':
      return [
        { value: (m) => sql`(${column('status')(m)} = 'resolved')`, direction: 'asc' },
        { value: column('due_at'), direction: 'asc' },
      ];
    case 'active':
      return [
        {
          value: (m) => sql`greatest(${column('last_trade_at')(m)}, ${problems.lastCommentAt})`,
          direction: 'desc',
          reads: 'challenge',
          perQuestion: 'max',
        },
      ];
    case 'new':
      return null;
  }
}

const ordered = (value: SQL, direction: 'asc' | 'desc') => sql`${value} ${sql.raw(direction)} nulls last`;

// A ranked list's order changes as trades and comments arrive, so a keyset
// cursor over it would skip or repeat rows just as an offset does: it pages by offset.
const encodeOffset = (n: number) => Buffer.from(`+${n}`).toString('base64url');
function decodeOffset(cursor: string | undefined): number {
  const m = cursor ? /^\+(\d{1,9})$/.exec(Buffer.from(cursor, 'base64url').toString()) : null;
  return m ? Number(m[1]) : 0;
}

export interface MarketPage extends Page<MarketView> {
  semantic: boolean;
  searchMode: SearchMode;
  fallbackReason?: string;
  /** Size of the ranked result set, including queued keyword matches. */
  candidateCount?: number;
  /** The parts of `q` that couldn't be read and were left out, one line each. */
  ignored: string[];
}

export async function listMarkets(q: MarketListFilter, database: Db = getDb()): Promise<MarketPage> {
  const parsed = q.q ? parseSearch(q.q) : null;
  const ignored = parsed?.errors ?? [];
  const terms = rankTerms(parsed?.node ?? null);
  const ranked = await rankedSearchPage(q, parsed?.node ?? null, database);
  if (ranked) return { ...ranked, ignored };
  const keys = sortKeys(q.sort ?? (terms.length > 0 ? 'relevance' : 'new'), terms);
  if (q.grouped) return { ...(await groupedPage(q, keys, database)), ignored, semantic: false, searchMode: 'keyword' };
  const texts = q.summary ? 'none' : 'description';

  if (!keys) {
    const rows = await marketQuery(database, texts)
      .where(and(marketWhere(q), before(markets, q.cursor)))
      .orderBy(desc(markets.createdAt), desc(markets.id))
      .limit(q.limit + 1);
    const more = rows.length > q.limit;
    const items = await hydrate(rows.slice(0, q.limit), database, texts);
    const last = rows[q.limit - 1];
    return {
      items,
      nextCursor: more && last ? encodeCursor(last.createdAtText, last.market.id) : null,
      ignored,
      semantic: false,
      searchMode: 'keyword',
    };
  }

  const offset = decodeOffset(q.cursor);
  const result = await database.execute<{ id: string }>(sql`
    select ${markets.id} as id from ${marketsFrom(q, keys)}
    where ${marketWhere(q) ?? sql`true`}
    order by ${sql.join(
      [
        ...keys.map((k) => ordered(k.value(sql`${markets}`), k.direction)),
        sql`${markets.createdAt} desc`,
        sql`${markets.id} desc`,
      ],
      sql`, `,
    )}
    limit ${q.limit + 1} offset ${offset}`);
  const ids = result.rows.map((r) => r.id);
  const items = await marketsInOrder(ids.slice(0, q.limit), texts, database);
  return {
    items,
    nextCursor: ids.length > q.limit ? encodeOffset(offset + q.limit) : null,
    ignored,
    semantic: false,
    searchMode: 'keyword',
  };
}

/** Join only relations the structured predicate actually reads. */
function rankedSearchFrom(node: SearchNode | null): SQL {
  const needed = new Set<string>();
  const visit = (n: SearchNode): void => {
    if (n.kind === 'and' || n.kind === 'or') n.items.forEach(visit);
    else if (n.kind === 'not') visit(n.item);
    else if (n.kind === 'text') needed.add('challenge');
    else if (n.kind === 'match') {
      if (n.field === 'title') needed.add('problem');
      else if (n.field === 'verifier') needed.add('verifier');
      else if (n.field !== 'creator') needed.add('challenge');
    }
  };
  if (node) visit(node);
  return sql`${markets}
    ${needed.has('challenge') ? sql`join ${challenges} on ${challenges.id} = ${markets.challengeId}` : sql``}
    ${needed.has('problem') ? sql`join ${problems} on ${problems.id} = ${markets.problemId}` : sql``}
    ${needed.has('verifier') ? sql`join ${verifiers} on ${verifiers.id} = ${markets.verifierId}` : sql``}`;
}

async function rankedSearchPage(
  q: MarketListFilter,
  node: SearchNode | null,
  database: Db,
): Promise<Omit<MarketPage, 'ignored'> | null> {
  const mode = q.search ?? defaultSearchMode();
  const parts = semanticParts(node);
  // Explicit phrases, boolean expressions and non-relevance sorts preserve keyword behavior.
  if (mode === 'keyword' || !parts || /\bp\d+\b/i.test(parts.text) || (q.sort && q.sort !== 'relevance')) return null;
  const lexicalOnly = mode === 'bm25' || q.semanticAllowed === false || !searchAIAvailable();
  const where =
    and(
      marketWhere({ ...q, q: undefined }),
      parts.filters ? searchPredicate(parts.filters) : undefined,
      lexicalOnly && !(q.grouped && q.exceptHeldBy)
        ? sql`${markets.challengeId} in (${lexicalCandidateIds(parts.text)})`
        : undefined,
    ) ?? sql`true`;
  // The same market must satisfy every predicate. Exclude held problems before ranking too.
  const eligibleMarkets = sql`select ${markets.id} as id, ${markets.challengeId} as challenge_id,
    ${markets.problemId} as problem_id, ${markets.dueAt} as due_at,
    case when ${markets.status} = 'resolved' then 2 when ${markets.dueAt} > now() then 0 else 1 end as tier,
    ${q.grouped && q.exceptHeldBy ? sql`bool_or(${heldBy(q.exceptHeldBy)}) over (partition by ${markets.problemId})` : sql`false`} as held
    from ${rankedSearchFrom(parts.filters)} where ${where}`;
  const eligible = sql`select distinct challenge_id as id from (${eligibleMarkets}) e where not held`;
  let vector: number[] | null = null;
  let fallbackReason: string | undefined;
  if (mode !== 'bm25') {
    const available = await database.execute(sql`select 1 from search_documents d
      where d.version = ${SEARCH_VERSION} and d.embedding is not null and d.challenge_id in (${eligible}) limit 1`);
    if (q.semanticAllowed === false) fallbackReason = 'semantic_budget_unavailable';
    else if (!available.rows.length) fallbackReason = 'index_pending';
    else {
      vector = await queryEmbedding(parts.text);
      if (!vector) fallbackReason = 'embedding_service_unavailable';
    }
  }
  let ranked;
  try {
    ranked = await retrieveChallenges({ text: parts.text, mode, vector, eligible }, database);
  } catch (error) {
    if (!vector) throw error;
    vector = null;
    fallbackReason = 'vector_retrieval_unavailable';
    ranked = await retrieveChallenges({ text: parts.text, mode: 'bm25', eligible }, database);
  }
  // New/unindexed challenges and prefix searches still have the original keyword path.
  if (!ranked.length) return null;
  const rankIds = ranked.map((r) => r.id);
  const position = sql`array_position(array[${sql.join(
    rankIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  )}], e.challenge_id)`;
  const offset = decodeOffset(q.cursor);
  const keywordKeys = sortKeys('relevance', rankTerms(node));
  const keywordScore = keywordKeys?.[0]?.value(sql`${markets}`) ?? sql`0`;
  // The trigger adds new or edited declarations to the queue in the same transaction.
  // Keep their keyword matches visible alongside ranked results until the index catches up.
  const unindexed = sql`select ${markets.id} as id, ${markets.problemId} as problem_id,
      ${markets.dueAt} as due_at,
      case when ${markets.status} = 'resolved' then 2 when ${markets.dueAt} > now() then 0 else 1 end as tier,
      null::integer as rank, ${keywordScore}::float8 as keyword_score
    from ${marketsFrom(q, keywordKeys)}
    join search_dirty dirty on dirty.challenge_id = ${markets.challengeId}
    where ${marketWhere(q) ?? sql`true`}
      and not exists (select 1 from search_documents d
        where d.challenge_id = dirty.challenge_id and d.version = ${SEARCH_VERSION})
      ${q.grouped && q.exceptHeldBy ? sql`and not exists (select 1 from eligible h where h.problem_id = ${markets.problemId} and h.held)` : sql``}`;
  const result = await database.execute<{ id: string; total: number }>(sql`
    with eligible as (${eligibleMarkets}), candidates as (
      select e.id, e.problem_id, e.due_at, e.tier, ${position} as rank, 0::float8 as keyword_score
      from eligible e where not held and e.challenge_id in (${sql.join(
        rankIds.map((id) => sql`${id}::uuid`),
        sql`, `,
      )})
      union all ${unindexed}
    ), ranked as (
      select *, row_number() over (partition by ${q.grouped ? sql`problem_id` : sql`id`}
        order by rank nulls last, keyword_score desc, tier, due_at, id) as representative
      from candidates
    ) select id, count(*) over ()::int as total from ranked where representative = 1
      order by rank nulls last, keyword_score desc, tier, due_at, id limit ${q.limit + 1} offset ${offset}`);
  return {
    items: await marketsInOrder(
      result.rows.slice(0, q.limit).map((r) => r.id),
      q.summary ? 'none' : 'description',
      database,
    ),
    nextCursor: result.rows.length > q.limit ? encodeOffset(offset + q.limit) : null,
    semantic: vector !== null,
    searchMode: vector ? mode : 'bm25',
    ...(fallbackReason ? { fallbackReason } : {}),
    candidateCount: result.rows[0]?.total ?? 0,
  };
}

/** The markets with these ids, in this order. */
async function marketsInOrder(ids: string[], texts: ChallengeTexts, database: Db): Promise<MarketView[]> {
  if (ids.length === 0) return [];
  const rows = await marketQuery(database, texts).where(inArray(markets.id, ids));
  const byId = new Map(rows.map((r) => [r.market.id, r]));
  return hydrate(
    ids.flatMap((id) => byId.get(id) ?? []),
    database,
    texts,
  );
}

/**
 * A grouped list: one market per problem, the one with the next deadline of
 * those matching the filter, open ones first. One pass over the matching
 * markets numbers each problem's markets and works out its sort keys as window
 * aggregates; only the page's ids leave it, and their rows are read after. The
 * window runs after the filter's WHERE, so a problem is listed by its first
 * match, and pages see one row per problem.
 */
async function groupedPage(
  q: MarketListFilter,
  keys: SortKey[] | null,
  database: Db,
): Promise<{ items: MarketView[]; nextCursor: string | null }> {
  // Open first, then past due and still being verified, then resolved; the earliest due date within each.
  const tier = sql`case when ${markets.status} = 'resolved' then 2 when ${markets.dueAt} > now() then 0 else 1 end`;
  // One window for the numbering and the aggregates, so it takes one pass: the frame covers the
  // whole problem for the aggregates, and row_number ignores it.
  const question = sql`(partition by ${markets.problemId}
    order by ${tier}, ${markets.dueAt}, ${markets.id} rows between unbounded preceding and unbounded following)`;
  const keyColumns = (keys ?? []).map((k, i) => {
    const value = k.value(sql`${markets}`);
    const perQuestion = k.perQuestion ? sql`${sql.raw(k.perQuestion)}(${value}) over ${question}` : value;
    return sql`, ${perQuestion} as ${sql.identifier(`k${i}`)}`;
  });
  const cursor = keys ? null : decodeCursor(q.cursor);
  const offset = keys ? decodeOffset(q.cursor) : 0;
  const result = await database.execute<{ id: string }>(sql`
    select ranked.id from (
      select ${markets.id} as id, ${markets.createdAt} as created_at,
        row_number() over ${question} as rk,
        ${heldInProblem(q, question) ?? sql`false`} as held
        ${sql.join(keyColumns, sql``)}
      from ${marketsFrom(q, keys)}
      where ${marketWhere(q) ?? sql`true`}
    ) ranked
    where ranked.rk = 1 and not ranked.held
      ${cursor ? sql`and (ranked.created_at, ranked.id) < (${cursor.createdAt}::timestamptz, ${cursor.id}::uuid)` : sql``}
    order by ${sql.join(
      [
        ...(keys ?? []).map((k, i) => ordered(sql`ranked.${sql.identifier(`k${i}`)}`, k.direction)),
        sql`ranked.created_at desc`,
        sql`ranked.id desc`,
      ],
      sql`, `,
    )}
    limit ${q.limit + 1} offset ${offset}`);
  const ids = result.rows.map((r) => r.id).slice(0, q.limit);
  const items = await marketsInOrder(ids, q.summary ? 'none' : 'description', database);
  const more = result.rows.length > q.limit;
  const last = result.rows[q.limit - 1];
  if (!more || !last) return { items, nextCursor: null };
  if (keys) return { items, nextCursor: encodeOffset(offset + q.limit) };
  // The last row's time to the microsecond, read for it alone: formatting every row before the limit costs a third.
  const at = await createdAtOf(last.id, database);
  return { items, nextCursor: at ? encodeCursor(at, last.id) : null };
}

/** A market's `created_at` to the microsecond ({@link createdAtText}); markets are never deleted. */
async function createdAtOf(marketId: string, database: Db): Promise<string | undefined> {
  const [row] = await database
    .select({ at: createdAtText(markets.createdAt) })
    .from(markets)
    .where(eq(markets.id, marketId));
  return row?.at;
}

/**
 * `markets`, joined to its problem, challenge and verifier only when something
 * reads them (the search, `q`: its words and its fields; or the relevance and
 * recently active sorts), and to its problem's recent participants only for
 * that sort. A join the planner can't drop costs a fifth of a long list's time.
 */
function marketsFrom(q: { q?: string }, keys: SortKey[] | null = null): SQL {
  const reads = (what: SortKey['reads']) => keys?.some((k) => k.reads === what) ?? false;
  const from =
    q.q !== undefined || reads('challenge')
      ? sql`${markets}
        inner join ${problems} on ${problems.id} = ${markets.problemId}
        inner join ${challenges} on ${challenges.id} = ${markets.challengeId}
        inner join ${verifiers} on ${verifiers.id} = ${markets.verifierId}`
      : sql`${markets}`;
  return reads('participants') ? sql`${from} ${recentParticipantsJoin(markets.problemId)}` : from;
}

/** How many markets match a list's filter (grouped: how many problems), for a section's heading. */
export async function countMarkets(
  q: Omit<MarketListFilter, 'cursor' | 'limit'>,
  database: Db = getDb(),
): Promise<number> {
  const where = marketWhere(q) ?? sql`true`;
  // Grouped, by `group by`, which hashes: `count(distinct …)` always sorts.
  const result = await database.execute<{ n: number }>(
    q.grouped
      ? sql`select count(*)::int as n from (select 1 from ${marketsFrom(q)} where ${where}
              group by ${markets.problemId}
              ${heldInProblem(q) ? sql`having not ${heldInProblem(q)}` : sql``}) grouped`
      : sql`select count(*)::int as n from ${marketsFrom(q)} where ${where}`,
  );
  return result.rows[0]?.n ?? 0;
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

/** A problem by its id, its number (`123` or `P123`, issue #38) or its slug. */
export async function findProblem(ref: string, database: Db = getDb()): Promise<Problem | null> {
  const number = numberOfRef(ref);
  const [row] = await database
    .select()
    .from(problems)
    .where(number !== null ? eq(problems.number, number) : byRef(problems.id, problems.slug, ref));
  return row ?? null;
}

/**
 * A problem with every market on it, in any phase, the soonest due first. Not
 * paged: each market locks up its creator's collateral, so there are few.
 */
export async function presentProblem(p: Problem, database: Db = getDb()) {
  // A list: its markets carry their challenges' descriptions, never the Lean statements (`ChallengeTexts`).
  const rows = await marketQuery(database, 'description')
    .where(eq(markets.problemId, p.id))
    .orderBy(asc(markets.dueAt), asc(markets.id));
  const items = await hydrate(rows, database, 'description');
  return {
    id: p.id,
    number: p.number,
    slug: p.slug,
    url: pageUrl(problemPath(p)),
    shareUrl: pageUrl(problemSharePath(p)),
    title: p.title,
    description: p.description,
    tags: p.tags,
    createdBy: p.createdBy,
    question: problemQuestion(
      p.title,
      items.map((m) => m.kind as MarketKind),
    ),
    markets: items,
    createdAt: p.createdAt,
  };
}

export type ProblemView = Awaited<ReturnType<typeof presentProblem>>;

/**
 * Tags in use, the most used first (ties by name), with how many problems
 * have each; with `open`, only problems with an open market count.
 */
export async function listTags(
  q: { open?: boolean; limit: number },
  database: Db = getDb(),
): Promise<{ tag: string; problems: number }[]> {
  const open = q.open
    ? sql`where exists (select 1 from ${markets} m where m.problem_id = p.id and m.status = 'open' and m.due_at > now())`
    : sql``;
  const result = await database.execute<{ tag: string; problems: number }>(sql`
    select t.tag, count(*)::int as problems
    from ${problems} p cross join lateral unnest(p.tags) as t(tag)
    ${open}
    group by t.tag
    order by problems desc, t.tag
    limit ${q.limit}`);
  return result.rows;
}

/** The price tape: fills after a cursor, oldest first, or newest first with `order: 'desc'`. */
export async function marketOrders(
  marketId: string,
  q: { after?: string; limit: number; order?: 'asc' | 'desc' },
  database: Db = getDb(),
) {
  const c = decodeCursor(q.after);
  const newestFirst = q.order === 'desc';
  const dir = newestFirst ? desc : asc;
  const rows = await database
    .select({ order: orders, label: outcomes.label, createdAtText: createdAtText(orders.createdAt) })
    .from(orders)
    .innerJoin(outcomes, eq(outcomes.id, orders.outcomeId))
    .where(
      and(
        eq(orders.marketId, marketId),
        c
          ? sql`(${orders.createdAt}, ${orders.id}) ${sql.raw(newestFirst ? '<' : '>')} (${c.createdAt}::timestamptz, ${c.id}::uuid)`
          : undefined,
      ),
    )
    .orderBy(dir(orders.createdAt), dir(orders.id))
    .limit(q.limit + 1);
  const more = rows.length > q.limit;
  const items = rows.slice(0, q.limit).map(({ order, label }) => ({
    id: order.id,
    url: pageUrl(tradePath(order.id)),
    outcome: label,
    sharesMicro: order.sharesMicro,
    costMicro: order.costMicro,
    priceBefore: order.priceBefore,
    priceAfter: order.priceAfter,
    createdAt: order.createdAt,
  }));
  const last = rows[q.limit - 1];
  return { items, nextCursor: more && last ? encodeCursor(last.createdAtText, last.order.id) : null };
}

/**
 * One trade, as its page (`/trades/<id>`) and `GET /trades/{id}` show it: the
 * fill and the market it is on, never who made it, since the tape is anonymous.
 */
export async function findTrade(id: string, database: Db = getDb()) {
  if (!UUID.test(id)) return null;
  const [row] = await database
    .select({ order: orders, label: outcomes.label, market: markets, problem: problems })
    .from(orders)
    .innerJoin(outcomes, eq(outcomes.id, orders.outcomeId))
    .innerJoin(markets, eq(markets.id, orders.marketId))
    .innerJoin(problems, eq(problems.id, markets.problemId))
    .where(eq(orders.id, id));
  if (!row) return null;
  const { order, market: m, problem: p } = row;
  return {
    id: order.id,
    url: pageUrl(tradePath(order.id)),
    market: {
      id: m.id,
      slug: m.slug,
      title: marketQuestion(m.kind, p.title, m),
      url: pageUrl(marketPath(p, m.slug)),
    },
    outcome: row.label as 'yes' | 'no',
    sharesMicro: order.sharesMicro,
    costMicro: order.costMicro,
    priceBefore: order.priceBefore,
    priceAfter: order.priceAfter,
    createdAt: order.createdAt,
  };
}

export type TradeView = NonNullable<Awaited<ReturnType<typeof findTrade>>>;

// ---------------------------------------------------------------------------
// the authenticated account
// ---------------------------------------------------------------------------

/**
 * A trader's public profile, by handle: who they are, never their balance or
 * exact holdings (comments show those coarsened, `lib/stake.ts`). `null` for
 * no such account and for the house's own accounts (treasury, market makers).
 */
/**
 * Someone's public profile, or null when there is no such account, it is a
 * house account, or it has done nothing public. Only an account that has
 * commented, opened a market or a challenge, or submitted a proof has one, all
 * of which show its handle anyway: handles come from real names, so a profile
 * for every account would tell anyone whether a named person has signed up
 * (the review of #24).
 */
export async function findProfile(handle: string, database: Db = getDb()) {
  const did = (table: AnyTable, account: AnyColumn) =>
    sql`exists (select 1 from ${table} where ${account} = ${accounts.id})`;
  const [a] = await database
    .select()
    .from(accounts)
    .where(
      and(
        eq(accounts.handle, handle),
        eq(accounts.isHouse, false),
        or(
          did(comments, comments.accountId),
          did(markets, markets.createdBy),
          did(challenges, challenges.createdBy),
          did(submissions, submissions.accountId),
        ),
      ),
    );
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
    banned: a.bannedAt !== null,
    commentCount: counts.comments,
    submissionCount: counts.submissions,
    // The day it joined, not the moment (the review of #24).
    createdAt: new Date(`${a.createdAt.toISOString().slice(0, 10)}T00:00:00.000Z`),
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
 * `costBasisMicro` is what the shares held cost, by the average-cost method
 * (`lib/cost-basis.ts`), replayed from the account's own orders.
 */
export async function accountPositions(accountId: string, database: Db = getDb()) {
  const held = await database
    .select({
      position: positions,
      outcome: outcomes,
      market: markets,
      problemNumber: problems.number,
      problemSlug: problems.slug,
      problemTitle: problems.title,
    })
    .from(positions)
    .innerJoin(outcomes, eq(outcomes.id, positions.outcomeId))
    .innerJoin(markets, eq(markets.id, outcomes.marketId))
    .innerJoin(problems, eq(problems.id, markets.problemId))
    .where(and(eq(positions.accountId, accountId), gt(positions.sharesMicro, 0n)))
    .orderBy(desc(markets.createdAt));
  if (held.length === 0) return [];
  const fills = await database
    .select({ outcomeId: orders.outcomeId, sharesMicro: orders.sharesMicro, costMicro: orders.costMicro })
    .from(orders)
    .where(
      and(
        eq(orders.accountId, accountId),
        inArray(
          orders.outcomeId,
          held.map((h) => h.outcome.id),
        ),
      ),
    )
    .orderBy(asc(orders.createdAt), asc(orders.id));
  const boards = await database
    .select()
    .from(outcomes)
    .where(
      inArray(
        outcomes.marketId,
        held.map((h) => h.market.id),
      ),
    );
  return held.map(({ position, outcome, market, problemNumber, problemSlug, problemTitle }) => {
    const board = boards.filter((o) => o.marketId === market.id).sort((a, b) => a.ordinal - b.ordinal);
    const q = board.map((o) => microToFloat(o.sharesMicro));
    const price = prices(q, market.b)[outcome.ordinal];
    const shares = microToFloat(position.sharesMicro);
    return {
      marketId: market.id,
      marketSlug: market.slug,
      marketLabel: marketLabel(market.kind, market),
      problemId: market.problemId,
      problemNumber,
      problemSlug,
      problemTitle,
      marketStatus: marketPhase(market),
      dueAt: market.dueAt,
      outcome: outcome.label,
      sharesMicro: position.sharesMicro,
      costBasisMicro: costBasis(fills.filter((f) => f.outcomeId === outcome.id)).basisMicro,
      price,
      markMicro: BigInt(Math.floor(shares * price)),
      saleValueMicro:
        marketPhase(market) === 'open' ? -costToMicro(costToTrade(q, outcome.ordinal, -shares, market.b)) : null,
    };
  });
}

type PublicProblem = { id: string; number: number; slug: string; title: string; url: string };

/** A group of a profile's positions: one problem, and the holdings in its markets, the soonest due first. */
export interface ProfilePositionGroup<T> {
  problem: PublicProblem;
  positions: T[];
}

/** A position in a market still trading or waiting for its verdict, on a profile. */
export interface ProfileOpenPosition {
  marketId: string;
  marketSlug: string;
  marketLabel: string;
  url: string;
  marketStatus: 'open' | 'closed';
  dueAt: Date;
  outcome: string;
  sharesMicro: bigint;
  price: number;
  markMicro: bigint;
}

/** What an account held in a resolved market when it resolved, and whether it won. */
export interface ProfileResolvedPosition {
  marketId: string;
  marketSlug: string;
  marketLabel: string;
  url: string;
  dueAt: Date;
  resolvedAt: Date;
  outcome: string;
  sharesMicro: bigint;
  result: 'won' | 'lost';
  /** 1 per winning share; 0 when lost. */
  payoutMicro: bigint;
}

function groupByProblem<T>(rows: { problem: PublicProblem; position: T }[]): ProfilePositionGroup<T>[] {
  const groups = new Map<string, ProfilePositionGroup<T>>();
  for (const { problem, position } of rows) {
    const group = groups.get(problem.id) ?? { problem, positions: [] };
    group.positions.push(position);
    groups.set(problem.id, group);
  }
  return [...groups.values()];
}

const publicProblem = (id: string, number: number, slug: string, title: string): PublicProblem => ({
  id,
  number,
  slug,
  title,
  url: pageUrl(problemPath({ number, slug })),
});

/**
 * Someone's positions, for their public profile (issue #47): exact shares in
 * every market, grouped by problem, people and agents alike. `open` holds
 * markets still trading or waiting for a verdict, the problem with the
 * soonest due market first; `resolved` what they held in each resolved market
 * when it resolved (the engine zeroes positions then, so it is summed from
 * their orders) and whether it won, the latest resolved first. No cost basis,
 * sale value or balance: those stay the account's own (`/me/positions`).
 */
export async function profilePositions(
  accountId: string,
  database: Db = getDb(),
): Promise<{
  open: ProfilePositionGroup<ProfileOpenPosition>[];
  resolved: ProfilePositionGroup<ProfileResolvedPosition>[];
}> {
  const held = (await accountPositions(accountId, database))
    .filter((p) => p.marketStatus !== 'resolved')
    .sort((a, b) => a.dueAt.getTime() - b.dueAt.getTime() || a.marketId.localeCompare(b.marketId));
  const open = groupByProblem(
    held.map((p) => ({
      problem: publicProblem(p.problemId, p.problemNumber, p.problemSlug, p.problemTitle),
      position: {
        marketId: p.marketId,
        marketSlug: p.marketSlug,
        marketLabel: p.marketLabel,
        url: pageUrl(marketPath({ number: p.problemNumber, slug: p.problemSlug }, p.marketSlug)),
        marketStatus: p.marketStatus as 'open' | 'closed',
        dueAt: p.dueAt,
        outcome: p.outcome,
        sharesMicro: p.sharesMicro,
        price: p.price,
        markMicro: p.markMicro,
      },
    })),
  );

  const shares = sql<string>`sum(${orders.sharesMicro})`;
  const rows = await database
    .select({
      market: markets,
      outcomeId: outcomes.id,
      outcome: outcomes.label,
      problemNumber: problems.number,
      problemSlug: problems.slug,
      problemTitle: problems.title,
      shares,
    })
    .from(orders)
    .innerJoin(markets, eq(markets.id, orders.marketId))
    .innerJoin(outcomes, eq(outcomes.id, orders.outcomeId))
    .innerJoin(problems, eq(problems.id, markets.problemId))
    .where(and(eq(orders.accountId, accountId), eq(markets.status, 'resolved')))
    .groupBy(markets.id, outcomes.id, problems.id)
    .having(sql`${shares} > 0`)
    .orderBy(desc(markets.resolvedAt), asc(markets.dueAt), asc(markets.id), asc(outcomes.label));
  const resolved = groupByProblem(
    rows.map((r) => {
      const won = r.outcomeId === r.market.resolvedOutcomeId;
      const sharesMicro = BigInt(r.shares);
      return {
        problem: publicProblem(r.market.problemId, r.problemNumber, r.problemSlug, r.problemTitle),
        position: {
          marketId: r.market.id,
          marketSlug: r.market.slug,
          marketLabel: marketLabel(r.market.kind, r.market),
          url: pageUrl(marketPath({ number: r.problemNumber, slug: r.problemSlug }, r.market.slug)),
          dueAt: r.market.dueAt,
          resolvedAt: r.market.resolvedAt ?? r.market.dueAt,
          outcome: r.outcome,
          sharesMicro,
          result: won ? ('won' as const) : ('lost' as const),
          payoutMicro: won ? sharesMicro : 0n,
        },
      };
    }),
  );
  return { open, resolved };
}

/** A holding as a "My positions" row shows it: the market, named by its label as comments do, the outcome and how many shares. */
export interface HeldShares {
  marketId: string;
  marketSlug: string;
  /** The market's shorthand among its problem's markets: "by 26 Nov 2027". */
  market: string;
  outcome: 'yes' | 'no';
  sharesMicro: bigint;
}

/**
 * What an account holds on each of `problemIds`, by problem, in the markets
 * that `status` lets through (as the list's filter does): the next deadline
 * first, as a grouped list picks its row's market (open, then past due, then
 * resolved), and each market's outcomes in order; problems with nothing held
 * are left out. For "My positions" on the home page, one row per problem
 * (issues #48, LU-11).
 */
export async function heldShares(
  accountId: string,
  problemIds: string[],
  status: MarketStatusFilter = 'all',
  database: Db = getDb(),
): Promise<Map<string, HeldShares[]>> {
  const out = new Map<string, HeldShares[]>();
  if (problemIds.length === 0) return out;
  const tier = sql`case when ${markets.status} = 'resolved' then 2 when ${markets.dueAt} > now() then 0 else 1 end`;
  const rows = await database
    .select({
      problemId: markets.problemId,
      market: { id: markets.id, slug: markets.slug, kind: markets.kind, dueAt: markets.dueAt },
      label: outcomes.label,
      sharesMicro: positions.sharesMicro,
    })
    .from(positions)
    .innerJoin(outcomes, eq(outcomes.id, positions.outcomeId))
    .innerJoin(markets, eq(markets.id, outcomes.marketId))
    .where(
      and(
        eq(positions.accountId, accountId),
        inArray(markets.problemId, problemIds),
        gt(positions.sharesMicro, 0n),
        phaseWhere(status),
      ),
    )
    .orderBy(tier, asc(markets.dueAt), asc(markets.id), asc(outcomes.ordinal));
  for (const r of rows) {
    const list = out.get(r.problemId) ?? [];
    list.push({
      marketId: r.market.id,
      marketSlug: r.market.slug,
      market: marketLabel(r.market.kind, r.market),
      outcome: r.label as HeldShares['outcome'],
      sharesMicro: r.sharesMicro,
    });
    out.set(r.problemId, list);
  }
  return out;
}

export async function accountOrders(accountId: string, q: { cursor?: string; limit: number }, database: Db = getDb()) {
  const rows = await database
    .select({
      order: orders,
      label: outcomes.label,
      market: markets,
      problemNumber: problems.number,
      problemSlug: problems.slug,
      problemTitle: problems.title,
      createdAtText: createdAtText(orders.createdAt),
    })
    .from(orders)
    .innerJoin(outcomes, eq(outcomes.id, orders.outcomeId))
    .innerJoin(markets, eq(markets.id, orders.marketId))
    .innerJoin(problems, eq(problems.id, markets.problemId))
    .where(and(eq(orders.accountId, accountId), before(orders, q.cursor)))
    .orderBy(desc(orders.createdAt), desc(orders.id))
    .limit(q.limit + 1);
  return page(
    rows.map((r) => ({ ...r, createdAt: r.createdAtText, id: r.order.id })),
    q.limit,
    ({ order, label, market, problemNumber, problemSlug, problemTitle }) => ({
      id: order.id,
      url: pageUrl(tradePath(order.id)),
      marketId: order.marketId,
      marketSlug: market.slug,
      marketLabel: marketLabel(market.kind, market),
      problemNumber,
      problemSlug,
      problemTitle,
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
    url: pageUrl(submissionPath(s.id)),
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
    /** Those on any (challenge, verifier) pair one of the problem's markets is on. */
    problemId?: string;
    accountId?: string;
    status?: Submission['status'];
    cursor?: string;
    limit: number;
  },
  database: Db = getDb(),
) {
  const rows = await database
    .select({
      submission: submissions,
      handle: accounts.handle,
      verifier: verifiers,
      createdAtText: createdAtText(submissions.createdAt),
    })
    .from(submissions)
    .innerJoin(accounts, eq(accounts.id, submissions.accountId))
    .innerJoin(verifiers, eq(verifiers.id, submissions.verifierId))
    .where(
      and(
        q.challengeId ? eq(submissions.challengeId, q.challengeId) : undefined,
        q.verifierId ? eq(submissions.verifierId, q.verifierId) : undefined,
        q.accountId ? eq(submissions.accountId, q.accountId) : undefined,
        q.problemId
          ? sql`exists (select 1 from ${markets} m where m.problem_id = ${q.problemId} and m.challenge_id = ${submissions.challengeId} and m.verifier_id = ${submissions.verifierId})`
          : undefined,
        q.status ? eq(submissions.status, q.status) : undefined,
        before(submissions, q.cursor),
      ),
    )
    .orderBy(desc(submissions.createdAt), desc(submissions.id))
    .limit(q.limit + 1);
  return page(
    rows.map((r) => ({ ...r, createdAt: r.createdAtText, id: r.submission.id })),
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
