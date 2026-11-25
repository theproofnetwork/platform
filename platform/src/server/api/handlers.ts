import { eq } from 'drizzle-orm';
import { getDb } from '@/db';
import { accounts } from '@/db/schema';
import { redeemAgentCode, requestAgentCode, issueAgentCode } from '../agent-codes';
import { setDisplayName } from '../accounts';
import { authenticate, requireAuth, requireSession } from '../auth';
import {
  getComment,
  getCommentEntry,
  listCommentFeed,
  listComments,
  listMentions,
  listReplies,
  postComment,
} from '../comments';
import * as engine from '../engine';
import * as events from '../events';
import { mailMentions } from '../mentions';
import { createChallenge, createVerifier } from '../challenges';
import { createSubmission } from '../submissions';
import { setFirstPassword, startOnboarding } from '../onboarding';
import { listTokens, mintToken, revokeToken } from '../tokens';
import { findUser, presentUser } from '../users';
import { siteUrl } from '../site';
import { tradePath } from '@/lib/paths';
import { runningVersion } from '../version';
import * as views from '../views';
import { ApiError } from './errors';
import { parseBody, parseParam, parseQuery, respond, route, toIso } from './http';
import { openApiDocument } from './openapi';
import * as S from './schemas';
import { normalizeSearch } from '@/lib/search';
import { follow, unfollow } from '../follows';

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

/** A market named in a filter, by id or slug, as its challenge: links are followed per challenge. */
async function challengeOfMarket(ref: string): Promise<string> {
  return (await marketOr404(ref)).challenge.id;
}

async function userOr404(handle: string) {
  const user = await findUser(handle);
  if (!user) throw new ApiError(404, 'not_found', `no user ${handle}`);
  return user;
}

function outcomeId(market: views.MarketView, label: 'yes' | 'no'): string {
  const outcome = market.outcomes.find((o) => o.label === label);
  if (!outcome) throw new ApiError(409, 'invalid_market', `market ${market.id} has no outcome ${label}`);
  return outcome.id;
}

// -- meta ---------------------------------------------------------------------

export const getVersion = route(async () => respond(S.Version, runningVersion()));

export const getOpenApi = route(async () => Response.json(openApiDocument()));

// -- challenges and verifiers -------------------------------------------------

export const listChallenges = route(async (req) => {
  const principal = await authenticate(req);
  const q = parseQuery(req, S.PageQuery);
  return respond(S.ChallengeList, await views.listChallenges(q), { principal });
});

export const getChallenge = route(async (req, params) => {
  const principal = await authenticate(req);
  const challenge = await views.findChallenge(ref(params));
  if (!challenge) throw new ApiError(404, 'not_found', 'no such challenge');
  return respond(S.Challenge, views.presentChallenge(challenge), { principal });
});

/** 201 for a new challenge, 200 with the existing one when the locator is already registered. */
export const postChallenge = route(async (req) => {
  const principal = await requireAuth(req, 'trade');
  const body = await parseBody(req, S.CreateChallengeRequest);
  const { challenge, created } = await createChallenge({ ...body, createdBy: principal.account.id });
  return respond(S.Challenge, views.presentChallenge(challenge), { status: created ? 201 : 200, principal });
});

export const listVerifiers = route(async (req) => {
  const principal = await authenticate(req);
  return respond(S.VerifierList, await views.listVerifiers(), { principal });
});

export const getVerifier = route(async (req, params) => {
  const principal = await authenticate(req);
  const verifier = await views.findVerifier(ref(params));
  if (!verifier) throw new ApiError(404, 'not_found', 'no such verifier');
  return respond(S.Verifier, views.presentVerifier(verifier), { principal });
});

export const postVerifier = route(async (req) => {
  const principal = await requireAuth(req, 'admin');
  const body = await parseBody(req, S.CreateVerifierRequest);
  const verifier = await createVerifier({ ...body, createdBy: principal.account.id });
  return respond(S.Verifier, views.presentVerifier(verifier), { status: 201, principal });
});

// -- markets ------------------------------------------------------------------

export const listMarkets = route(async (req) => {
  const principal = await authenticate(req);
  const { following, held, q, creator, linksTo, linkedFrom, view, ...rest } = parseQuery(req, S.MarketListQuery);
  const me = principal?.account.id;
  if ((following !== undefined || held !== undefined) && !me) {
    throw new ApiError(401, 'unauthorized', '`following` and `held` need authentication', undefined, {
      'WWW-Authenticate': 'Bearer',
    });
  }
  const page = await views.listMarkets({
    ...rest,
    q: normalizeSearch(q) ?? undefined,
    followedBy: following === true ? me : undefined,
    exceptFollowedBy: following === false ? me : undefined,
    heldBy: held === true ? me : undefined,
    exceptHeldBy: held === false ? me : undefined,
    createdBy: creator === undefined ? undefined : (await userOr404(creator)).id,
    linksTo: linksTo === undefined ? undefined : await challengeOfMarket(linksTo),
    linkedFrom: linkedFrom === undefined ? undefined : await challengeOfMarket(linkedFrom),
    summary: view === 'summary',
  });
  return respond(S.MarketList, page, { principal });
});

export const getFollow = route(async (req, params) => {
  const principal = await requireAuth(req, 'read');
  const market = await marketOr404(ref(params));
  const following = await views.isFollowing(principal.account.id, market.id);
  return respond(S.FollowState, { marketId: market.id, following }, { principal });
});

export const putFollow = route(async (req, params) => {
  const principal = await requireAuth(req, 'trade');
  const market = await marketOr404(ref(params));
  await follow(principal.account.id, market.id);
  return respond(S.FollowState, { marketId: market.id, following: true }, { principal });
});

export const deleteFollow = route(async (req, params) => {
  const principal = await requireAuth(req, 'trade');
  const market = await marketOr404(ref(params));
  await unfollow(principal.account.id, market.id);
  return respond(S.FollowState, { marketId: market.id, following: false }, { principal });
});

export const getMarket = route(async (req, params) => {
  const principal = await authenticate(req);
  const { view } = parseQuery(req, S.MarketQuery);
  return respond(S.Market, await marketOr404(ref(params), view === 'summary' ? 'none' : 'all'), { principal });
});

export const postMarket = route(async (req) => {
  const principal = await requireAuth(req, 'trade');
  const body = await parseBody(req, S.CreateMarketRequest);
  const verifier = await views.findVerifier(body.verifier);
  if (!verifier) throw new ApiError(404, 'not_found', `no verifier ${body.verifier}`);
  let challengeId: string;
  if (body.newChallenge) {
    challengeId = (await createChallenge({ ...body.newChallenge, createdBy: principal.account.id })).challenge.id;
  } else {
    const challenge = await views.findChallenge(body.challenge!);
    if (!challenge) throw new ApiError(404, 'not_found', `no challenge ${body.challenge}`);
    challengeId = challenge.id;
  }
  const created = await engine.createMarket({
    challengeId,
    verifierId: verifier.id,
    dueAt: new Date(body.dueAt),
    creatorId: principal.account.id,
    slug: body.slug,
  });
  return respond(S.Market, await marketOr404(created.marketId, 'all'), { status: 201, principal });
});

export const postQuote = route(async (req, params) => {
  const principal = await authenticate(req);
  const market = await marketOr404(ref(params));
  const body = await parseBody(req, S.TradeRequest);
  const q = await engine.quote(market.id, outcomeId(market, body.outcome), body.sharesMicro);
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
  const market = await marketOr404(ref(params));
  const body = await parseBody(req, S.OrderRequest);
  const fill = await engine.trade(
    principal.account.id,
    market.id,
    outcomeId(market, body.outcome),
    body.sharesMicro,
    body.maxCostMicro,
    body.idempotencyKey ?? null,
    undefined,
    principal.method === 'token' ? 'api' : 'web',
  );
  return respond(
    S.Fill,
    { ...fill, outcome: fill.outcomeLabel, url: siteUrl(tradePath(fill.orderId)) },
    { status: fill.replayed ? 200 : 201, principal },
  );
});

/** One trade, anonymous as the tape is: what its page shows. */
export const getTrade = route(async (req, params) => {
  const principal = await authenticate(req);
  const trade = await views.findTrade(parseParam(params.id, S.Id, 'id'));
  if (!trade) throw new ApiError(404, 'not_found', 'no such trade');
  return respond(S.Trade, trade, { principal });
});

// -- submissions --------------------------------------------------------------

/** 201 for a new submission, 200 with the live one when the same locator was already submitted. */
export const postSubmission = route(async (req, params) => {
  const principal = await requireAuth(req, 'trade');
  const market = await marketOr404(ref(params));
  const body = await parseBody(req, S.SubmitRequest);
  const { submission, created } = await createSubmission({
    marketId: market.id,
    accountId: principal.account.id,
    locator: body.locator,
  });
  const view = await views.findSubmission(submission.id);
  return respond(S.Submission, view, { status: created ? 201 : 200, principal });
});

/** The submissions that count for a market: its pair's, made by its due date. */
export const listMarketSubmissions = route(async (req, params) => {
  const principal = await authenticate(req);
  const market = await marketOr404(ref(params));
  const q = parseQuery(req, S.SubmissionListQuery);
  const page = await views.listSubmissions({
    ...q,
    challengeId: market.challenge.id,
    verifierId: market.verifier.id,
  });
  return respond(S.SubmissionList, page, { principal });
});

export const listSubmissions = route(async (req) => {
  const principal = await authenticate(req);
  const q = parseQuery(req, S.SubmissionListQuery);
  return respond(S.SubmissionList, await views.listSubmissions(q), { principal });
});

export const getSubmission = route(async (req, params) => {
  const principal = await authenticate(req);
  const submission = await views.findSubmission(ref(params));
  if (!submission) throw new ApiError(404, 'not_found', 'no such submission');
  return respond(S.Submission, submission, { principal });
});

/** A verdict's permanent evidence: the runner's result of every run (F-005-AC6). */
export const getEvidence = route(async (req, params) => {
  const principal = await authenticate(req);
  const evidence = await views.findEvidence(parseParam(params.id, S.Id, 'id'));
  if (!evidence) throw new ApiError(404, 'not_found', 'no evidence for this submission (yet)');
  return respond(S.Evidence, evidence, { principal });
});

// -- comments -----------------------------------------------------------------

/** A page of a market's top-level comments, newest first, with a preview of the replies under them. */
export const getComments = route(async (req, params) => {
  const principal = await authenticate(req);
  const market = await marketOr404(ref(params));
  const q = parseQuery(req, S.CommentListQuery);
  const page = await listComments(market.id, { ...q, viewerAccountId: principal?.account.id ?? null });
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
 * may discuss, on a market in any state. Mentions are mailed after the
 * commit, never awaited: a mail failure must not fail the post.
 */
export const postMarketComment = route(async (req, params) => {
  const principal = await requireAuth(req, 'trade');
  const market = await marketOr404(ref(params));
  const body = await parseBody(req, S.CommentRequest);
  const created = await postComment({
    marketId: market.id,
    accountId: principal.account.id,
    body: body.body,
    parentId: body.parentId ?? null,
  });
  events.log('comment.posted', { accountId: principal.account.id, marketId: market.id });
  void mailMentions(created.id).catch((err) => console.error('[mentions] mail failed', err));
  const view = await getComment(created.id, principal.account.id);
  return respond(S.Comment, view, { status: 201, principal });
});

/** Comments across every market, newest first: all, an account's (`author`), or those linking to a market (`linksTo`). */
export const getCommentFeed = route(async (req) => {
  const principal = await authenticate(req);
  const { author, linksTo, ...page } = parseQuery(req, S.CommentFeedQuery);
  const feed = await listCommentFeed({
    ...page,
    authorId: author === undefined ? undefined : (await userOr404(author)).id,
    linksTo: linksTo === undefined ? undefined : await challengeOfMarket(linksTo),
  });
  return respond(S.CommentFeed, feed, { principal });
});

/** One comment with the market it is on: what a comment's page shows. */
export const getCommentById = route(async (req, params) => {
  const principal = await authenticate(req);
  const entry = await getCommentEntry(parseParam(params.id, S.Id, 'id'));
  if (!entry) throw new ApiError(404, 'not_found', 'no such comment');
  return respond(S.CommentEntry, entry, { principal });
});

// -- users ----------------------------------------------------------------------

/** A public profile. */
export const getUser = route(async (req, params) => {
  const principal = await authenticate(req);
  const user = await userOr404(parseParam(params.handle, S.Handle, 'handle'));
  return respond(S.User, presentUser(user), { principal });
});

// -- me -----------------------------------------------------------------------

function presentMe(account: typeof accounts.$inferSelect, scopes: Iterable<string>) {
  return {
    ...views.presentAccount(account),
    institution: account.institution,
    mentionMailOptIn: account.mentionMailOptIn,
    scopes: [...scopes],
  };
}

export const getMe = route(async (req) => {
  const principal = await requireAuth(req, 'read');
  const [account] = await getDb().select().from(accounts).where(eq(accounts.id, principal.account.id));
  return respond(S.Me, presentMe(account, principal.scopes), { principal });
});

/** Change the caller's settings: `mentionMailOptIn`, and the name shown for them. */
export const patchMe = route(async (req) => {
  const principal = await requireAuth(req, 'trade');
  const body = await parseBody(req, S.UpdateMeRequest);
  const db = getDb();
  if (body.displayName !== undefined) await setDisplayName(principal.account, body.displayName, db);
  if (body.mentionMailOptIn !== undefined) {
    await db
      .update(accounts)
      .set({ mentionMailOptIn: body.mentionMailOptIn })
      .where(eq(accounts.id, principal.account.id));
  }
  const [account] = await db.select().from(accounts).where(eq(accounts.id, principal.account.id));
  return respond(S.Me, presentMe(account, principal.scopes), { principal });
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

export const getMySubmissions = route(async (req) => {
  const principal = await requireAuth(req, 'read');
  const q = parseQuery(req, S.SubmissionListQuery);
  const page = await views.listSubmissions({ ...q, accountId: principal.account.id });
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

/** An agent trades the address and its mailed code for a `read` + `trade` token. The code is the credential. */
export const postAgentToken = route(async (req) => {
  const principal = await authenticate(req);
  const body = await parseBody(req, S.RedeemAgentCodeRequest);
  const { accountId, ...minted } = await redeemAgentCode(body);
  events.log('token.minted', { accountId });
  return respond(S.MintedToken, minted, { status: 201, principal });
});
