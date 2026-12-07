import { blobFileUrl } from '@/lib/statement';
import { problemPrize } from '@/lib/prizes';
import { nameMatches } from '@/lib/filters';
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
  isNull,
  lte,
  not,
  or,
  sql,
  type AnyColumn,
  type SQL,
} from 'drizzle-orm';
import { getDb } from '@/db';
import { submissionMethodsOf, type SubmissionMethodPresentation } from '@/lib/contract';
import { parametersOf, valueOf, type Fields, type Values } from '@/lib/contract/parameters';
import { verifierState } from './challenges';
import {
  accounts,
  challengeLinks,
  challenges,
  follows,
  ledgerEntries,
  markets,
  orders,
  outcomes,
  positions,
  problems,
  restingOrders,
  submissions,
  tradingDays,
  transfers,
  verificationEvidence,
  verifiers,
  type Challenge,
  type Market,
  type Outcome,
  type Problem,
  type Submission,
  type Transfer,
  type Verifier,
} from '@/db/schema';
import { sourceUrl, type Verdict } from '@/lib/locators';
import { challengeSourcePath, sourceApiPath, submissionSourcePath, type SourceOf } from '@/lib/source-view';
import { marketLabel, marketQuestion, problemQuestion, type MarketKind } from '@/lib/market-kinds';
import { costBasis, withRedeems } from '@/lib/cost-basis';
import { microToFloat } from '@/lib/money';
import type { ReferenceJson } from '@/lib/reference-price';
import { tradeFeeMicro } from '@/lib/fee';
import { makerState } from './book-fade';
import { getMaker, type MarketMaker, type MakerState } from './makers';
import { getTradeFeeBps } from './settings';
import { makerHasBook, presentLimitOrder } from './limit-orders';
import { isCursorTime } from '@/lib/cursor-time';
import { marketPath, problemPath, problemSharePath, submissionPath, tradePath, userPath } from '@/lib/paths';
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
import type { Db, Executor } from './ledger';
import { listProfileLinks } from './profile-links';
import { type RankingSort, TEAM_INSTITUTION } from '@/lib/ranking';
import { coarseNearestMicro, coarseStakeMicro } from '@/lib/stake';
import { cleanVersions } from '@/lib/verifier-versions';
import { recentParticipantsJoin } from './participants';
import { TRENDING_DAY_HOURS, trendingHours, trendingJoin } from './trending';
import { pageUrl } from './site';
import { marketCollateralMicro, marketSponsoredCollateral, maxMarketCollateralMicro } from './engine';
import { resubmitWindows } from './verification/outcome';
import { officialAccount } from './admins';
import { presentDeprecation } from './verifier-deprecation';
import { progressOf } from './progress';
import { streakOf } from './trading-days';
import type { RunProgress } from '@/lib/run-progress';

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

/** Where the browsable copy of its repository is (#148): its page and the API's listing; null when none was kept. */
function sourcesOf(of: SourceOf, r: { id: string; sourcesSha256: string | null }) {
  return r.sourcesSha256
    ? {
        sha256: r.sourcesSha256,
        page: pageUrl(of === 'challenge' ? challengeSourcePath(r.id) : submissionSourcePath(r.id)),
        url: pageUrl(sourceApiPath(of, r.id)),
      }
    : null;
}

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
    sources: sourcesOf('challenge', c),
    sourceUrl: v.manifest.presentation?.challenge?.statement
      ? git && c.statementLocation
        ? blobFileUrl(
            git,
            c.statementLocation.path,
            c.statementLocation.startLine === undefined
              ? undefined
              : { start: c.statementLocation.startLine, end: c.statementLocation.endLine },
          )
        : null
      : linkOf(git, parametersOf(v).challenge.fields, c.params),
    // `''`: the file was read and doesn't declare the theorem (`schema.ts`).
    ...(texts === 'all' && { statement: c.statement || null }),
    createdAt: c.createdAt,
  };
}

export function presentVerifier(v: Verifier) {
  const challenge = v.manifest.presentation?.challenge;
  const docs = challenge?.rules?.docsPath;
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
    official: v.official,
    versions: cleanVersions(v.versions),
    ...(challenge && {
      challengePresentation: {
        ...challenge,
        rulesUrl: docs ? (blobFileUrl(v, docs) ?? undefined) : undefined,
      },
    }),
    deprecated: presentDeprecation(v),
    reusesArchivesOf: v.reusesArchivesOf,
    createdAt: v.createdAt,
  };
}

/** With whether it takes new markets. */
export async function presentVerifierDetail(v: Verifier, database: Db = getDb()) {
  const { state, reason } = await verifierState(v, database);
  const legacy = !v.manifest.submissionMethods;
  const submissionMethods = Object.fromEntries(
    Object.entries(submissionMethodsOf(v.manifest)).map(([id, method]) => {
      const presentation: SubmissionMethodPresentation =
        v.manifest.presentation?.submissionMethods?.[id] ??
        (method.source === 'repository'
          ? { label: 'A repository' }
          : {
              label: 'An export you built',
              ...(v.repoUrl === 'https://github.com/theproofnetwork/lean-verifier' && {
                instructions:
                  'Use make_export.py in the build image for this release to create the compressed Lean export.',
              }),
              upload: { extensions: ['.zst'], mediaTypes: ['application/zstd'] },
            });
      const docsUrl = presentation.docsPath ? (blobFileUrl(v, presentation.docsPath) ?? undefined) : undefined;
      return [id, { ...method, presentation, docsUrl, ...(legacy && { legacy: true }) }];
    }),
  );
  return { ...presentVerifier(v), state, stateReason: reason, parameters: parametersOf(v), submissionMethods };
}

/**
 * A verifier with what its page shows beside the title (#78): who registered it, how many markets are on it and
 * what they traded in all, and its other versions: the verifiers from the same folder of the same repository at
 * other commits, newest first.
 */
export async function presentVerifierPage(v: Verifier, database: Db = getDb()) {
  const [[creator], [totals], others] = await Promise.all([
    v.createdBy
      ? database
          .select({ handle: accounts.handle, official: officialAccount })
          .from(accounts)
          .where(and(eq(accounts.id, v.createdBy), eq(accounts.isHouse, false)))
      : Promise.resolve([]),
    database
      .select({
        count: sql<number>`count(*)::int`,
        volume: sql<string>`coalesce(sum(${markets.volumeMicro}), 0)::text`,
      })
      .from(markets)
      .where(eq(markets.verifierId, v.id)),
    database
      .select()
      .from(verifiers)
      .where(and(eq(verifiers.repoUrl, v.repoUrl), eq(verifiers.folder, v.folder), not(eq(verifiers.id, v.id))))
      .orderBy(desc(verifiers.createdAt), desc(verifiers.id))
      .limit(20),
  ]);
  return {
    ...(await presentVerifierDetail(v, database)),
    creator: creator
      ? { handle: creator.handle, official: creator.official, url: pageUrl(userPath(creator.handle)) }
      : null,
    marketCount: totals?.count ?? 0,
    volumeMicro: BigInt(totals?.volume ?? '0'),
    otherVersions: await Promise.all(others.map((o) => presentVerifierDetail(o, database))),
  };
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
    maxMarketCollateralMicro: maxMarketCollateralMicro(),
  };
}

// ---------------------------------------------------------------------------
// markets
// ---------------------------------------------------------------------------

/**
 * `closed`: past its due date, waiting for verdicts on the submissions made by then. Derived, not stored.
 * `voided`: ended by an admin without an outcome (issue #16). A paused market keeps its phase; `pause` says so.
 */
export function marketPhase(m: Market, now = new Date()): 'open' | 'closed' | 'resolved' | 'voided' {
  if (m.status === 'resolved') return 'resolved';
  if (m.status === 'voided') return 'voided';
  return now.getTime() >= m.dueAt.getTime() ? 'closed' : 'open';
}

/**
 * The market's reference price and what it was made of at its latest fill (issue #219, `lib/reference-price.ts`):
 * `null` once it ended, or when it has none (it has not traded since the columns were added): a page then reads the
 * maker's price, as it always did. `headline` is the reference price itself, which also sorts the lists.
 */
function referenceOf(m: Market): ReferenceJson | null {
  if (m.status !== 'open' || m.headline === null || m.realDepth === null || m.makerDepth === null) return null;
  return { price: m.headline, bid: m.bestBid, ask: m.bestAsk, realDepth: m.realDepth, makerDepth: m.makerDepth };
}

/**
 * A book market's ticker (issue #219): the best bid and ask, the spread and the mid, YES, read from the columns the
 * latest fill stored; `null` where a side is empty. Absent on a market without a book or that has not traded since.
 */
function tickerOf(m: Market): {
  bestBid?: number | null;
  bestAsk?: number | null;
  spread?: number | null;
  mid?: number | null;
} {
  if (!makerHasBook(m.maker) || referenceOf(m) === null) return {};
  const { bestBid, bestAsk } = m;
  const both = bestBid !== null && bestAsk !== null;
  return { bestBid, bestAsk, spread: both ? bestAsk - bestBid : null, mid: both ? (bestAsk + bestBid) / 2 : null };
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
  resubmitUntil: Date | null = null,
) {
  const sorted = rows.toSorted((a, b) => a.ordinal - b.ordinal);
  const maker = getMaker(m.maker);
  const ps = maker.prices(
    maker.stateOf(
      m.b,
      sorted.map((r) => r.sharesMicro),
      m.makerParams,
    ),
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
    maker: m.maker,
    hasBook: makerHasBook(m.maker),
    b: m.b,
    collateralMicro: m.collateralMicro,
    gifted: m.collateralSponsorId !== null,
    sponsoredCollateralMicro: marketSponsoredCollateral(m),
    creatorFeeShareBps: m.creatorFeeShareBps,
    ...(m.maker === 'book' ? { makerState: makerState(m) } : {}),
    ...(m.maker === 'book' && m.makerParams && m.makerParams.length <= 4_000 ? { makerParams: m.makerParams } : {}),
    outcomes: sorted.map((r, i) => ({
      id: r.id,
      label: r.label as 'yes' | 'no',
      sharesMicro: r.sharesMicro,
      price: m.status === 'resolved' ? (r.id === m.resolvedOutcomeId ? 1 : 0) : ps[i],
    })),
    reference: referenceOf(m),
    ...tickerOf(m),
    volumeMicro: m.volumeMicro,
    orderCount: m.orderCount,
    lastTradeAt: m.lastTradeAt,
    resolvedOutcome: (resolved?.label ?? null) as 'yes' | 'no' | null,
    resolvedAt: m.resolvedAt,
    solution,
    resubmitUntil,
    pause: m.pausedAt && m.pauseReason ? { since: m.pausedAt, reason: m.pauseReason } : null,
    voided: m.voidedAt && m.voidReason ? { at: m.voidedAt, reason: m.voidReason } : null,
    createdAt: m.createdAt,
  };
}

export type MarketView = ReturnType<typeof presentMarket>;

type MarketRow = { market: Market; problem: Problem; challenge: ChallengeFields; verifier: Verifier };

async function hydrate(
  rows: MarketRow[],
  database: Db,
  texts: ChallengeTexts,
  /** Their outcomes, when the caller already read them (`marketsInOrder`). */
  read?: Outcome[],
): Promise<MarketView[]> {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.market.id);
  const solutionIds = rows.map((r) => r.market.resolvedSubmissionId).filter((x): x is string => !!x);
  // Whose markets and challenges these are, among them the banned accounts (issue #80).
  const creatorIds = [
    ...new Set(rows.flatMap((r) => [r.market.createdBy, r.challenge.createdBy]).filter((x): x is string => !!x)),
  ];
  const now = new Date();
  const due = rows.filter((r) => marketPhase(r.market, now) === 'closed').map((r) => r.market.id);
  // Each read needs only the rows, so they go out together: one round trip to the database, not four.
  const [outcomeRows, solvers, bannedRows, windows] = await Promise.all([
    read ?? database.select().from(outcomes).where(inArray(outcomes.marketId, ids)),
    solutionIds.length
      ? database
          .select({ id: submissions.id, handle: accounts.handle })
          .from(submissions)
          .innerJoin(accounts, eq(accounts.id, submissions.accountId))
          .where(inArray(submissions.id, solutionIds))
      : [],
    creatorIds.length
      ? database
          .select({ id: accounts.id })
          .from(accounts)
          .where(and(inArray(accounts.id, creatorIds), isNotNull(accounts.bannedAt)))
      : [],
    resubmitWindows(due, database, now),
  ]);
  const solverBy = new Map(solvers.map((s) => [s.id, s.handle]));
  const banned = new Set(bannedRows.map((a) => a.id));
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
      windows.get(r.market.id)?.until ?? null,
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
    case 'voided':
      return eq(markets.status, 'voided');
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
    case 'param': {
      const field = sql`(${challenges.params}->>(${node.key}::text))`;
      const match = node.op === '=' ? sql`ilike` : sql`not ilike`;
      return sql`coalesce(${field} ${match} ${containsPattern(node.value)}, false)`;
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
  /** A join of its own that the value reads, on one key of the sort: the trending counts. */
  join?: SQL;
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
 * shows, the next one. Trending is the accounts that moved their position in
 * an open market lately, then by how much (`server/trending.ts`); it lists
 * only those markets, and grouped, a problem by its market that moved most.
 */
function sortKeys(sort: MarketSort, terms: string[], hours: number = TRENDING_DAY_HOURS): SortKey[] | null {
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
    case 'trending':
      // An inner join: only the markets that moved in the window (`server/trending.ts`).
      return [
        {
          value: () => sql`trending.movers`,
          direction: 'desc',
          perQuestion: 'max',
          join: trendingJoin(markets.id, hours),
        },
        { value: () => sql`trending.moved`, direction: 'desc', perQuestion: 'max' },
      ];
    // #28: from the price and the resolution, no new data. Resolved markets last for the price sorts; in a grouped
    // list a problem ranks by its market that fits best (the largest value, so the least likely negates).
    case 'uncertain':
      return [
        { value: (m) => sql`(${column('status')(m)} = 'resolved')`, direction: 'asc' },
        { value: () => sql`-abs(${YES_PERCENT} - 50)`, direction: 'desc', perQuestion: 'max' },
      ];
    case 'likely':
      return [
        { value: (m) => sql`(${column('status')(m)} = 'resolved')`, direction: 'asc' },
        { value: () => YES_PERCENT, direction: 'desc', perQuestion: 'max' },
      ];
    case 'unlikely':
      return [
        { value: (m) => sql`(${column('status')(m)} = 'resolved')`, direction: 'asc' },
        { value: () => sql`-${YES_PERCENT}`, direction: 'desc', perQuestion: 'max' },
      ];
    case 'resolved':
      return [{ value: column('resolved_at'), direction: 'desc', perQuestion: 'max' }];
    case 'volume':
      return [{ value: column('volume_micro'), direction: 'desc', perQuestion: 'sum' }];
    case 'new':
      return null;
  }
}

const ordered = (value: SQL, direction: 'asc' | 'desc') => sql`${value} ${sql.raw(direction)} nulls last`;

// A ranked list's order changes as trades and comments arrive, so a keyset
// cursor over it would skip or repeat rows just as an offset does: it pages by offset.
export const encodeOffset = (n: number) => Buffer.from(`+${n}`).toString('base64url');
export function decodeOffset(cursor: string | undefined): number {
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
  /** Filters in `q` whose value couldn't be read, searched as text instead, one line each (#275). */
  asText: string[];
}

export async function listMarkets(q: MarketListFilter, database: Db = getDb()): Promise<MarketPage> {
  const parsed = q.q ? parseSearch(q.q) : null;
  const ignored = parsed?.errors ?? [];
  const asText = parsed?.asText.map((a) => a.line) ?? [];
  const terms = rankTerms(parsed?.node ?? null);
  const ranked = await rankedSearchPage(q, parsed?.node ?? null, database);
  if (ranked) return { ...ranked, ignored, asText };
  const sort = q.sort ?? (terms.length > 0 ? 'relevance' : 'new');
  // Trending's window is decided first, alone: the day's trades, and the week's only when the day had too few.
  const keys = sortKeys(sort, terms, sort === 'trending' ? await trendingHours(database) : undefined);
  if (q.grouped)
    return { ...(await groupedPage(q, keys, database)), ignored, asText, semantic: false, searchMode: 'keyword' };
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
      asText,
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
    asText,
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
): Promise<Omit<MarketPage, 'ignored' | 'asText'> | null> {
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
  // The outcomes need only the ids, so they are read alongside the rows rather than after them.
  const [rows, outcomeRows] = await Promise.all([
    marketQuery(database, texts).where(inArray(markets.id, ids)),
    database.select().from(outcomes).where(inArray(outcomes.marketId, ids)),
  ]);
  const byId = new Map(rows.map((r) => [r.market.id, r]));
  return hydrate(
    ids.flatMap((id) => byId.get(id) ?? []),
    database,
    texts,
    outcomeRows,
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
  const tier = sql`case when ${markets.status} <> 'open' then 2 when ${markets.dueAt} > now() then 0 else 1 end`;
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
  const more = result.rows.length > q.limit;
  const last = result.rows[q.limit - 1];
  // The last row's time to the microsecond, read for it alone: formatting every row before the limit costs a third.
  // Read alongside the page's rows, which it doesn't wait on.
  const [items, at] = await Promise.all([
    marketsInOrder(ids, q.summary ? 'none' : 'description', database),
    more && last && !keys ? createdAtOf(last.id, database) : undefined,
  ]);
  if (!more || !last) return { items, nextCursor: null };
  if (keys) return { items, nextCursor: encodeOffset(offset + q.limit) };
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
 * recently active sorts), to its problem's recent participants only for
 * that sort, and to its trending counts only for that one. A join the
 * planner can't drop costs a fifth of a long list's time.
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
  const joined = reads('participants') ? sql`${from} ${recentParticipantsJoin(markets.problemId)}` : from;
  const own = (keys ?? []).flatMap((k) => (k.join ? [k.join] : []));
  return own.length > 0 ? sql`${joined} ${sql.join(own, sql` `)}` : joined;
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
  // The counts don't wait on the markets: both go out together.
  const [items, [counts]] = await Promise.all([
    marketQuery(database, 'description')
      .where(eq(markets.problemId, p.id))
      .orderBy(asc(markets.dueAt), asc(markets.id))
      .then((rows) => hydrate(rows, database, 'description')),
    database
      .select({
        followers: sql<number>`(select count(*)::int from ${follows} where ${follows.problemId} = ${p.id})`,
        traders: sql<number>`(select count(distinct o.account_id)::int from ${orders} o join ${markets} m on m.id = o.market_id where m.problem_id = ${p.id})`,
        creator: sql<string | null>`(select handle from ${accounts} where id = ${p.createdBy} and not is_house)`,
        creatorOfficial: sql<boolean>`coalesce((select is_platform or is_admin from ${accounts} where id = ${p.createdBy}), false)`,
      })
      .from(sql`(select 1) one`),
  ]);
  return {
    id: p.id,
    number: p.number,
    slug: p.slug,
    url: pageUrl(problemPath(p)),
    shareUrl: pageUrl(problemSharePath(p)),
    title: p.title,
    description: p.description,
    prize: p.prize ?? problemPrize(items.filter((m) => m.verifier.official).map((m) => m.challenge)),
    tags: p.tags,
    createdBy: p.createdBy,
    question: problemQuestion(
      p.title,
      items.map((m) => m.kind as MarketKind),
    ),
    markets: items,
    followerCount: counts.followers,
    traderCount: counts.traders,
    creator: counts.creator
      ? { handle: counts.creator, official: counts.creatorOfficial, url: pageUrl(userPath(counts.creator)) }
      : null,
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

/**
 * The tags that can still be chosen under a list's filter, each with how many problems it would leave (#336): the
 * home page's Tag list once tags are chosen as "and". It is counted under the filter the list reads (`marketWhere`:
 * the status and the search with its words and the chosen tags, which it holds as `tag:` terms), by problems, so the
 * count is the number of problems the list shows after this tag is added, and a tag that no problem of the list has is
 * not here. One query: the problems with a market that matches, then their tags.
 *
 * With words in the search, the problems counted are those whose challenges contain them (the full-text index): what
 * the list shows when it reads by keyword, and what `countMarkets` counts. When the list ranks by meaning
 * (`SEARCH_DEFAULT_MODE`) it shows the best matches of an index with no fixed set, which can't be counted before the
 * click; the count is then the keyword one.
 */
export async function listTagFacets(
  q: Pick<MarketListFilter, 'status' | 'q'>,
  opts: { limit: number },
  database: Db = getDb(),
): Promise<{ tag: string; problems: number }[]> {
  const result = await database.execute<{ tag: string; problems: number }>(sql`
    select t.tag, count(*)::int as problems
    from ${problems} p cross join lateral unnest(p.tags) as t(tag)
    where p.id in (select ${markets.problemId} from ${marketsFrom(q)} where ${marketWhere(q) ?? sql`true`})
    group by t.tag
    order by problems desc, t.tag
    limit ${opts.limit}`);
  return result.rows;
}

/**
 * Whether a fill is an agent's (#262): sent with an API key, or by an agent's own account. Says nothing about whose
 * it is: the tape stays anonymous.
 */
const agentFill = sql<boolean>`(${orders.via} is not distinct from 'api'
  or exists (select 1 from ${accounts} fa where fa.id = ${orders.accountId} and fa.is_bot))`;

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
    .select({ order: orders, label: outcomes.label, agent: agentFill, createdAtText: createdAtText(orders.createdAt) })
    .from(orders)
    .innerJoin(outcomes, eq(outcomes.id, orders.outcomeId))
    .where(
      and(
        eq(orders.marketId, marketId),
        // A resting order's side of a fill is a row of its own, which the tape leaves out (issue #219).
        isNull(orders.restingOrderId),
        c
          ? sql`(${orders.createdAt}, ${orders.id}) ${sql.raw(newestFirst ? '<' : '>')} (${c.createdAt}::timestamptz, ${c.id}::uuid)`
          : undefined,
      ),
    )
    .orderBy(dir(orders.createdAt), dir(orders.id))
    .limit(q.limit + 1);
  const more = rows.length > q.limit;
  const items = rows.slice(0, q.limit).map(({ order, label, agent }) => ({
    id: order.id,
    url: pageUrl(tradePath(order.id)),
    outcome: label,
    agent,
    sharesMicro: order.sharesMicro,
    costMicro: order.costMicro,
    priceBefore: order.priceBefore,
    priceAfter: order.priceAfter,
    referencePrice: order.referencePrice,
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
    .select({ order: orders, label: outcomes.label, agent: agentFill, market: markets, problem: problems })
    .from(orders)
    .innerJoin(outcomes, eq(outcomes.id, orders.outcomeId))
    .innerJoin(markets, eq(markets.id, orders.marketId))
    .innerJoin(problems, eq(problems.id, markets.problemId))
    .where(and(eq(orders.id, id), isNull(orders.restingOrderId)));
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
    agent: row.agent,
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
 * Someone's public profile, or null when there is no such account or it is a house account. Every other account has
 * one, as every account is on the ranking (#262), whether or not it has done anything public yet.
 */
export async function findProfile(handle: string, reader: SubmissionReader, database: Db = getDb()) {
  const [a] = await database
    .select()
    .from(accounts)
    .where(and(eq(accounts.handle, handle), eq(accounts.isHouse, false)));
  if (!a) return null;
  const countsQuery = database
    .select({
      // Not those an admin removed (#314), which their list leaves out too.
      comments: sql<number>`(select count(*)::int from comments c where c.account_id = ${a.id} and c.removed_at is null)`,
      // As many as the reader may see (issue #144).
      submissions:
        reader.admin || reader.accountId === a.id
          ? sql<number>`(select count(*)::int from submissions s where s.account_id = ${a.id})`
          : sql<number>`(select count(*)::int from submissions s where s.account_id = ${a.id} and s.status = 'passed')`,
    })
    .from(sql`(select 1) one`);
  // Its links (#371) are read beside the counts, so the profile costs no extra round trip.
  const [[counts], links, tradingStreak] = await Promise.all([
    countsQuery,
    listProfileLinks(a.id, database),
    // The UTC days in a row with a qualifying fill (#223).
    streakOf(a.id, database),
  ]);
  return {
    id: a.id,
    handle: a.handle,
    displayName: a.displayName,
    isBot: a.isBot,
    official: a.isPlatform || a.isAdmin,
    banned: a.bannedAt !== null,
    // A tombstone (#360): its name is "Deleted user" and its handle `deleted-…`; what it published stays.
    deleted: a.deletedAt !== null,
    // The page shows it (#389), unless the person turned it off (#370), as the ranking does; not in the API's `Profile`.
    institution: a.showInstitution ? a.institution : null,
    commentCount: counts.comments,
    submissionCount: counts.submissions,
    // The day it joined, not the moment (the review of #24).
    createdAt: new Date(`${a.createdAt.toISOString().slice(0, 10)}T00:00:00.000Z`),
    links,
    tradingStreak,
  };
}

export type ProfileView = NonNullable<Awaited<ReturnType<typeof findProfile>>>;

/** `%` and `_` match themselves in a LIKE pattern built from what someone typed. */
function likePrefix(text: string): string {
  return `${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/**
 * Traders whose handle, or a word of whose name, starts with `q`, for picking
 * whom to send money to (issue #70). Any account but the house's (decided on
 * #97: anyone can receive), and only its handle, name, whether an agent and whether banned:
 * never an email, an institution or whether an address signed up. Handles that
 * start with it first, then names; at most `limit`.
 */
export async function searchTraders(q: string, limit: number, database: Executor = getDb()) {
  const prefix = likePrefix(q.toLowerCase());
  const handleMatch = sql`${accounts.handle} like ${prefix}`;
  const nameMatch = sql`lower(${accounts.displayName}) like ${prefix} or lower(${accounts.displayName}) like ${`% ${prefix}`}`;
  const rows = await database
    .select({
      handle: accounts.handle,
      displayName: accounts.displayName,
      isBot: accounts.isBot,
      // The platform's own account and the admins, with the official tick (#78).
      official: officialAccount,
      // Banned accounts can still receive (issue #80), so they are listed, marked.
      banned: sql<boolean>`${accounts.bannedAt} is not null`,
    })
    .from(accounts)
    // Not a deleted account (#360): a tombstone is not someone to find, and no one is left to receive from it.
    .where(and(or(handleMatch, nameMatch), eq(accounts.isHouse, false), isNull(accounts.deletedAt)))
    .orderBy(sql`(${accounts.handle} = ${q.toLowerCase()}) desc`, sql`(${handleMatch}) desc`, asc(accounts.handle))
    .limit(limit);
  return rows;
}

export function presentAccount(a: typeof accounts.$inferSelect) {
  return { id: a.id, handle: a.handle, displayName: a.displayName, isBot: a.isBot, balanceMicro: a.balanceMicro };
}

/**
 * Open positions, each with its mark (`shares × price`) and, separately, what
 * selling it all now would pay (`saleValueMicro`, slippage included). The two
 * are different numbers and stay differently named (AGENTS.md invariant 6).
 * `costBasisMicro` is what the shares held cost, by the average-cost method
 * (`lib/cost-basis.ts`), replayed from the account's own orders and the pairs they closed (#218).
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
  // Every order in these markets, not only those on a held outcome: a pair closed by an order on the other
  // outcome took shares from this one too (#218).
  const marketIds = held.map((h) => h.market.id);
  const orderRows = await database
    .select({
      outcomeId: orders.outcomeId,
      marketId: orders.marketId,
      sharesMicro: orders.sharesMicro,
      costMicro: orders.costMicro,
      feeMicro: orders.feeMicro,
      redeemedMicro: orders.redeemedMicro,
    })
    .from(orders)
    .where(and(eq(orders.accountId, accountId), inArray(orders.marketId, marketIds)))
    .orderBy(asc(orders.createdAt), asc(orders.id));
  const boards = await database.select().from(outcomes).where(inArray(outcomes.marketId, marketIds));
  // What a buy cost includes its fee (#408): the basis is what the account put in for the shares.
  const fills = withRedeems(
    orderRows.map(({ feeMicro, ...o }) => ({ ...o, costMicro: o.costMicro + feeMicro })),
    (id) => boards.filter((o) => o.marketId === id).map((o) => o.id),
  );
  const feeBps = await getTradeFeeBps(database);
  return held.map(({ position, outcome, market, problemNumber, problemSlug, problemTitle }) => {
    const board = boards.filter((o) => o.marketId === market.id).sort((a, b) => a.ordinal - b.ordinal);
    const maker = getMaker(market.maker);
    const state = maker.stateOf(
      market.b,
      board.map((o) => o.sharesMicro),
      market.makerParams,
    );
    const price = maker.prices(state)[outcome.ordinal];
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
        marketPhase(market) === 'open' ? saleValue(maker, state, outcome.ordinal, position.sharesMicro, feeBps) : null,
    };
  });
}

/**
 * An account's net worth, as the portfolio's summary counts it: cash plus what
 * its positions in open markets would sell for now (positions awaiting a
 * verdict are left out). `fundedMicro` is what it was given rather than earned:
 * its grant, transfers in and out, and adjustments; the net worth's change
 * against it is the account's return.
 */
export async function accountNetWorth(
  account: { id: string; balanceMicro: bigint | string },
  database: Db = getDb(),
): Promise<{ netWorthMicro: bigint; fundedMicro: bigint }> {
  const [held, onHold, [funded]] = await Promise.all([
    accountPositions(account.id, database),
    fundsOnHold([account.id], database),
    database
      .select({ micro: sql<string>`coalesce(sum(${ledgerEntries.deltaMicro}), 0)` })
      .from(ledgerEntries)
      .where(
        and(
          eq(ledgerEntries.accountId, account.id),
          inArray(ledgerEntries.reason, ['grant', 'transfer', 'adjustment']),
        ),
      ),
  ]);
  const sellsFor = held.reduce((s, p) => s + (p.saleValueMicro ?? 0n), 0n);
  // The cash of open limit buys is the account's too, held in the market maker's account until they fill (#219).
  const heldCash = onHold.get(account.id) ?? 0n;
  return { netWorthMicro: BigInt(account.balanceMicro) + sellsFor + heldCash, fundedMicro: BigInt(funded.micro) };
}

/** The cash held for these accounts' open limit buys (#219), by account: theirs, kept in a market maker's account. */
export async function fundsOnHold(accountIds: string[], database: Db): Promise<Map<string, bigint>> {
  if (accountIds.length === 0) return new Map();
  const rows = await database
    .select({
      accountId: restingOrders.accountId,
      micro: sql<string>`coalesce(sum(${restingOrders.escrowMicro}), 0)`,
    })
    .from(restingOrders)
    .where(and(inArray(restingOrders.accountId, accountIds), eq(restingOrders.status, 'open')))
    .groupBy(restingOrders.accountId);
  return new Map(rows.map((r) => [r.accountId, BigInt(r.micro)]));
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

  // What the account held when the market resolved: what its orders bought, less the pairs they closed (#218), which
  // took shares from both outcomes.
  const closed = sql<string>`(select coalesce(sum(r.redeemed_micro), 0) from ${orders} r
    where r.account_id = ${accountId} and r.market_id = ${markets.id})`;
  const shares = sql<string>`sum(${orders.sharesMicro}) - ${closed}`;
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
  const tier = sql`case when ${markets.status} <> 'open' then 2 when ${markets.dueAt} > now() then 0 else 1 end`;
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
      // The daily trading bonus the fill earned (#223): one trading day names the fill that made it.
      dailyBonusMicro: tradingDays.bonusMicro,
    })
    .from(orders)
    .innerJoin(outcomes, eq(outcomes.id, orders.outcomeId))
    .innerJoin(markets, eq(markets.id, orders.marketId))
    .innerJoin(problems, eq(problems.id, markets.problemId))
    .leftJoin(
      tradingDays,
      and(
        eq(tradingDays.orderId, orders.id),
        eq(tradingDays.accountId, orders.accountId),
        gt(tradingDays.bonusMicro, 0n),
      ),
    )
    .where(and(eq(orders.accountId, accountId), before(orders, q.cursor)))
    .orderBy(desc(orders.createdAt), desc(orders.id))
    .limit(q.limit + 1);
  return page(
    rows.map((r) => ({ ...r, createdAt: r.createdAtText, id: r.order.id })),
    q.limit,
    ({ order, label, market, problemNumber, problemSlug, problemTitle, dailyBonusMicro }) => ({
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
      feeMicro: order.feeMicro,
      redeemedPairsMicro: order.redeemedMicro,
      priceBefore: order.priceBefore,
      priceAfter: order.priceAfter,
      createdAt: order.createdAt,
      dailyBonusMicro: dailyBonusMicro ?? null,
    }),
  );
}

/**
 * An account's limit orders (issue #219), newest first: the ones resting now, the ones that are over, or all of them,
 * in one market or in every market. The `orders` it was filled by are in `accountOrders`.
 */
export async function accountLimitOrders(
  accountId: string,
  q: { cursor?: string; limit: number; status: 'open' | 'closed' | 'all'; marketId?: string },
  database: Db = getDb(),
) {
  const rows = await database
    .select({
      row: restingOrders,
      market: markets,
      problem: problems,
      createdAtText: createdAtText(restingOrders.createdAt),
    })
    .from(restingOrders)
    .innerJoin(markets, eq(markets.id, restingOrders.marketId))
    .innerJoin(problems, eq(problems.id, markets.problemId))
    .where(
      and(
        eq(restingOrders.accountId, accountId),
        q.status === 'open'
          ? eq(restingOrders.status, 'open')
          : q.status === 'closed'
            ? not(eq(restingOrders.status, 'open'))
            : undefined,
        q.marketId ? eq(restingOrders.marketId, q.marketId) : undefined,
        before(restingOrders, q.cursor),
      ),
    )
    .orderBy(desc(restingOrders.createdAt), desc(restingOrders.id))
    .limit(q.limit + 1);
  return page(
    rows.map((r) => ({ ...r, createdAt: r.createdAtText, id: r.row.id })),
    q.limit,
    ({ row, market, problem }) => ({
      ...presentLimitOrder(row),
      marketSlug: market.slug,
      marketLabel: marketLabel(market.kind, market),
      marketUrl: pageUrl(marketPath(problem, market.slug)),
    }),
  );
}

/**
 * What resolved markets paid the account (issue #121), the latest resolved
 * first: per market, each position it held when the market resolved (the
 * engine zeroes positions then, so they are summed from its orders, as on a
 * profile) with its payout, and collateral returned to whoever funded it.
 * `paidMicro` is the sum of the account's `settlement` ledger entries in the
 * market, so the payouts and the collateral returned add up to it exactly.
 */
export async function accountSettlements(
  accountId: string,
  q: { cursor?: string; limit: number },
  database: Db = getDb(),
) {
  // Driven from the account's own orders and markets, not from every resolved market on the site
  // (M1ngXU's review of #150): the markets it held shares in or funded.
  const mine = sql`(
    select o.market_id from ${orders} o where o.account_id = ${accountId}
    group by o.market_id, o.outcome_id
    having sum(o.shares_micro) > (select coalesce(sum(r.redeemed_micro), 0) from ${orders} r
      where r.account_id = ${accountId} and r.market_id = o.market_id)
    union
    select m.id from ${markets} m where m.created_by = ${accountId}
      and (m.collateral_sponsor_id is null or m.sponsored_collateral_micro < m.collateral_micro)
    union
    select m.id from ${markets} m where m.collateral_sponsor_id = ${accountId})`;
  const rows = await database
    .select({
      market: markets,
      problemNumber: problems.number,
      problemSlug: problems.slug,
      problemTitle: problems.title,
      paid: sql<string>`(select coalesce(sum(l.delta_micro), 0)::text from ${ledgerEntries} l
        where l.account_id = ${accountId} and l.market_id = ${markets.id} and l.reason = 'settlement')`,
    })
    .from(markets)
    .innerJoin(problems, eq(problems.id, markets.problemId))
    .where(
      and(
        eq(markets.status, 'resolved'),
        isNotNull(markets.resolvedAt),
        sql`${markets.id} in ${mine}`,
        before({ createdAt: markets.resolvedAt, id: markets.id }, q.cursor),
      ),
    )
    .orderBy(desc(markets.resolvedAt), desc(markets.id))
    .limit(q.limit + 1);
  const ids = rows.map((r) => r.market.id);
  const orderRows = ids.length
    ? await database
        .select({
          marketId: orders.marketId,
          outcomeId: orders.outcomeId,
          sharesMicro: orders.sharesMicro,
          costMicro: orders.costMicro,
          feeMicro: orders.feeMicro,
          redeemedMicro: orders.redeemedMicro,
        })
        .from(orders)
        .where(and(eq(orders.accountId, accountId), inArray(orders.marketId, ids)))
        .orderBy(asc(orders.createdAt), asc(orders.id))
    : [];
  const labels = ids.length ? await database.select().from(outcomes).where(inArray(outcomes.marketId, ids)) : [];
  // What it held at the end: its orders less the pairs they closed (#218).
  const fills = withRedeems(
    orderRows.map(({ feeMicro, ...o }) => ({ ...o, costMicro: o.costMicro + feeMicro })),
    (id) => labels.filter((o) => o.marketId === id).map((o) => o.id),
  );
  return page(
    rows.map((r) => ({ ...r, createdAt: r.market.resolvedAt!, id: r.market.id })),
    q.limit,
    ({ market, problemNumber, problemSlug, problemTitle, paid, createdAt }) => {
      const board = labels.filter((o) => o.marketId === market.id).sort((a, b) => a.ordinal - b.ordinal);
      const held = board.flatMap((o) => {
        const { sharesMicro, basisMicro } = costBasis(fills.filter((f) => f.outcomeId === o.id));
        if (sharesMicro <= 0n) return [];
        const won = o.id === market.resolvedOutcomeId;
        return [
          {
            outcome: o.label,
            sharesMicro,
            costBasisMicro: basisMicro,
            result: won ? ('won' as const) : ('lost' as const),
            payoutMicro: won ? sharesMicro : 0n,
          },
        ];
      });
      const paidMicro = BigInt(paid);
      const payouts = held.reduce((s, p) => s + p.payoutMicro, 0n);
      const sponsored = marketSponsoredCollateral(market);
      const funded =
        (market.collateralSponsorId === accountId ? sponsored : 0n) +
        (market.createdBy === accountId ? market.collateralMicro - sponsored : 0n);
      return {
        marketId: market.id,
        marketSlug: market.slug,
        marketLabel: marketLabel(market.kind, market),
        url: pageUrl(marketPath({ number: problemNumber, slug: problemSlug }, market.slug)),
        problemNumber,
        problemSlug,
        problemTitle,
        resolvedOutcome: board.find((o) => o.id === market.resolvedOutcomeId)!.label,
        resolvedAt: createdAt,
        positions: held,
        collateral: funded > 0n ? { collateralMicro: funded, returnedMicro: paidMicro - payouts } : null,
        paidMicro,
      };
    },
  );
}

// ---------------------------------------------------------------------------
// transfers (issue #70)
// ---------------------------------------------------------------------------

/**
 * A transfer as one of its two sides sees it: whether they sent or received
 * it, and the other side. The amount is always positive; `direction` says
 * which way it went.
 */
export function presentTransfer(
  t: Transfer,
  viewerId: string,
  counterparty: { handle: string; displayName: string; isBot: boolean },
) {
  return {
    id: t.id,
    direction: t.fromAccountId === viewerId ? ('sent' as const) : ('received' as const),
    counterparty: { handle: counterparty.handle, displayName: counterparty.displayName, isBot: counterparty.isBot },
    amountMicro: t.amountMicro,
    note: t.note,
    createdAt: t.createdAt,
  };
}

export type TransferView = ReturnType<typeof presentTransfer>;

/** The transfers an account sent and received, newest first: only its own, never anyone else's. */
export async function accountTransfers(
  accountId: string,
  q: { cursor?: string; limit: number },
  database: Db = getDb(),
): Promise<Page<TransferView>> {
  const other = sql`case when ${transfers.fromAccountId} = ${accountId} then ${transfers.toAccountId} else ${transfers.fromAccountId} end`;
  const rows = await database
    .select({ transfer: transfers, handle: accounts.handle, displayName: accounts.displayName, isBot: accounts.isBot })
    .from(transfers)
    .innerJoin(accounts, eq(accounts.id, other))
    .where(
      and(
        or(eq(transfers.fromAccountId, accountId), eq(transfers.toAccountId, accountId)),
        before(transfers, q.cursor),
      ),
    )
    .orderBy(desc(transfers.createdAt), desc(transfers.id))
    .limit(q.limit + 1);
  return page(
    rows.map((r) => ({ ...r, createdAt: r.transfer.createdAt, id: r.transfer.id })),
    q.limit,
    (r) => presentTransfer(r.transfer, accountId, r),
  );
}

// ---------------------------------------------------------------------------
// submissions
// ---------------------------------------------------------------------------

/**
 * Who is reading submissions: their account (null when signed out) and
 * whether they are an admin. A submission is public once it has passed;
 * until then, and after any other end (rejected, couldn't finish, stalled),
 * only its submitter and admins see it (issue #144). Otherwise anyone could
 * watch a check start and trade on it before the verdict (#130).
 */
export interface SubmissionReader {
  accountId: string | null;
  admin: boolean;
}

export const ANONYMOUS: SubmissionReader = { accountId: null, admin: false };

/** For the platform's own code and the tests: every submission. */
export const EVERY_SUBMISSION: SubmissionReader = { accountId: null, admin: true };

/** The reader behind an API principal (an admin only with the `admin` scope) or a page's viewer. */
export function readerOf(
  who: { account: { id: string }; scopes: readonly string[] } | { account: { id: string }; isAdmin: boolean } | null,
): SubmissionReader {
  if (!who) return ANONYMOUS;
  return { accountId: who.account.id, admin: 'isAdmin' in who ? who.isAdmin : who.scopes.includes('admin') };
}

/** What `reader` may see, as a condition on `submissions`; `undefined` when it sees every submission. */
function visibleSubmissions(reader: SubmissionReader): SQL | undefined {
  if (reader.admin) return undefined;
  const shown = publicSubmission();
  return reader.accountId === null ? shown : or(shown, eq(submissions.accountId, reader.accountId));
}

/**
 * A submission everyone may see: one that passed, or one a market resolved YES on. The latter is a
 * submission made in time whose code passed in someone's later submission (review of PR #119): a market's
 * solution is public, and its code is public anyway through that pass.
 */
function publicSubmission(): SQL {
  return sql`(${submissions.status} = 'passed' or exists (select 1 from ${markets} solved
    where solved.resolved_submission_id = ${submissions.id}))`;
}

/**
 * A submission as `GET /submissions/{id}` shows it, to a reader allowed to see it (`visibleSubmissions`), with the
 * progress of its run while it waits for a verdict (`progressOf`, #301).
 */
export function presentSubmission(s: Submission, handle: string, v: Verifier, progress: RunProgress | null = null) {
  return {
    id: s.id,
    url: pageUrl(submissionPath(s.id)),
    challengeId: s.challengeId,
    verifierId: s.verifierId,
    method: s.method ?? (s.exportBytes === null ? 'repository' : 'export'),
    methodLabel: s.method ? v.manifest.presentation?.submissionMethods?.[s.method]?.label : undefined,
    submitter: handle,
    locator:
      s.repoUrl !== null && s.commit !== null
        ? { git: { repoUrl: s.repoUrl, commit: s.commit }, params: s.params }
        : {
            export: { sha256: s.sha256, bytes: s.exportBytes ?? 0 },
            source: s.exportSource,
            ...(s.method && { params: s.params }),
          },
    snapshot: snapshotOf(s),
    sources: sourcesOf('submission', s),
    sourceUrl:
      s.repoUrl !== null && s.commit !== null
        ? linkOf({ repoUrl: s.repoUrl, commit: s.commit }, parametersOf(v).submission.fields, s.params)
        : null,
    status: s.status,
    reason: s.reason,
    message: s.message,
    evidenceUrl: s.evidenceUrl,
    createdAt: s.createdAt,
    countsAt: s.countsAt,
    decidedAt: s.decidedAt,
    held: s.heldAt !== null,
    progress,
  };
}

export type SubmissionView = ReturnType<typeof presentSubmission>;

/** A submission, or null when there is none or `reader` may not see it: the two look the same (issue #144). */
export async function findSubmission(
  id: string,
  reader: SubmissionReader,
  database: Db = getDb(),
): Promise<SubmissionView | null> {
  if (!UUID.test(id)) return null;
  const [row] = await database
    .select({ submission: submissions, handle: accounts.handle, verifier: verifiers })
    .from(submissions)
    .innerJoin(accounts, eq(accounts.id, submissions.accountId))
    .innerJoin(verifiers, eq(verifiers.id, submissions.verifierId))
    .where(and(eq(submissions.id, id), visibleSubmissions(reader)));
  if (!row) return null;
  const progress = await progressOf([row.submission], database);
  return presentSubmission(row.submission, row.handle, row.verifier, progress.get(row.submission.id) ?? null);
}

/**
 * The problem each submission is for (#78: a person's submissions on their portfolio): by its challenge and
 * verifier, the pair a problem's markets are on. Keyed `challengeId:verifierId`.
 */
export async function problemsOfSubmissions(
  pairs: { challengeId: string; verifierId: string }[],
  database: Db = getDb(),
): Promise<Map<string, { number: number; slug: string; title: string }>> {
  const challengeIds = [...new Set(pairs.map((p) => p.challengeId))];
  if (challengeIds.length === 0) return new Map();
  const rows = await database
    .selectDistinct({
      challengeId: markets.challengeId,
      verifierId: markets.verifierId,
      number: problems.number,
      slug: problems.slug,
      title: problems.title,
    })
    .from(markets)
    .innerJoin(problems, eq(problems.id, markets.problemId))
    .where(inArray(markets.challengeId, challengeIds));
  return new Map(
    rows.map((r) => [`${r.challengeId}:${r.verifierId}`, { number: r.number, slug: r.slug, title: r.title }]),
  );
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
  /** Only what this reader may see (issue #144); `status` filters within that. */
  reader: SubmissionReader,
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
        visibleSubmissions(reader),
        before(submissions, q.cursor),
      ),
    )
    .orderBy(desc(submissions.createdAt), desc(submissions.id))
    .limit(q.limit + 1);
  const progress = await progressOf(
    rows.slice(0, q.limit).map((r) => r.submission),
    database,
  );
  return page(
    rows.map((r) => ({ ...r, createdAt: r.createdAtText, id: r.submission.id })),
    q.limit,
    (r) => presentSubmission(r.submission, r.handle, r.verifier, progress.get(r.submission.id) ?? null),
  );
}

/** A verdict's evidence (F-005-AC6), or null before the verdict or when `reader` may not see its submission. */
export async function findEvidence(submissionId: string, reader: SubmissionReader, database: Db = getDb()) {
  const [row] = await database
    .select({ evidence: verificationEvidence, submission: submissions, challenge: challenges, verifier: verifiers })
    .from(verificationEvidence)
    .innerJoin(submissions, eq(submissions.id, verificationEvidence.submissionId))
    .innerJoin(challenges, eq(challenges.id, submissions.challengeId))
    .innerJoin(verifiers, eq(verifiers.id, submissions.verifierId))
    .where(and(eq(verificationEvidence.submissionId, submissionId), visibleSubmissions(reader)));
  if (!row) return null;
  const { evidence: e } = row;
  return {
    submissionId: e.submissionId,
    job: {
      challenge: { snapshot: snapshotOf(row.challenge), params: row.challenge.params },
      submission: {
        snapshot: snapshotOf(row.submission),
        params: row.submission.params,
        method: row.submission.method ?? (row.submission.exportBytes === null ? 'repository' : 'export'),
      },
      verifier: presentVerifier(row.verifier).locator,
    },
    verdict: e.verdict as Verdict,
    reason: e.reason,
    message: e.message,
    runs: e.runs,
    decidedAt: e.decidedAt,
  };
}

/**
 * The traders' ranking (issues #77, #262). Every account but the house's, the platform's own (@qedmarket, #299) and
 * the admins' (#335) is on it: they run the site, they don't compete. People and agents, whatever they did; there is
 * no opting out. For each:
 *
 * - `netWorth` (#268), the default order: its net worth as the navbar counts it (`accountNetWorth`): cash plus what
 *   its positions in open markets would sell for now;
 * - `realised` (#356): what it made in resolved markets, what its winning shares paid minus what its orders in them
 *   cost (sales counting as negative cost); `null` without a resolved market traded in. Unlike net worth, no price
 *   of a market still trading counts, so trading against the market maker can't raise it. What it earned (net
 *   worth minus what it was given) is `profitMicro`, not an order of its own: with everyone given the same, it only
 *   restates net worth. Its return was dropped.
 * - `winRate`: the share of resolved markets traded that made a profit;
 * - `volume`: its orders in every market, by size;
 * - `opened` (#357): the markets it opened, any status;
 * - `proofs`: submissions that passed.
 *
 * The amounts are coarsened as comment stakes are (`lib/stake.ts`, two significant figures), ROI to two significant
 * figures and the win rate to tens of percent; no count of trades or markets is published (the user, on #78).
 * `agents: false` leaves out agents' accounts. Sorted by `sort`, the most first (`order: 'asc'`, the least), ties by
 * handle; a trader without the sorted figure (no resolved market for `winRate`) comes last.
 *
 * An account's institution is shown (#262) unless the person turned `showInstitution` off (#370; there is no
 * threshold any more, #343's): then the row has `institution: null` and `institutionHidden: true`, and it isn't on
 * its institution's board. Their numbers still count in the institution's totals (`rankedInstitutions`).
 * `institution` ranks only that institution's accounts, among themselves; given several, the accounts from any of
 * them, among themselves. The viewer's own row comes too when the viewer is from one.
 */
export async function ranking(
  q: {
    limit: number;
    agents: boolean;
    /** Only this institution's board (#239), or the boards of any of these (#336): the accounts from one of them. */
    institution?: string | readonly string[];
    /**
     * Only the traders whose handle or name has every one of these words (#336). Ranks stay what they are without
     * it: a trader found is still where it ranks among everyone (on the board), not first of those found.
     */
    trader?: string;
    sort?: RankingSort;
    order?: 'asc' | 'desc';
    /**
     * The account looking (#78): its own row comes too, wherever it ranks and even when it isn't listed (an agent
     * with agents left out), marked `listed: false`, ranked where it would be without moving anyone else's rank.
     */
    viewer?: string;
  },
  database: Db = getDb(),
) {
  const sort = q.sort ?? 'netWorth';
  const boards = q.institution === undefined ? [] : typeof q.institution === 'string' ? [q.institution] : q.institution;
  const viewer = q.viewer ?? null;
  const onBoard = sql`(a.institution in (${sql.join(
    boards.map((b) => sql`${b}`),
    sql`, `,
  )}) and a.show_institution)`;
  // The team's own accounts aren't listed (#299); each still sees its own row, as the viewer.
  const listed = sql`(${q.agents ? sql`true` : sql`not a.is_bot`}
        and a.institution is distinct from ${TEAM_INSTITUTION}
        and ${boards.length === 0 ? sql`true` : onBoard})`;
  const isViewer = sql`(a.id = ${viewer} ${boards.length === 0 ? sql`` : sql`and ${onBoard}`})`;
  const result = await database.execute<{
    id: string;
    handle: string;
    display_name: string;
    is_bot: boolean;
    official: boolean;
    institution: string | null;
    institution_hidden: boolean;
    balance: string;
    funded: string;
    realised: string | null;
    win_rate: number | null;
    volume: string;
    opened: number;
    proofs: number;
    listed: boolean;
  }>(sql`
    with ranked_accounts as (
      select a.id, a.handle, a.display_name, a.is_bot, (a.is_platform or a.is_admin) as official,
        case when a.show_institution then a.institution end as institution,
        (a.institution is not null and not a.show_institution) as institution_hidden,
        a.balance_micro as balance, ${listed} as listed
      from ${accounts} a
      where not a.is_house and not a.is_platform and not a.is_admin and a.deleted_at is null and (${listed} or ${isViewer})
    ),
    funded as (
      select account_id, sum(delta_micro) as funded from ${ledgerEntries}
      where reason in ('grant', 'transfer', 'adjustment') and account_id in (select id from ranked_accounts)
      group by account_id
    ),
    per_market as (
      select o.account_id, o.market_id,
        sum(case when o.outcome_id = m.resolved_outcome_id then o.shares_micro else 0 end) - sum(o.cost_micro + o.fee_micro) as profit
      from ${orders} o join ${markets} m on m.id = o.market_id
      where m.status = 'resolved' and o.account_id in (select id from ranked_accounts)
      group by o.account_id, o.market_id
    ),
    resolved as (
      select account_id, count(*)::int as markets, count(*) filter (where profit > 0)::int as wins,
        sum(profit) as realised
      from per_market group by account_id
    ),
    activity as (
      select account_id, sum(abs(cost_micro)) as volume from ${orders}
      where account_id in (select id from ranked_accounts) group by account_id
    ),
    opened as (
      -- The markets it opened (#357): public on each market's page anyway.
      select created_by as account_id, count(*)::int as opened from ${markets}
      where created_by in (select id from ranked_accounts) group by created_by
    ),
    proofs as (
      select account_id, count(*)::int as proofs from ${submissions}
      where status = 'passed' and account_id in (select id from ranked_accounts) group by account_id
    )
    select p.id, p.handle, p.display_name, p.is_bot, p.official, p.institution, p.institution_hidden, p.listed, p.balance,
      coalesce(f.funded, 0) as funded,
      r.realised,
      case when coalesce(r.markets, 0) > 0 then r.wins::float8 / r.markets end as win_rate,
      coalesce(act.volume, 0) as volume,
      coalesce(op.opened, 0) as opened,
      coalesce(pr.proofs, 0) as proofs
    from ranked_accounts p
    left join funded f on f.account_id = p.id
    left join resolved r on r.account_id = p.id
    left join activity act on act.account_id = p.id
    left join opened op on op.account_id = p.id
    left join proofs pr on pr.account_id = p.id`);
  const held = await openPositionValues(
    result.rows.map((r) => r.id),
    database,
  );
  const rows = result.rows.map((r) => {
    const netWorth = BigInt(r.balance) + (held.get(r.id) ?? 0n);
    return {
      ...r,
      netWorth,
      // Net worth minus what it was given: no column of its own (#356), shown with net worth.
      earned: netWorth - BigInt(r.funded),
      // Only with a resolved market traded in (#356); otherwise there is nothing realised to rank.
      realised: r.realised === null ? null : BigInt(r.realised),
      volume: BigInt(r.volume),
      opened: Number(r.opened),
      proofs: Number(r.proofs),
      winRate: r.win_rate === null ? null : Number(r.win_rate),
    };
  });
  type Row = (typeof rows)[number];
  const value = (r: Row): number | bigint | null =>
    ({
      netWorth: r.netWorth,
      realised: r.realised,
      winRate: r.winRate,
      volume: r.volume,
      opened: r.opened,
      proofs: r.proofs,
    })[sort];
  const sign = q.order === 'asc' ? 1 : -1;
  rows.sort((a, b) => {
    const x = value(a);
    const y = value(b);
    if (x === null || y === null) {
      if (x !== y) return x === null ? 1 : -1;
    } else if (x !== y) return (x < y ? -1 : 1) * sign;
    return a.handle < b.handle ? -1 : a.handle > b.handle ? 1 : 0;
  });
  const out = [];
  const trader = q.trader?.trim() ?? '';
  let listedSoFar = 0;
  let found = 0;
  for (const r of rows) {
    if (r.listed) listedSoFar++;
    // Rows are ranked before they are searched, so a trader found keeps its rank.
    if (trader && !nameMatches(trader, r.handle, r.display_name)) continue;
    if (r.listed) found++;
    if (!((r.listed && found <= q.limit) || r.id === viewer)) continue;
    out.push({
      // Among the listed; an unlisted viewer where it would be, after the listed ones it ties with.
      rank: listedSoFar + (r.listed ? 0 : 1),
      listed: r.listed,
      handle: r.handle,
      displayName: r.display_name,
      isBot: r.is_bot,
      official: r.official,
      institution: r.institution,
      institutionHidden: r.institution_hidden,
      url: pageUrl(userPath(r.handle)),
      netWorthMicro: coarseNearestMicro(r.netWorth),
      profitMicro: coarseNearestMicro(r.earned),
      realisedMicro: r.realised === null ? null : coarseNearestMicro(r.realised),
      // In tens of percent: the exact share changes by one market's worth when a market resolves.
      winRate: r.winRate === null ? null : Math.round(r.winRate * 10) / 10,
      volumeMicro: coarseStakeMicro(r.volume),
      openedMarkets: r.opened,
      proofs: r.proofs,
    });
  }
  return out;
}

/**
 * What these accounts' positions in open markets would sell for now, by account: `accountPositions`'
 * `saleValueMicro`, summed, for many accounts at once, with the funds on hold for open limit buys. Positions in
 * markets awaiting a verdict count nothing, as in `accountNetWorth`.
 */
/**
 * What selling `sharesMicro` of an outcome would pay now, in micro-units: the market maker's proceeds for the whole size,
 * slippage included, less the fee of the trade at the setting now (#408).
 *
 * A maker that ends (the book at 1% and 99%, #219) takes only so many shares in one sale: the part it takes is valued
 * by its levels and the rest at 0, which is what the rest would sell for to the maker now. A view never throws for a
 * price: the navbar and the ranking read this for every account.
 */
function saleValue(
  maker: MarketMaker,
  state: MakerState,
  ordinal: number,
  sharesMicro: bigint,
  feeBps: number,
): bigint {
  try {
    const room = maker.limit ? -maker.limit(state, ordinal, 'sell').sharesMicro : sharesMicro;
    const sold = room < sharesMicro ? room : sharesMicro;
    if (sold <= 0n) return 0n;
    const { costMicro } = maker.quote(state, ordinal, -sold);
    const value = -costMicro - tradeFeeMicro(sold, costMicro, feeBps);
    return value > 0n ? value : 0n;
  } catch {
    return 0n;
  }
}

export async function openPositionValues(accountIds: string[], database: Db): Promise<Map<string, bigint>> {
  if (accountIds.length === 0) return new Map();
  // The funds on hold for open limit buys count as the account's, as in `accountNetWorth` (#219).
  const out = await fundsOnHold(accountIds, database);
  const held = await database
    .select({ accountId: positions.accountId, sharesMicro: positions.sharesMicro, outcome: outcomes, market: markets })
    .from(positions)
    .innerJoin(outcomes, eq(outcomes.id, positions.outcomeId))
    .innerJoin(markets, eq(markets.id, outcomes.marketId))
    .where(and(inArray(positions.accountId, accountIds), gt(positions.sharesMicro, 0n), eq(markets.status, 'open')));
  const open = held.filter((h) => marketPhase(h.market) === 'open');
  if (open.length === 0) return out;
  const boards = await database
    .select()
    .from(outcomes)
    .where(inArray(outcomes.marketId, [...new Set(open.map((h) => h.market.id))]));
  const feeBps = await getTradeFeeBps(database);
  const shares = new Map<string, bigint[]>();
  for (const o of boards.sort((a, b) => a.ordinal - b.ordinal)) {
    const list = shares.get(o.marketId) ?? [];
    list[o.ordinal] = o.sharesMicro;
    shares.set(o.marketId, list);
  }
  for (const h of open) {
    const maker = getMaker(h.market.maker);
    const state = maker.stateOf(h.market.b, shares.get(h.market.id)!, h.market.makerParams);
    const sale = saleValue(maker, state, h.outcome.ordinal, h.sharesMicro, feeBps);
    out.set(h.accountId, (out.get(h.accountId) ?? 0n) + sale);
  }
  return out;
}

/**
 * The institutions with a board on the ranking (#239, #262, #370): every institution an account shows, with how many
 * accounts are from it, the most first, then by name. `traders` counts all of them, those who hide their institution
 * too, as every total does: hiding takes the person off the listing, not out of the institution. One only hidden
 * accounts are from has no board and is not listed: its name would give away what they hid.
 */
export async function rankedInstitutions(database: Db = getDb()): Promise<{ name: string; traders: number }[]> {
  const result = await database.execute<{ name: string; traders: number }>(sql`
    select a.institution as name, count(*)::int as traders from ${accounts} a
    where not a.is_house and not a.is_platform and not a.is_admin and a.deleted_at is null
      and a.institution is not null
      and a.institution <> ${TEAM_INSTITUTION}
    group by a.institution
    having bool_or(a.show_institution)
    order by traders desc, name asc`);
  return result.rows.map((r) => ({ name: r.name, traders: Number(r.traders) }));
}

/** A point of a market's YES price history. */
export interface YesPoint {
  at: Date;
  yes: number;
}

/**
 * Each market's YES price history, at most `points` points from its first
 * fill to `now`: the last fill in each of `points` equal slices of that span
 * (so a sparkline of a busy market costs the same as a quiet one's), after
 * the price it opened at. A market without fills has none. For the market
 * cards (issue #77) and `GET /markets/{id}/history`.
 */
export async function priceHistories(
  marketIds: string[],
  points: number,
  now = new Date(),
  database: Db = getDb(),
): Promise<Map<string, YesPoint[]>> {
  const out = new Map<string, YesPoint[]>(marketIds.map((id) => [id, []]));
  if (marketIds.length === 0) return out;
  // The price after a fill is the market's reference price at it when it has one (issue #219), else the price the fill
  // left, as before the reference price. The price a market opened at is always the fill's own.
  const yes = (after: boolean) =>
    after
      ? sql<number>`coalesce(${orders.referencePrice}, case when ${outcomes.label} = 'yes' then ${orders.priceAfter} else 1 - ${orders.priceAfter} end)`
      : sql<number>`case when ${outcomes.label} = 'yes' then ${orders.priceBefore} else 1 - ${orders.priceBefore} end`;
  // The first fill of each market: the price it opened at, and where the span starts.
  const firstsRead = database
    .selectDistinctOn([orders.marketId], { marketId: orders.marketId, at: orders.createdAt, yes: yes(false) })
    .from(orders)
    .innerJoin(outcomes, eq(outcomes.id, orders.outcomeId))
    .where(and(inArray(orders.marketId, marketIds), isNull(orders.restingOrderId)))
    .orderBy(orders.marketId, asc(orders.createdAt), asc(orders.id));
  // A market without fills has no rows in either, so both go out together, naming every market.
  const idList = sql.join(
    marketIds.map((id) => sql`${id}`),
    sql`, `,
  );
  // The last fill in each of `points` equal slices from the market's first fill to `now`. Both scans of
  // `orders` name the markets, so each reads only their fills (`orders_market_created_idx`), never the table.
  const bucketsRead = database.execute<{ market_id: string; at: Date | string; yes: number }>(sql`
    select market_id, at, yes from (
      select o.market_id, o.created_at as at,
        coalesce(o.reference_price, case when oc.label = 'yes' then o.price_after else 1 - o.price_after end) as yes,
        row_number() over (
          partition by o.market_id,
            width_bucket(extract(epoch from o.created_at), extract(epoch from s.t0), extract(epoch from ${now.toISOString()}::timestamptz) + 1, ${points})
          order by o.created_at desc, o.id desc
        ) as rn
      from ${orders} o
      join ${outcomes} oc on oc.id = o.outcome_id
      join (select market_id, min(created_at) as t0 from ${orders} where market_id in (${idList}) and resting_order_id is null group by market_id) s
        on s.market_id = o.market_id
      where o.market_id in (${idList}) and o.resting_order_id is null and o.created_at <= ${now.toISOString()}::timestamptz
    ) x where rn = 1`);
  const [firsts, result] = await Promise.all([firstsRead, bucketsRead]);
  const rows = result.rows.map((r) => ({ marketId: r.market_id, at: new Date(r.at), yes: Number(r.yes) }));
  for (const f of firsts) out.set(f.marketId, [{ at: f.at, yes: f.yes }]);
  for (const r of rows) out.get(r.marketId)!.push({ at: r.at, yes: r.yes });
  for (const list of out.values()) list.sort((a, b) => a.at.getTime() - b.at.getTime());
  return out;
}

/**
 * Each market's YES price at `at`: the last fill's at or before it, else the
 * price it opened at (its first fill's, before it). `null` for a market
 * without fills (its price has never moved). The cards' recent change
 * (issue #77) is the price now against this a day ago.
 */
export async function pricesAt(
  marketIds: string[],
  at: Date,
  database: Db = getDb(),
): Promise<Map<string, number | null>> {
  const out = new Map<string, number | null>(marketIds.map((id) => [id, null]));
  if (marketIds.length === 0) return out;
  // The price after a fill is the market's reference price at it when it has one (issue #219), else the price the fill
  // left, as before the reference price. The price a market opened at is always the fill's own.
  const yes = (after: boolean) =>
    after
      ? sql<number>`coalesce(${orders.referencePrice}, case when ${outcomes.label} = 'yes' then ${orders.priceAfter} else 1 - ${orders.priceAfter} end)`
      : sql<number>`case when ${outcomes.label} = 'yes' then ${orders.priceBefore} else 1 - ${orders.priceBefore} end`;
  const [opened, before] = await Promise.all([
    database
      .selectDistinctOn([orders.marketId], { marketId: orders.marketId, yes: yes(false) })
      .from(orders)
      .innerJoin(outcomes, eq(outcomes.id, orders.outcomeId))
      .where(and(inArray(orders.marketId, marketIds), isNull(orders.restingOrderId)))
      .orderBy(orders.marketId, asc(orders.createdAt), asc(orders.id)),
    database
      .selectDistinctOn([orders.marketId], { marketId: orders.marketId, yes: yes(true) })
      .from(orders)
      .innerJoin(outcomes, eq(outcomes.id, orders.outcomeId))
      .where(and(inArray(orders.marketId, marketIds), isNull(orders.restingOrderId), lte(orders.createdAt, at)))
      .orderBy(orders.marketId, desc(orders.createdAt), desc(orders.id)),
  ]);
  for (const r of opened) out.set(r.marketId, r.yes);
  for (const r of before) out.set(r.marketId, r.yes);
  return out;
}

/** Every market on each of `problemIds`, the soonest due first, without challenge texts (the cards, issue #77). */
export async function marketsOfProblems(
  problemIds: string[],
  database: Db = getDb(),
): Promise<Map<string, MarketView[]>> {
  const out = new Map<string, MarketView[]>(problemIds.map((id) => [id, []]));
  if (problemIds.length === 0) return out;
  const rows = await marketQuery(database, 'none')
    .where(inArray(markets.problemId, problemIds))
    .orderBy(asc(markets.dueAt), asc(markets.id));
  for (const m of await hydrate(rows, database, 'none')) out.get(m.problem.id)!.push(m);
  return out;
}
