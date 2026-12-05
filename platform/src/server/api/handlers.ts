import { defaultSearchMode } from '@/lib/search-ranking';
import { rankedSearchBudget, searchBudget } from '../search-budget';
import { eq } from 'drizzle-orm';
import { getDb } from '@/db';
import { accounts } from '@/db/schema';
import { redeemAgentCode, requestAgentCode, issueAgentCode } from '../agent-codes';
import { answerAgentLink, pollAgentLink, startAgentLink } from '../agent-links';
import { acceptTerms, requireCurrentTerms, setDisplayName } from '../accounts';
import { requireCanTrade } from '../admins';
import { authenticate, requireAuth, requireSession, type Principal } from '../auth';
import { banAccount, findBan, liftBan } from '../bans';
import { requestDeletion } from '../deletion';
import { changeHandle, checkHandle, formerHolderOf, handleChangeState, spendHandleCheck } from '../handles';
import { listProfileLinks, setProfileLinks } from '../profile-links';
import { createInvite, findInvite, listInvites, revokeInvite, type InviteView } from '../invites';
import * as limitOrders from '../limit-orders';
import { heldEscrowMicro } from '../resting-orders';
import {
  FADE_ALLOWED,
  acceptableRule,
  getFadeSettings,
  listBookFade,
  readBookFade,
  ruleFromApi,
  setFadeSettings,
  settingInverts,
  setMarketFade,
} from '../book-fade';
import { getSettings, updateSettings } from '../settings';
import {
  getComment,
  getCommentEntry,
  listCommentFeed,
  listAccountComments,
  listComments,
  listMentions,
  listReplies,
  commentThread,
  postComment,
  react,
  removeComment,
  vote,
} from '../comments';
import { requireChecked } from '../compute/challenge';
import * as engine from '../engine';
import * as events from '../events';
import { runForMarket } from '../market-runner';
import { mailMentions } from '../mentions';
import { accountOfUnsubscribeToken } from '../unsubscribe';
import {
  blockVerifier,
  createChallenge,
  createVerifier,
  requireAuthor,
  requireReady,
  setVerifierOfficial,
} from '../challenges';
import { requestUpload } from '../exports';
import { liveVisitors } from '../live-visitors';
import { SITE_STATS_TTL_MS, siteStats } from '../site-stats';
import { requireCurrent, setDeprecated } from '../verifier-deprecation';
import { createExportSubmission, createSubmission } from '../submissions';
import { sendableMicro, sendTransfer } from '../transfers';
import { TRANSFERS_ENABLED } from '@/lib/transfer-limits';
import { abandonSubmission, retryImages, retrySubmission } from '../operators';
import * as marketAdmin from '../market-admin';
import { setFirstPassword, startOnboarding } from '../onboarding';
import { listTokens, mintToken, revokeToken } from '../tokens';
import { pageUrl } from '../site';
import { tradePath, userPath } from '@/lib/paths';
import { runningVersion } from '../version';
import { problemForecast } from '../cards';
import { marketHolders, presentHolders } from '../holders';
import * as views from '../views';
import { ApiError } from './errors';
import { parseBody, parseParam, parseQuery, respond, route, toIso, toIsoOrNull } from './http';
import { TERMS_VERSION, termsPrompt } from '@/lib/terms';
import { openApiDocument } from './openapi';
import * as S from './schemas';
import { normalizeSearch } from '@/lib/search';
import { isReservedVerifierSlug } from '@/lib/names';
import { slugify } from '@/lib/slug';
import { follow, unfollow } from '../follows';
import { setProblemTags } from '../problems';
import { normalizeTag, normalizeTags } from '@/lib/tags';
import { background } from '../runtime';
import {
  askForMarket,
  cancelPendingMarket,
  findPendingMarket,
  pendingMarketsOf,
  presentPendingMarket,
} from '../pending-markets';

/**
 * Every `/api/v1` handler. Route files under `app/api/v1` only bind these to
 * methods. The UI uses exactly these endpoints: there are no private ones.
 */

function ref(params: Record<string, string | string[]>, name = 'id'): string {
  return parseParam(params[name], S.Ref, name);
}

/** The market, with as much of its challenge's text as the response shows (`views.ChallengeTexts`): none to act on it. */
async function marketOr404(id: string, texts: views.ChallengeTexts = 'none') {
  const market = await views.findMarket(id, undefined, texts);
  if (!market) throw new ApiError(404, 'not_found', `no market ${id}`);
  return market;
}

/**
 * A problem named in a filter, by its id or slug, or by one of its markets':
 * links are recorded per problem (`server/links.ts`).
 */
async function problemOfRef(ref: string): Promise<string> {
  const problem = await views.findProblem(ref);
  if (problem) return problem.id;
  return (await marketOr404(ref)).problem.id;
}

function tagOr400(raw: string): string {
  const tag = normalizeTag(raw);
  if (tag === null) throw new ApiError(400, 'validation_error', '`tag` is not a tag: letters, digits and spaces');
  return tag;
}

async function problemOr404(id: string) {
  const problem = await views.findProblem(id);
  if (!problem) throw new ApiError(404, 'not_found', `no problem ${id}`);
  return problem;
}

function outcomeId(market: views.MarketView, label: 'yes' | 'no'): string {
  const outcome = market.outcomes.find((o) => o.label === label);
  if (!outcome) throw new ApiError(409, 'invalid_market', `market ${market.id} has no outcome ${label}`);
  return outcome.id;
}

/**
 * A write's idempotency key, from its body or its `Idempotency-Key` header. A header that is there but
 * empty, or that names another key than the body, is a client's mistake: guessing which key was meant
 * could trade, or send money, twice (issue #48).
 */
function idempotencyKeyOf(req: Request, fromBody: string | undefined): string | null {
  const raw = req.headers.get('idempotency-key');
  const header = S.IdempotencyKey.optional().safeParse(raw ?? undefined);
  if (!header.success) throw new ApiError(400, 'validation_error', 'the Idempotency-Key header is empty or invalid');
  if (fromBody !== undefined && header.data !== undefined && fromBody !== header.data) {
    throw new ApiError(400, 'validation_error', 'idempotencyKey and the Idempotency-Key header differ');
  }
  return fromBody ?? header.data ?? null;
}

// -- meta ---------------------------------------------------------------------

export const getVersion = route(async () => respond(S.Version, runningVersion()));

export const getOpenApi = route(async () => Response.json(openApiDocument()));

/**
 * The site's numbers in a period (#372). Public: no credential is read, so there is no per-account answer to cache
 * wrongly, and the answer is the same for everyone. `siteStats` keeps it a minute per isolate; the header lets a
 * client or a shared cache keep it a minute too. `liveVisitors` is the one live number (kept half a minute, `null`
 * without Umami or when it is slow or down): asked beside the counts, never in them, so neither waits for the other.
 */
export const getSiteStats = route(async (req) => {
  const q = parseQuery(req, S.SiteStatsQuery);
  const [stats, live] = await Promise.all([siteStats(q.period), liveVisitors()]);
  return respond(
    S.SiteStats,
    { ...stats, liveVisitors: live },
    {
      headers: { 'Cache-Control': `public, max-age=${SITE_STATS_TTL_MS / 1000}` },
    },
  );
});

// -- challenges and verifiers -------------------------------------------------

export const listVerifiers = route(async (req) => {
  const principal = await authenticate(req);
  return respond(S.VerifierList, await views.listVerifiers(), { principal });
});

export const getVerifier = route(async (req, params) => {
  const principal = await authenticate(req);
  const verifier = await views.findVerifier(ref(params));
  if (!verifier) throw new ApiError(404, 'not_found', 'no such verifier');
  return respond(S.VerifierPage, await views.presentVerifierPage(verifier), { principal });
});

export const postVerifier = route(async (req) => {
  const principal = await requireAuth(req, 'trade');
  const isAdmin = principal.scopes.includes('admin');
  await requireAuthor(principal.account.id, isAdmin);
  const body = await parseBody(req, S.CreateVerifierRequest);
  // Official means checked and maintained by the platform: only an admin can say so (#78's review).
  if (body.official && !isAdmin) throw new ApiError(403, 'forbidden', 'only admins mark a verifier official');
  // Reusing archives trusts what another verifier compiled (#41): an admin's choice.
  if (body.reusesArchivesOf && !isAdmin) {
    throw new ApiError(403, 'forbidden', "only admins let a verifier reuse another's archives");
  }
  // The platform's own slugs, `lean` among them, are an admin's to give (#95's review), also when made from the name.
  const slug = body.slug ?? slugify(body.name, 'verifier');
  if (!isAdmin && isReservedVerifierSlug(slug)) {
    throw new ApiError(403, 'forbidden', `the slug "${slug}" is reserved for the platform's verifiers: choose another`);
  }
  const verifier = await createVerifier({ ...body, createdBy: principal.account.id });
  return respond(S.VerifierDetail, await views.presentVerifierDetail(verifier), { status: 201, principal });
});

/** Marks a verifier official (checked and maintained by the platform), or not; admins only (issue #77). */
export const putVerifierOfficial = route(async (req, params) => {
  const principal = await requireAuth(req, 'admin');
  const body = await parseBody(req, S.OfficialVerifierRequest);
  const verifier = await views.findVerifier(ref(params));
  if (!verifier) throw new ApiError(404, 'not_found', 'no such verifier');
  const updated = await setVerifierOfficial(verifier.id, body.official, principal.account.id);
  return respond(S.VerifierDetail, await views.presentVerifierDetail(updated), { principal });
});

/** Blocks a verifier for new markets, or allows it again. */
export const putVerifierBlock = route(async (req, params) => {
  const principal = await requireAuth(req, 'admin');
  const body = await parseBody(req, S.BlockVerifierRequest);
  const verifier = await views.findVerifier(ref(params));
  if (!verifier) throw new ApiError(404, 'not_found', 'no such verifier');
  // Pauses its open markets, or resumes those its block paused (issue #16).
  await marketAdmin.setBlock({ kind: 'verifier', id: verifier.id }, body.reason, principal.account.id);
  const blocked = (await views.findVerifier(verifier.id))!;
  return respond(S.VerifierDetail, await views.presentVerifierDetail(blocked), { principal });
});

/**
 * Deprecates a verifier, or undoes it; admins only (issue #154). It then takes no new challenges and no new
 * markets, but unlike a block, its markets go on: nothing is paused.
 */
export const putVerifierDeprecation = route(async (req, params) => {
  const principal = await requireAuth(req, 'admin');
  const body = await parseBody(req, S.DeprecateVerifierRequest);
  const verifier = await views.findVerifier(ref(params));
  if (!verifier) throw new ApiError(404, 'not_found', 'no such verifier');
  if (!body.deprecated && (body.reason != null || body.successor != null)) {
    throw new ApiError(400, 'validation_error', 'reason and successor go with `deprecated: true`');
  }
  let successorId: string | null = null;
  if (body.successor != null) {
    const successor = await views.findVerifier(body.successor);
    if (!successor) throw new ApiError(404, 'not_found', `no verifier ${body.successor}`);
    successorId = successor.id;
  }
  const updated = await setDeprecated(
    verifier.id,
    body.deprecated ? { reason: body.reason ?? null, successorId } : null,
    principal.account.id,
  );
  return respond(S.VerifierDetail, await views.presentVerifierDetail(updated), { principal });
});

/** Blocks a challenge for new markets and pauses its markets, or allows it again and resumes them (issue #16). */
export const putChallengeBlock = route(async (req, params) => {
  const principal = await requireAuth(req, 'admin');
  const body = await parseBody(req, S.BlockVerifierRequest);
  const challenge = await views.findChallenge(ref(params));
  if (!challenge) throw new ApiError(404, 'not_found', 'no such challenge');
  const changed = await marketAdmin.setBlock(
    { kind: 'challenge', id: challenge.id },
    body.reason,
    principal.account.id,
  );
  return respond(
    S.ChallengeBlock,
    { challengeId: challenge.id, blockedReason: body.reason, changedMarkets: changed },
    { principal },
  );
});

/** Queues a verifier's failed image copies again (issue #109). */
export const postVerifierImagesRetry = route(async (req, params) => {
  const principal = await requireAuth(req, 'admin');
  const verifier = await views.findVerifier(ref(params));
  if (!verifier) throw new ApiError(404, 'not_found', 'no such verifier');
  await retryImages(verifier);
  return respond(S.VerifierDetail, await views.presentVerifierDetail(verifier), { principal });
});

// -- markets ------------------------------------------------------------------

export const listMarkets = route(async (req) => {
  const principal = await authenticate(req);
  const { following, held, q, creator, linksTo, linkedFrom, view, tag, ...rest } = parseQuery(req, S.MarketListQuery);
  const me = principal?.account.id;
  if ((following !== undefined || held !== undefined) && !me) {
    throw new ApiError(401, 'unauthorized', '`following` and `held` need authentication', undefined, {
      'WWW-Authenticate': 'Bearer',
    });
  }
  const mode = rest.search ?? defaultSearchMode();
  const rankedAllowed =
    !q || mode === 'keyword' || (rest.sort !== undefined && rest.sort !== 'relevance') || (await rankedSearchBudget());
  const semanticAllowed =
    rankedAllowed && q && (mode === 'embedding' || mode === 'hybrid') ? await searchBudget(req, me) : false;
  const page = await views.listMarkets({
    semanticAllowed,
    ...rest,
    q: normalizeSearch(q) ?? undefined,
    search: rankedAllowed ? mode : 'keyword',
    followedBy: following === true ? me : undefined,
    exceptFollowedBy: following === false ? me : undefined,
    heldBy: held === true ? me : undefined,
    exceptHeldBy: held === false ? me : undefined,
    createdBy: creator === undefined ? undefined : (await profileOr404(creator, principal)).id,
    linksTo: linksTo === undefined ? undefined : await problemOfRef(linksTo),
    linkedFrom: linkedFrom === undefined ? undefined : await problemOfRef(linkedFrom),
    tag: tag === undefined ? undefined : tagOr400(tag),
    summary: view === 'summary',
  });
  return respond(S.MarketList, rankedAllowed ? page : { ...page, fallbackReason: 'ranked_budget_unavailable' }, {
    principal,
  });
});

export const getMarket = route(async (req, params) => {
  const principal = await authenticate(req);
  const { view } = parseQuery(req, S.MarketQuery);
  return respond(S.Market, await marketOr404(ref(params), view === 'summary' ? 'none' : 'all'), { principal });
});

export const postMarket = route(async (req) => {
  const principal = await requireAuth(req, 'trade');
  requireCanTrade(principal.account);
  const body = await parseBody(req, S.CreateMarketRequest);
  // Before a new challenge is made for it: a collateral outside the limits (issue #386) opens nothing.
  engine.chosenCollateralMicro(body.collateralMicro);
  let challenge = body.challenge ? await views.findChallenge(body.challenge) : null;
  if (body.challenge && !challenge) throw new ApiError(404, 'not_found', `no challenge ${body.challenge}`);
  const wanted = body.verifier ?? challenge?.verifierId;
  const verifier = wanted ? await views.findVerifier(wanted) : null;
  if (!verifier)
    throw new ApiError(404, 'not_found', wanted ? `no verifier ${wanted}` : 'a new challenge needs a verifier');
  await requireReady(verifier);
  // A deprecated verifier takes no new challenges and no new markets, pending ones included (issue #154).
  await requireCurrent(getDb(), verifier.id);
  if (body.newChallenge) {
    const input = { ...body.newChallenge, verifierId: verifier.id, createdBy: principal.account.id };
    challenge = (await createChallenge(input)).challenge;
  }
  if (!challenge) throw new ApiError(400, 'validation_error', 'no challenge');
  const problem = body.problem ? await problemOr404(body.problem) : null;
  if (challenge.verifierId !== verifier.id) {
    throw new ApiError(400, 'validation_error', 'the challenge is for another verifier');
  }
  try {
    await requireChecked(challenge, verifier, principal.account.id, getDb());
  } catch (err) {
    if (!(err instanceof ApiError && err.code === 'challenge_being_checked')) throw err;
    // Kept, and opened by itself once the check passes (issue #72).
    const pending = await askForMarket({
      creatorId: principal.account.id,
      challenge,
      verifier,
      problemId: problem?.id,
      dueAt: new Date(body.dueAt),
      slug: body.slug,
      collateralMicro: body.collateralMicro,
      requireGift: body.requireGift,
    });
    return respond(S.PendingMarket, await presentPendingMarket(pending), { status: 202, principal });
  }
  const created = await engine.createMarket({
    problemId: problem?.id,
    challengeId: challenge.id,
    dueAt: new Date(body.dueAt),
    creatorId: principal.account.id,
    slug: body.slug,
    collateralMicro: body.collateralMicro,
    requireGift: body.requireGift,
  });
  return respond(S.Market, await marketOr404(created.marketId, 'all'), { status: 201, principal });
});

/** Admins only (issue #16): no trading, submissions held, no settling, until resumed. */
export const postMarketPause = route(async (req, params) => {
  const principal = await requireAuth(req, 'admin');
  const market = await marketOr404(ref(params));
  const { reason } = await parseBody(req, S.MarketActionRequest);
  await marketAdmin.pause(market.id, principal.account.id, reason);
  return respond(S.Market, await marketOr404(market.id), { principal });
});

export const postMarketResume = route(async (req, params) => {
  const principal = await requireAuth(req, 'admin');
  const market = await marketOr404(ref(params));
  const { reason } = await parseBody(req, S.MarketActionRequest);
  await marketAdmin.resume(market.id, principal.account.id, reason);
  return respond(S.Market, await marketOr404(market.id), { principal });
});

/** Admins only (issue #16): ends the market without an outcome and refunds its traders. Irreversible. */
export const postMarketVoid = route(async (req, params) => {
  const principal = await requireAuth(req, 'admin');
  const market = await marketOr404(ref(params));
  const { reason, maxShortfallMicro } = await parseBody(req, S.VoidRequest);
  const { market: _row, ...moved } = await marketAdmin.voidIt(
    market.id,
    principal.account.id,
    reason,
    undefined,
    maxShortfallMicro,
  );
  void _row;
  return respond(S.VoidResult, { ...moved, market: await marketOr404(market.id) }, { principal });
});

/** What a void would move now, for the admin to see before confirming it. Writes nothing. */
export const getMarketVoidPreview = route(async (req, params) => {
  const principal = await requireAuth(req, 'admin');
  const market = await marketOr404(ref(params));
  return respond(S.VoidPreview, await marketAdmin.previewVoid(market.id, principal.account.id), { principal });
});

export const getPendingMarket = route(async (req, params) => {
  const principal = await authenticate(req);
  const row = await findPendingMarket(parseParam(params.id, S.Id, 'id'));
  if (!row) throw new ApiError(404, 'not_found', 'no such pending market');
  return respond(S.PendingMarket, await presentPendingMarket(row), { principal });
});

/** Its creator takes it back while it is checked; once decided, it stays as it is. */
export const deletePendingMarket = route(async (req, params) => {
  const principal = await requireAuth(req, 'trade');
  const row = await cancelPendingMarket(parseParam(params.id, S.Id, 'id'), principal.account.id);
  return respond(S.PendingMarket, await presentPendingMarket(row), { principal });
});

export const getMyPendingMarkets = route(async (req) => {
  const principal = await requireAuth(req, 'read');
  const rows = await pendingMarketsOf(principal.account.id);
  return respond(
    S.PendingMarketList,
    { items: await Promise.all(rows.map((r) => presentPendingMarket(r))) },
    { principal },
  );
});

export const postQuote = route(async (req, params) => {
  const principal = await authenticate(req);
  const market = await marketOr404(ref(params));
  const body = await parseBody(req, S.TradeRequest);
  // Signed in, a sell of shares not held is refused, as the order would be (issue #48).
  const q = await engine.quote(
    market.id,
    outcomeId(market, body.outcome),
    body.sharesMicro,
    undefined,
    principal?.account.id ?? null,
  );
  return respond(S.Quote, { ...q, outcome: q.outcomeLabel }, { principal });
});

export const listMarketOrders = route(async (req, params) => {
  const principal = await authenticate(req);
  const market = await marketOr404(ref(params));
  const q = parseQuery(req, S.TapeQuery);
  return respond(S.Tape, await views.marketOrders(market.id, q), { principal });
});

export const postOrder = route(async (req, params) => {
  const principal = await requireAuth(req, 'trade');
  requireCanTrade(principal.account);
  const market = await marketOr404(ref(params));
  const body = await parseBody(req, S.OrderRequest);
  const idempotencyKey = idempotencyKeyOf(req, body.idempotencyKey);
  // Through the market runner (#363): the same engine call, in the market's queue when an operator turned that on.
  const fill = await runForMarket(
    market.id,
    engine.trade,
    principal.account.id,
    market.id,
    outcomeId(market, body.outcome),
    body.sharesMicro,
    body.maxCostMicro,
    idempotencyKey,
    undefined,
    principal.method === 'token' ? 'api' : 'web',
  );
  return respond(
    S.Fill,
    { ...fill, outcome: fill.outcomeLabel, url: pageUrl(tradePath(fill.orderId)) },
    { status: fill.replayed ? 200 : 201, principal },
  );
});

/**
 * A limit order (issue #219): what crosses the book is filled at once, the rest rests at its level. Refused on a
 * market without a book (`limit_orders_unsupported`).
 */
export const postLimitOrder = route(async (req, params) => {
  const principal = await requireAuth(req, 'trade');
  requireCanTrade(principal.account);
  const market = await marketOr404(ref(params));
  const body = await parseBody(req, S.LimitOrderRequest);
  // Through the market runner (#363), as a market order is.
  const placed = await runForMarket(market.id, limitOrders.placeLimitOrder, {
    accountId: principal.account.id,
    marketId: market.id,
    outcome: body.outcome,
    side: body.side,
    sharesMicro: body.sharesMicro,
    limitLevel: body.limitLevel,
    timeInForce: body.timeInForce,
    postOnly: body.postOnly,
    idempotencyKey: idempotencyKeyOf(req, body.idempotencyKey),
    via: principal.method === 'token' ? 'api' : 'web',
  });
  const { fill } = placed;
  return respond(
    S.LimitOrderResult,
    {
      order: placed.order,
      fill: fill && { ...fill, outcome: fill.outcomeLabel, url: pageUrl(tradePath(fill.orderId)) },
      replayed: placed.replayed,
    },
    { status: placed.replayed ? 200 : 201, principal },
  );
});

/** Takes back an open limit order of the caller's: a buy gets its escrow back. Allowed while the market is paused. */
export const deleteLimitOrder = route(async (req, params) => {
  const principal = await requireAuth(req, 'trade');
  const orderId = parseParam(params.id, S.Id, 'id');
  // The order's market is what the runner queues on (#363); an order that is not there is the engine's not_found as before.
  const marketId = await limitOrders.limitOrderMarketId(principal.account.id, orderId);
  const order = marketId
    ? await runForMarket(marketId, limitOrders.cancelLimitOrder, principal.account.id, orderId)
    : await limitOrders.cancelLimitOrder(principal.account.id, orderId);
  return respond(S.LimitOrder, order, { principal });
});

/** One limit order of the caller's, in any state; someone else's is a 404. */
export const getLimitOrder = route(async (req, params) => {
  const principal = await requireAuth(req, 'read');
  const order = await limitOrders.getLimitOrder(principal.account.id, parseParam(params.id, S.Id, 'id'));
  return respond(S.LimitOrder, order, { principal });
});

/** Cancels all of the caller's open limit orders, in one market (`market`) or in every market. */
export const deleteMyLimitOrders = route(async (req) => {
  const principal = await requireAuth(req, 'trade');
  const q = parseQuery(req, S.CancelLimitOrdersQuery);
  const market = q.market ? await marketOr404(q.market) : null;
  // One turn and one transaction for each market (#363).
  const ids: string[] = [];
  for (const id of await limitOrders.openLimitOrderMarkets(principal.account.id, market?.id ?? null)) {
    ids.push(...(await runForMarket(id, limitOrders.cancelAllInMarket, principal.account.id, id)));
  }
  return respond(S.CancelledLimitOrders, { cancelled: ids }, { principal });
});

/** The caller's limit orders, in one market or every market. */
export const getMyLimitOrders = route(async (req) => {
  const principal = await requireAuth(req, 'read');
  const q = parseQuery(req, S.MyLimitOrderQuery);
  const market = q.market ? await marketOr404(q.market) : null;
  return respond(
    S.MyLimitOrders,
    await views.accountLimitOrders(principal.account.id, { ...q, marketId: market?.id }),
    { principal },
  );
});

/** A market's depth by level, the maker's size and the others' apart, the caller's own marked. */
export const getMarketBook = route(async (req, params) => {
  const principal = await authenticate(req);
  const market = await marketOr404(ref(params));
  return respond(S.Book, await limitOrders.depthByLevel(getDb(), market.id, principal?.account.id ?? null), {
    principal,
  });
});

/** One trade, anonymous as the tape is: what its page shows. */
export const getTrade = route(async (req, params) => {
  const principal = await authenticate(req);
  const trade = await views.findTrade(parseParam(params.id, S.Id, 'id'));
  if (!trade) throw new ApiError(404, 'not_found', 'no such trade');
  return respond(S.Trade, trade, { principal });
});

// -- problems -------------------------------------------------------------------

/** A problem with every market on it. */
export const getProblem = route(async (req, params) => {
  const principal = await authenticate(req);
  const problem = await problemOr404(ref(params));
  return respond(S.Problem, await views.presentProblem(problem), { principal });
});

/** When a problem gets solved, by its open markets together (issue #77). */
export const getProblemForecast = route(async (req, params) => {
  const principal = await authenticate(req);
  const problem = await problemOr404(ref(params));
  return respond(S.ProblemForecast, await problemForecast(problem.id), { principal });
});

/** A market's YES price over time, sampled (issue #77). */
export const getMarketHistory = route(async (req, params) => {
  const principal = await authenticate(req);
  const market = await marketOr404(ref(params));
  const q = parseQuery(req, S.HistoryQuery);
  const history = (await views.priceHistories([market.id], q.points)).get(market.id) ?? [];
  return respond(S.PriceHistory, { items: history }, { principal });
});

/** Who holds a market, and once it is resolved what each account made in it (issue #217). */
export const getMarketHolders = route(async (req, params) => {
  const principal = await authenticate(req);
  const market = await marketOr404(ref(params));
  const q = parseQuery(req, S.HoldersQuery);
  const holders = await marketHolders(market.id);
  if (!holders) throw new ApiError(404, 'not_found', `no market ${market.id}`);
  return respond(S.MarketHolders, presentHolders(holders, q.limit), { principal });
});

export const getFollow = route(async (req, params) => {
  const principal = await requireAuth(req, 'read');
  const problem = await problemOr404(ref(params));
  const following = await views.isFollowing(principal.account.id, problem.id);
  return respond(S.FollowState, { problemId: problem.id, following }, { principal });
});

export const putFollow = route(async (req, params) => {
  const principal = await requireAuth(req, 'trade');
  const problem = await problemOr404(ref(params));
  await follow(principal.account.id, problem.id);
  return respond(S.FollowState, { problemId: problem.id, following: true }, { principal });
});

export const deleteFollow = route(async (req, params) => {
  const principal = await requireAuth(req, 'trade');
  const problem = await problemOr404(ref(params));
  await unfollow(principal.account.id, problem.id);
  return respond(S.FollowState, { problemId: problem.id, following: false }, { principal });
});

/** Replaces a problem's tags; its creator's or an admin's to change. */
export const putTags = route(async (req, params) => {
  const principal = await requireAuth(req, 'trade');
  const problem = await problemOr404(ref(params));
  if (problem.createdBy !== principal.account.id && !principal.scopes.includes('admin')) {
    throw new ApiError(403, 'forbidden', 'only the problem’s creator or an admin may change its tags');
  }
  const body = await parseBody(req, S.SetTagsRequest);
  const normalized = normalizeTags(body.tags);
  if ('error' in normalized) throw new ApiError(400, 'validation_error', normalized.error);
  const updated = await setProblemTags(problem.id, normalized.tags);
  return respond(S.TagsState, { problemId: updated.id, tags: updated.tags }, { principal });
});

/** Tags in use, the most used first. */
export const listTags = route(async (req) => {
  const principal = await authenticate(req);
  const q = parseQuery(req, S.TagListQuery);
  return respond(S.TagList, { items: await views.listTags({ open: q.open === true, limit: q.limit }) }, { principal });
});

/** Every account, by what it earned, unrealised gains included (issues #77, #262). */
export const getRanking = route(async (req) => {
  const principal = await authenticate(req);
  const q = parseQuery(req, S.RankingQuery);
  const rows = await views.ranking({
    limit: q.limit,
    agents: q.agents !== false,
    sort: q.sort,
    order: q.order,
    institution: q.institution,
  });
  // Without a viewer every row is listed: the field is the page's.
  const items = rows.map((row) => {
    const { listed, ...rest } = row;
    void listed;
    return rest;
  });
  return respond(S.Ranking, { sort: q.sort, order: q.order, institution: q.institution ?? null, items }, { principal });
});

/** The institutions with a board on the ranking: every one an account is from (#239, #262). */
export const getRankedInstitutions = route(async (req) => {
  const principal = await authenticate(req);
  return respond(S.RankedInstitutions, { items: await views.rankedInstitutions() }, { principal });
});

// -- submissions --------------------------------------------------------------

/** 201 for a new submission, 200 with the live one when the same locator was already submitted. */
export const postSubmission = route(async (req, params) => {
  const principal = await requireAuth(req, 'trade');
  const market = await marketOr404(ref(params));
  const body = await parseBody(req, S.SubmitRequest);
  const input = { marketId: market.id, accountId: principal.account.id };
  const { submission, created } =
    'export' in body.locator
      ? await createExportSubmission({ ...input, locator: body.locator })
      : await createSubmission({ ...input, locator: body.locator });
  const view = await views.findSubmission(submission.id, views.readerOf(principal));
  return respond(S.Submission, view, { status: created ? 201 : 200, principal });
});

/** Where to upload an export (issue #33), counted against the account's day. */
export const postExport = route(async (req) => {
  const principal = await requireAuth(req, 'trade');
  const body = await parseBody(req, S.ExportUploadRequest);
  return respond(S.ExportUpload, await requestUpload(principal.account.id, body), { principal });
});

/**
 * Everything submitted against a market's challenge and verifier, newest first: what decides the market,
 * also after it closes (issue #48, LD-03). Only the passed ones, except to their submitter and admins (issue #144).
 */
export const listMarketSubmissions = route(async (req, params) => {
  const principal = await authenticate(req);
  const market = await marketOr404(ref(params));
  const q = parseQuery(req, S.SubmissionListQuery);
  const page = await views.listSubmissions(
    { ...q, challengeId: market.challenge.id, verifierId: market.verifier.id },
    views.readerOf(principal),
  );
  return respond(S.SubmissionList, page, { principal });
});

/**
 * Everything submitted against any of a problem's (challenge, verifier) pairs, newest first (issue #68):
 * what decides its markets. Each counts for the markets on its pair due at or after it was made.
 * Only the passed ones, except to their submitter and admins (issue #144).
 */
export const listProblemSubmissions = route(async (req, params) => {
  const principal = await authenticate(req);
  const problem = await problemOr404(ref(params));
  const q = parseQuery(req, S.SubmissionListQuery);
  const page = await views.listSubmissions({ ...q, problemId: problem.id }, views.readerOf(principal));
  return respond(S.SubmissionList, page, { principal });
});

/** Runs a stalled submission again (issue #109). */
export const postSubmissionRetry = route(async (req, params) => {
  const principal = await requireAuth(req, 'admin');
  const { id } = await retrySubmission(submissionRef(params));
  return respond(S.Submission, await views.findSubmission(id, views.readerOf(principal)), { principal });
});

/** Gives up on a stalled submission (issue #109). */
export const postSubmissionGiveUp = route(async (req, params) => {
  const principal = await requireAuth(req, 'admin');
  const { id } = await abandonSubmission(submissionRef(params));
  return respond(S.Submission, await views.findSubmission(id, views.readerOf(principal)), { principal });
});

function submissionRef(params: Record<string, string | string[]>): string {
  const id = ref(params).toLowerCase();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)) {
    throw new ApiError(404, 'not_found', 'no such submission');
  }
  return id;
}

export const getSubmission = route(async (req, params) => {
  const principal = await authenticate(req);
  // One the reader may not see is a 404 like one that doesn't exist, not a 403 (issue #144).
  const submission = await views.findSubmission(ref(params), views.readerOf(principal));
  if (!submission) throw new ApiError(404, 'not_found', 'no such submission');
  return respond(S.Submission, submission, { principal });
});

/** A verdict's permanent evidence: the runner's result of every run (F-005-AC6). */
export const getEvidence = route(async (req, params) => {
  const principal = await authenticate(req);
  const evidence = await views.findEvidence(parseParam(params.id, S.Id, 'id'), views.readerOf(principal));
  if (!evidence) throw new ApiError(404, 'not_found', 'no evidence for this submission (yet)');
  return respond(S.Evidence, evidence, { principal });
});

// -- comments -----------------------------------------------------------------

/** A page of a problem's top-level comments, newest first, with a preview of the replies under them. */
export const getComments = route(async (req, params) => {
  const principal = await authenticate(req);
  const problem = await problemOr404(ref(params));
  const q = parseQuery(req, S.CommentListQuery);
  const page = await listComments(problem.id, { ...q, viewerAccountId: principal?.account.id ?? null });
  return respond(S.CommentList, page, { principal });
});

/** A page of a comment's direct replies, each with a preview of the replies under it. */
export const getCommentReplies = route(async (req, params) => {
  const principal = await authenticate(req);
  const commentId = parseParam(params.id, S.Id, 'id');
  const q = parseQuery(req, S.CommentRepliesQuery);
  const page = await listReplies(commentId, { ...q, viewerAccountId: principal?.account.id ?? null });
  return respond(S.CommentReplies, { replies: page.replies }, { principal });
});

/**
 * Post a comment, or a reply. A `trade`-scope action: anyone who can trade
 * may discuss, on a problem whatever its markets' states. Mentions are mailed
 * after the commit, never awaited: a mail failure must not fail the post.
 */
export const postProblemComment = route(async (req, params) => {
  const principal = await requireAuth(req, 'trade');
  const problem = await problemOr404(ref(params));
  const body = await parseBody(req, S.CommentRequest);
  const created = await postComment({
    problemId: problem.id,
    accountId: principal.account.id,
    body: body.body,
    parentId: body.parentId ?? null,
    via: principal.method === 'token' ? 'api' : 'web',
  });
  events.log('comment.posted', { accountId: principal.account.id });
  background('mentions mail', () => mailMentions(created.id));
  const view = await getComment(created.id, principal.account.id);
  return respond(S.Comment, view, { status: 201, principal });
});

/** Comments across every problem, newest first: all, an account's (`author`), or those linking to a problem (`linksTo`). */
export const getCommentFeed = route(async (req) => {
  const principal = await authenticate(req);
  const { author, linksTo, ...page } = parseQuery(req, S.CommentFeedQuery);
  const feed = await listCommentFeed({
    ...page,
    authorId: author === undefined ? undefined : (await profileOr404(author, principal)).id,
    linksTo: linksTo === undefined ? undefined : await problemOfRef(linksTo),
  });
  return respond(S.CommentFeed, feed, { principal });
});

/** One comment with the problem it is on: what a comment's page shows. */
export const getCommentById = route(async (req, params) => {
  const principal = await authenticate(req);
  const entry = await getCommentEntry(parseParam(params.id, S.Id, 'id'));
  if (!entry) throw new ApiError(404, 'not_found', 'no such comment');
  return respond(S.CommentEntry, entry, { principal });
});

/** A comment's thread: the comments it answers, the comment and a preview of its replies (issue #37). */
export const getCommentThread = route(async (req, params) => {
  const principal = await authenticate(req);
  const thread = await commentThread(parseParam(params.id, S.Id, 'id'), principal?.account.id ?? null);
  if (!thread) throw new ApiError(404, 'not_found', 'no such comment');
  return respond(S.CommentThread, thread, { principal });
});

/** React to a comment, replacing your reaction to it; a `trade`-scope action, like commenting. */
export const putReaction = route(async (req, params) => {
  const principal = await requireAuth(req, 'trade');
  const commentId = parseParam(params.id, S.Id, 'id');
  const body = await parseBody(req, S.ReactionRequest);
  const reactions = await react({ commentId, accountId: principal.account.id, emoji: body.emoji });
  return respond(S.Reactions, reactions, { principal });
});

/** Take back your reaction to a comment. Idempotent. */
export const deleteReaction = route(async (req, params) => {
  const principal = await requireAuth(req, 'trade');
  const commentId = parseParam(params.id, S.Id, 'id');
  const reactions = await react({ commentId, accountId: principal.account.id, emoji: null });
  return respond(S.Reactions, reactions, { principal });
});

/**
 * Vote on a comment (#365): up, down, or `0` to take your vote back. A `trade`-scope action with the account's
 * ordinary rate limit, like commenting and reacting; a banned account can't write. Idempotent.
 */
export const postVote = route(async (req, params) => {
  const principal = await requireAuth(req, 'trade');
  const commentId = parseParam(params.id, S.Id, 'id');
  const { value } = await parseBody(req, S.VoteRequest);
  const result = await vote({ commentId, accountId: principal.account.id, value });
  return respond(S.CommentVoteResult, result, { principal });
});

/**
 * Remove a comment (#314): admins only, with a reason for the record. A soft delete: its replies
 * keep their thread under a stub, and its body is never served again. Idempotent.
 */
export const deleteAdminComment = route(async (req, params) => {
  const principal = await requireAuth(req, 'admin');
  const commentId = parseParam(params.id, S.Id, 'id');
  const { reason } = await parseBody(req, S.RemoveCommentRequest);
  return respond(S.CommentRemoval, await removeComment({ commentId, reason, by: principal.account }), { principal });
});

// -- accounts -------------------------------------------------------------------

/**
 * A profile by handle, for a filter (`creator`, `author`): a handle the person has since changed (#360) is read as
 * their current one, so a saved link or an agent's stored filter keeps working. For the routes whose path is the handle,
 * `profileOrMoved` answers with a redirect instead.
 */
async function profileOr404(handle: string, principal: Principal | null) {
  const reader = views.readerOf(principal);
  const profile = await views.findProfile(handle, reader);
  if (profile) return profile;
  const former = await formerHolderOf(handle);
  const current = former && (await views.findProfile(former.handle, reader));
  if (current) return current;
  throw new ApiError(404, 'not_found', `no account @${handle}`);
}

/**
 * A profile by the handle in the path (`/accounts/{handle}…`). For a handle its person has since changed (#360) the
 * answer is a **307** to the same path under their current handle, query string kept, with the new handle in the
 * error's `details`: a client that follows redirects never notices, one that does not is told. 307, not 308: the
 * person may change the handle again, and once its 90 days are over somebody else may take the old one, so no client
 * or cache may remember the redirect as permanent.
 */
async function profileOrMoved(
  req: Request,
  handle: string,
  suffix: '' | '/comments' | '/positions',
  principal: Principal | null,
) {
  const profile = await views.findProfile(handle, views.readerOf(principal));
  if (profile) return profile;
  const former = await formerHolderOf(handle);
  if (former) {
    throw new ApiError(
      307,
      'handle_changed',
      `@${handle} is now @${former.handle}`,
      { handle: former.handle },
      { Location: `/api/v1/accounts/${encodeURIComponent(former.handle)}${suffix}${new URL(req.url).search}` },
    );
  }
  throw new ApiError(404, 'not_found', `no account @${handle}`);
}

/**
 * Traders whose handle or name starts with `q`, to pick whom to send money to
 * (issue #70). Signed in only, from the account's own, smaller search bucket
 * (`RateBucket`), so typing never uses up what trades and transfers need; it
 * shows a handle, a name, whether an agent and whether banned, nothing else
 * (`views.searchTraders`).
 */
export const searchAccounts = route(async (req) => {
  const principal = await requireAuth(req, 'read', { bucket: 'search' });
  const q = parseQuery(req, S.AccountSearchQuery);
  const rows = await views.searchTraders(q.q, q.limit);
  const items = rows.map((r) => ({ ...r, url: pageUrl(userPath(r.handle)) }));
  return respond(S.AccountSearch, { items }, { principal });
});

/** Someone's public profile, by handle. */
export const getProfile = route(async (req, params) => {
  const principal = await authenticate(req);
  const profile = await profileOrMoved(req, parseParam(params.handle, S.Ref, 'handle'), '', principal);
  return respond(S.Profile, profile, { principal });
});

/** The comments someone wrote, newest first. */
export const getProfileComments = route(async (req, params) => {
  const principal = await authenticate(req);
  const profile = await profileOrMoved(req, parseParam(params.handle, S.Ref, 'handle'), '/comments', principal);
  const q = parseQuery(req, S.PageQuery);
  return respond(S.AccountCommentList, await listAccountComments(profile.id, q), { principal });
});

/** Someone's exact positions, grouped by problem, open and resolved (issue #47). */
export const getProfilePositions = route(async (req, params) => {
  const principal = await authenticate(req);
  const profile = await profileOrMoved(req, parseParam(params.handle, S.Ref, 'handle'), '/positions', principal);
  return respond(S.ProfilePositions, await views.profilePositions(profile.id), { principal });
});

/** An account's ban: who banned it, when and why. Admins only. */
export const getBan = route(async (req, params) => {
  const principal = await requireAuth(req, 'admin');
  return respond(S.AccountBan, await findBan(parseParam(params.handle, S.Ref, 'handle')), { principal });
});

/** Ban an account (issue #80): from then on it can read, but not write. Admins only. */
export const postBan = route(async (req, params) => {
  const principal = await requireAuth(req, 'admin');
  const handle = parseParam(params.handle, S.Ref, 'handle');
  const body = await parseBody(req, S.BanRequest);
  return respond(S.AccountBan, await banAccount({ handle, reason: body.reason, by: principal.account }), { principal });
});

/** Lift an account's ban. Admins only; idempotent. */
export const deleteBan = route(async (req, params) => {
  const principal = await requireAuth(req, 'admin');
  const ban = await liftBan({ handle: parseParam(params.handle, S.Ref, 'handle'), by: principal.account });
  return respond(S.AccountBan, ban, { principal });
});

// -- me -----------------------------------------------------------------------

function presentTerms(account: typeof accounts.$inferSelect) {
  return {
    currentVersion: TERMS_VERSION,
    acceptedVersion: account.termsVersion,
    acceptedAt: toIsoOrNull(account.termsAcceptedAt),
    current: termsPrompt(account.termsVersion) === null,
  };
}

async function presentMe(account: typeof accounts.$inferSelect, scopes: Iterable<string>) {
  return {
    ...views.presentAccount(account),
    freeMarketCreations: account.freeMarketCreations,
    marketGiftAvailable: await engine.marketGiftAvailable(account),
    // Nothing can be sent while transfers are paused (issue #285).
    sendableMicro: TRANSFERS_ENABLED ? await sendableMicro(account) : 0n,
    availableMicro: account.balanceMicro,
    heldMicro: await heldEscrowMicro(getDb(), account.id),
    institution: account.institution,
    institutionPublic: account.institution !== null && account.showInstitution,
    mentionMailOptIn: account.mentionMailOptIn,
    marketMailOptIn: account.marketMailOptIn,
    proLayout: account.proLayout,
    showInstitution: account.showInstitution,
    scopes: [...scopes],
    terms: presentTerms(account),
    banned: account.bannedAt !== null,
    handleChange: await handleChangeState(account),
    links: await listProfileLinks(account.id),
  };
}

export const getMe = route(async (req) => {
  const principal = await requireAuth(req, 'read');
  const [account] = await getDb().select().from(accounts).where(eq(accounts.id, principal.account.id));
  return respond(S.Me, await presentMe(account, principal.scopes), { principal });
});

/** Change the caller's settings: `mentionMailOptIn`, `marketMailOptIn`, `proLayout`, `showInstitution`, the name shown for them and their `links`. */
export const patchMe = route(async (req) => {
  const principal = await requireAuth(req, 'trade');
  const body = await parseBody(req, S.UpdateMeRequest);
  const db = getDb();
  if (body.handle !== undefined && body.displayName === undefined) {
    throw new ApiError(
      400,
      'validation_error',
      '`handle` goes with the first `displayName`; later changes: POST /me/handle',
    );
  }
  if (body.displayName !== undefined) {
    await setDisplayName(principal.account, body.displayName, db, { handle: body.handle });
  }
  // The schema has checked every link already, so this one writes them all in one transaction, or none (#371).
  if (body.links !== undefined) await setProfileLinks(principal.account.id, body.links, db);
  if (body.mentionMailOptIn !== undefined) {
    await db
      .update(accounts)
      .set({ mentionMailOptIn: body.mentionMailOptIn })
      .where(eq(accounts.id, principal.account.id));
  }
  if (body.marketMailOptIn !== undefined) {
    await db
      .update(accounts)
      .set({ marketMailOptIn: body.marketMailOptIn })
      .where(eq(accounts.id, principal.account.id));
  }
  if (body.proLayout !== undefined) {
    await db.update(accounts).set({ proLayout: body.proLayout }).where(eq(accounts.id, principal.account.id));
  }
  if (body.showInstitution !== undefined) {
    await db
      .update(accounts)
      .set({ showInstitution: body.showInstitution })
      .where(eq(accounts.id, principal.account.id));
  }
  const [account] = await db.select().from(accounts).where(eq(accounts.id, principal.account.id));
  return respond(S.Me, await presentMe(account, principal.scopes), { principal });
});

/**
 * Change the caller's handle (#360): the same rules as for the first one, once in 30 days, never for the platform's
 * account or an admin's. Signed-in session only, like minting a token: a handle is the account's name in public, and
 * a leaked API key must not be able to take it away. The old handle is reserved for the account for 90 days and
 * `/u/<old>` leads to the new one.
 */
export const postMyHandle = route(async (req) => {
  const principal = await requireSession(req);
  const body = await parseBody(req, S.ChangeHandleRequest);
  const account = await changeHandle(principal.account, body.handle);
  return respond(S.Me, await presentMe(account, principal.scopes), { principal });
});

/**
 * Delete the caller's account (#360), asked for by typing its handle. It is disabled at once (every session and API key
 * ends) and becomes a tombstone after 7 days, unless the person signs in again before: see `server/deletion.ts`.
 * Signed-in session only, never an API key: a leaked key must not be able to end an account. A banned account may delete
 * itself (it publishes nothing by it); the platform's, an admin's and the house's may not.
 */
export const postMyDelete = route(async (req) => {
  const principal = await requireSession(req, { allowBanned: true });
  const body = await parseBody(req, S.DeleteAccountRequest);
  const request = await requestDeletion(principal.account, body.handle);
  return respond(S.AccountDeletion, request, { principal });
});

/**
 * Whether a handle can be chosen (#360), for the sign-up form while a person types. Public: handles are already shown
 * on the ranking and the profiles, and a handle someone just changed away from, or one the platform keeps, answers
 * `taken` like any other, so nothing is told that is not shown. Without credentials it is limited per client IP
 * (`spendHandleCheck`); signed in, from the account's own search bucket, and then the handle the account changed
 * away from is free for it, as the change itself allows.
 */
export const getHandleCheck = route(async (req, params) => {
  const principal = await authenticate(req, 'search');
  if (!principal) await spendHandleCheck(req);
  const raw = parseParam(params.handle, S.Ref, 'handle');
  return respond(S.HandleCheck, await checkHandle(raw, principal?.account.id ?? null), { principal });
});

/**
 * The unsubscribe link in a market mail (issue #94): turns that mail off for the token's account,
 * without signing in. Anonymous; the token is the authority (`server/unsubscribe.ts`). A POST, so
 * a mail scanner that opens links can't do it: the link opens `/unsubscribe`, whose button sends
 * this, and a mail client's one-click unsubscribe (RFC 8058) posts here directly. The body is ignored.
 */
export const postUnsubscribe = route(async (req) => {
  const { token } = parseQuery(req, S.UnsubscribeQuery);
  const accountId = await accountOfUnsubscribeToken(token);
  if (!accountId) throw new ApiError(400, 'invalid_code', 'this unsubscribe link is not valid');
  const [row] = await getDb()
    .update(accounts)
    .set({ marketMailOptIn: false })
    .where(eq(accounts.id, accountId))
    .returning({ id: accounts.id });
  if (!row) throw new ApiError(404, 'not_found', 'this account no longer exists');
  return respond(S.Unsubscribed, { marketMailOptIn: false }, { principal: null });
});

/**
 * Agree to the terms of use in force (`/terms`, issue #103). The version must
 * be the current one, so nobody agrees to a text they were not shown. Agreeing
 * again to the same version keeps the first time. With a session (the site's
 * banner) or a key holding `trade` (an agent, at its person's word), recorded
 * as which. An old version never blocks a key: agents agree through their
 * person. A banned account can still agree: it writes nothing anyone sees.
 */
export const postMyTerms = route(async (req) => {
  const principal = await requireAuth(req, 'trade', { allowBanned: true });
  const body = await parseBody(req, S.AcceptTermsRequest);
  requireCurrentTerms(body.version);
  const account = await acceptTerms(principal.account, {
    version: TERMS_VERSION,
    how: principal.method === 'session' ? 'banner' : 'api_key',
  });
  return respond(S.TermsAcceptance, presentTerms(account), { principal });
});

/** The comments that `@`-mention the caller, newest first: what an agent checks for what it missed. */
export const getMyMentions = route(async (req) => {
  const principal = await requireAuth(req, 'read');
  const q = parseQuery(req, S.MentionsQuery);
  return respond(S.MentionList, await listMentions(principal.account.id, q), { principal });
});

export const getMyPositions = route(async (req) => {
  const principal = await requireAuth(req, 'read');
  return respond(S.Positions, { items: await views.accountPositions(principal.account.id) }, { principal });
});

export const getMyOrders = route(async (req) => {
  const principal = await requireAuth(req, 'read');
  const q = parseQuery(req, S.PageQuery);
  return respond(S.Orders, await views.accountOrders(principal.account.id, q), { principal });
});

/** Play money to another trader (issue #70). */
export const postTransfer = route(async (req) => {
  const principal = await requireAuth(req, 'trade');
  const body = await parseBody(req, S.TransferRequest);
  const sent = await sendTransfer({
    fromAccountId: principal.account.id,
    to: body.to,
    amountMicro: body.amountMicro,
    note: body.note ?? null,
    idempotencyKey: idempotencyKeyOf(req, body.idempotencyKey),
  });
  return respond(S.SentTransfer, sent, { status: sent.replayed ? 200 : 201, principal });
});

/** The transfers you sent and received, newest first. */
export const getMyTransfers = route(async (req) => {
  const principal = await requireAuth(req, 'read');
  const q = parseQuery(req, S.PageQuery);
  return respond(S.TransferList, await views.accountTransfers(principal.account.id, q), { principal });
});

export const getMySettlements = route(async (req) => {
  const principal = await requireAuth(req, 'read');
  const q = parseQuery(req, S.PageQuery);
  return respond(S.Settlements, await views.accountSettlements(principal.account.id, q), { principal });
});

export const getMySubmissions = route(async (req) => {
  const principal = await requireAuth(req, 'read');
  const q = parseQuery(req, S.MySubmissionsQuery);
  const page = await views.listSubmissions({ ...q, accountId: principal.account.id }, views.readerOf(principal));
  return respond(S.SubmissionList, page, { principal });
});

export const getMyTokens = route(async (req) => {
  const principal = await requireAuth(req, 'read');
  const userId = principal.account.userId;
  return respond(S.TokenList, { items: userId ? await listTokens(userId) : [] }, { principal });
});

export const postMyToken = route(async (req) => {
  const principal = await requireSession(req);
  const body = await parseBody(req, S.MintTokenRequest);
  const minted = await mintToken({ account: principal.account, name: body.name, scopes: body.scopes });
  return respond(S.MintedToken, minted, { status: 201, principal });
});

export const deleteMyToken = route(async (req, params) => {
  const principal = await requireAuth(req, 'read');
  const tokenId = parseParam(params.id, S.Ref, 'id');
  const userId = principal.account.userId;
  if (!userId || !(await revokeToken(userId, tokenId))) throw new ApiError(404, 'not_found', 'no such token');
  return new Response(null, { status: 204 });
});

// -- sign-up --------------------------------------------------------------------

/** Sign up (`server/onboarding.ts`): no password, no account yet. Anonymous. */
export const postOnboarding = route(async (req) => {
  const principal = await authenticate(req);
  const body = await parseBody(req, S.OnboardingRequest);
  await startOnboarding(body);
  events.log('onboarding.started', { accountId: null });
  return respond(S.SignUpStarted, { email: body.email }, { status: 202, principal });
});

/** The first password of an account made by email sign-up. Session only. */
export const postMyPassword = route(async (req) => {
  await requireSession(req);
  const body = await parseBody(req, S.SetPasswordRequest);
  await setFirstPassword(req.headers, body.password);
  return new Response(null, { status: 204 });
});

// -- agent codes ----------------------------------------------------------------

/** An agent asks for a code to be mailed to the person it trades for (`server/agent-codes.ts`). Anonymous. */
export const postAgentCode = route(async (req) => {
  const principal = await authenticate(req);
  const body = await parseBody(req, S.AgentCodeRequest);
  await requestAgentCode(body.email);
  return respond(S.AgentCodeSent, { email: body.email }, { principal });
});

/** A signed-in person's code to give their agent: no mail. Session-only, like minting a token. */
export const postMyAgentCode = route(async (req) => {
  const principal = await requireSession(req);
  const { email, code, expiresAt } = await issueAgentCode(principal.account);
  return respond(S.AgentPromptCode, { email, code, expiresAt: toIso(expiresAt) }, { status: 201, principal });
});

/** An agent trades a code (mailed, or from the person's prompt) for a `read` + `trade` token. The code is the credential. */
export const postAgentToken = route(async (req) => {
  const principal = await authenticate(req);
  const body = await parseBody(req, S.RedeemAgentCodeRequest);
  const { accountId, ...minted } = await redeemAgentCode(body, req);
  events.log('token.minted', { accountId });
  return respond(S.AgentToken, minted, { status: 201, principal });
});

/** An agent asks for a link the person opens in their browser to sign it in (`server/agent-links.ts`). Anonymous. */
export const postAgentLink = route(async (req) => {
  const principal = await authenticate(req);
  const started = await startAgentLink(await parseBody(req, S.AgentLinkRequest), req);
  return respond(S.AgentLinkStarted, { ...started, expiresAt: toIso(started.expiresAt) }, { status: 201, principal });
});

/** The agent polls its link: 202 while the person hasn't approved it, then the token, once. */
export const postAgentLinkToken = route(async (req) => {
  const principal = await authenticate(req);
  const result = await pollAgentLink(await parseBody(req, S.AgentLinkPollRequest), req);
  if (result.status === 'pending') {
    return respond(
      S.AgentLinkPending,
      { status: 'pending', expiresAt: toIso(result.expiresAt) },
      { status: 202, principal },
    );
  }
  events.log('token.minted', { accountId: result.accountId });
  return respond(S.MintedToken, { token: result.token, record: result.record }, { status: 201, principal });
});

/** The person approves or declines an agent's sign-in link. A browser session only: it is what proves them. */
export const postAgentLinkAnswer = route(async (req) => {
  const principal = await requireSession(req);
  await answerAgentLink(await parseBody(req, S.AgentLinkAnswerRequest), principal.account);
  return new Response(null, { status: 204 });
});

// -- invites (issue #276) ------------------------------------------------------

/** An invite as `S.AdminInvite` shows it: handles, never account ids. */
export function presentInvite(invite: InviteView) {
  return {
    id: invite.id,
    email: invite.email,
    institution: invite.institution,
    state: invite.state,
    invitedBy: invite.invitedByHandle,
    createdAt: invite.createdAt,
    expiresAt: invite.expiresAt,
    usedAt: invite.usedAt,
    usedBy: invite.usedByHandle,
    revokedAt: invite.revokedAt,
  };
}

export const getInvites = route(async (req) => {
  const principal = await requireAuth(req, 'admin');
  const { state } = parseQuery(req, S.AdminInviteQuery);
  const items = await listInvites({ state });
  return respond(S.AdminInviteList, { items: items.map(presentInvite) }, { principal });
});

export const postInvite = route(async (req) => {
  const principal = await requireAuth(req, 'admin');
  const body = await parseBody(req, S.AdminInviteRequest);
  const invite = await createInvite(
    { email: body.email, institution: body.institution, expiresAt: body.expiresAt ? new Date(body.expiresAt) : null },
    principal.account.id,
  );
  return respond(S.AdminInvite, presentInvite((await findInvite(invite.id))!), { status: 201, principal });
});

// -- settings (issue #408) -----------------------------------------------------

export const getAdminSettings = route(async (req) => {
  const principal = await requireAuth(req, 'admin');
  return respond(S.AdminSettings, await getSettings(), { principal });
});

export const patchAdminSettings = route(async (req) => {
  const principal = await requireAuth(req, 'admin');
  const body = await parseBody(req, S.AdminSettingsRequest);
  return respond(S.AdminSettings, await updateSettings(body, principal.account), { principal });
});

// -- the book's reversible fade (issue #219) -------------------------------------

async function presentBookFade() {
  const list = await listBookFade();
  return { mode: list.mode, rule: list.rule, allowed: FADE_ALLOWED, items: list.items };
}

export const getAdminBookFade = route(async (req) => {
  const principal = await requireAuth(req, 'admin');
  return respond(S.AdminBookFade, await presentBookFade(), { principal });
});

export const patchAdminBookFade = route(async (req) => {
  const principal = await requireAuth(req, 'admin');
  const body = await parseBody(req, S.BookFadeSettingsRequest);
  if (body.rule && !acceptableRule(ruleFromApi(body.rule), (await getFadeSettings()).rule)) {
    throw new ApiError(400, 'validation_error', 'the rule is out of range: inPct must end below outPct');
  }
  // A setting that would invert a market's own rule (#219 money review).
  const inverted = body.rule ? await settingInverts(body.rule) : null;
  if (inverted) throw new ApiError(400, 'validation_error', inverted);
  await setFadeSettings({ mode: body.mode, rule: body.rule }, principal.account);
  return respond(S.AdminBookFade, await presentBookFade(), { principal });
});

export const getAdminBookFadeMarket = route(async (req, params) => {
  const principal = await requireAuth(req, 'admin');
  const market = await marketOr404(ref(params));
  return respond(S.AdminBookFadeMarket, await readBookFade(market.id), { principal });
});

export const patchAdminBookFadeMarket = route(async (req, params) => {
  const principal = await requireAuth(req, 'admin');
  const market = await marketOr404(ref(params));
  const body = await parseBody(req, S.BookFadeMarketRequest);
  const rule = body.rule === undefined ? undefined : body.rule === null ? null : ruleFromApi(body.rule);
  if (rule && !acceptableRule(rule, (await getFadeSettings()).rule)) {
    throw new ApiError(400, 'validation_error', 'the rule is out of range: inPct must end below outPct');
  }
  await runForMarket(market.id, setMarketFade, market.id, { mode: body.mode, rule }, principal.account);
  return respond(S.AdminBookFadeMarket, await readBookFade(market.id), { principal });
});

export const postInviteRevoke = route(async (req, params) => {
  const principal = await requireAuth(req, 'admin');
  const id = parseParam(params.id, S.Id, 'id');
  await revokeInvite(id, principal.account.id);
  return respond(S.AdminInvite, presentInvite((await findInvite(id))!), { principal });
});
