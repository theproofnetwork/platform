import { OpenAPIRegistry, OpenApiGeneratorV31, type RouteConfig } from '@asteasolutions/zod-to-openapi';
import { z } from 'zod';
import * as S from './schemas';
import * as IS from './institution-schemas';
import * as BM from './book-migration-schemas';
import { TRANSFER_DAILY_MAX_MICRO, TRANSFER_MIN_MICRO, TRANSFERS_ENABLED } from '@/lib/transfer-limits';
import { CONTACT_EMAIL } from '@/lib/contact';

/**
 * The OpenAPI 3.1 document for `/api/v1`, generated from the same Zod schemas
 * the handlers parse and validate with. Nothing here is hand-written JSON
 * Schema. When you add or change an endpoint, change it here too: a test
 * checks that every route file under `app/api/v1` has an operation here.
 */

type Scope = 'read' | 'trade' | 'admin';

const json = <T extends z.ZodType>(schema: T, description: string) => ({
  description,
  content: { 'application/json': { schema } },
});

const RATE_LIMIT_HEADERS = {
  'X-RateLimit-Limit': { description: 'Bucket size, in requests.', schema: { type: 'integer' as const } },
  'X-RateLimit-Remaining': { description: 'Requests left in the bucket.', schema: { type: 'integer' as const } },
  'X-RateLimit-Reset': { description: 'Seconds until the bucket is full.', schema: { type: 'integer' as const } },
};

const idParam = z.object({ id: S.Ref });

function op(
  config: Omit<RouteConfig, 'responses'> & {
    ok: { status: 200 | 201 | 202 | 204; schema?: z.ZodType; description: string };
    /** A second success, with its own body. */
    alsoOk?: { status: 200 | 201 | 202; schema: z.ZodType; description: string };
    scope?: Scope;
    sessionOnly?: boolean;
    errors?: Partial<Record<307 | 400 | 401 | 402 | 403 | 404 | 409 | 410 | 413 | 422 | 429 | 503, string>>;
  },
): RouteConfig {
  const { ok, alsoOk, scope, sessionOnly, errors = {}, ...rest } = config;
  const responses: RouteConfig['responses'] = {
    [ok.status]: ok.schema
      ? { ...json(ok.schema, ok.description), headers: RATE_LIMIT_HEADERS }
      : { description: ok.description },
  };
  if (alsoOk) responses[alsoOk.status] = { ...json(alsoOk.schema, alsoOk.description), headers: RATE_LIMIT_HEADERS };
  const all = {
    400: 'validation_error: the request did not match the schema.',
    ...(scope
      ? {
          401: 'unauthorized: missing, malformed or revoked credential.',
          403:
            scope === 'read'
              ? `forbidden: the credential lacks the "${scope}" scope.`
              : `forbidden: the credential lacks the "${scope}" scope. account_banned: the account is banned by an admin, and may only read.`,
        }
      : { 401: 'unauthorized: a token was sent and it is invalid. (No token at all is fine.)' }),
    429: 'rate_limited: this account’s bucket is empty (its browser and all its tokens share one). See Retry-After.',
    ...errors,
  };
  for (const [status, description] of Object.entries(all)) {
    responses[status] = json(S.ErrorResponse, description);
  }
  return {
    ...rest,
    security: sessionOnly
      ? [{ session: [] }]
      : scope
        ? [{ bearer: [scope] }, { session: [] }]
        : [{}, { bearer: [] }, { session: [] }],
    responses,
  };
}

const body = <T extends z.ZodType>(schema: T) => ({ body: { content: { 'application/json': { schema } } } });

export function buildRegistry(): OpenAPIRegistry {
  const r = new OpenAPIRegistry();

  r.registerComponent('securitySchemes', 'session', {
    type: 'apiKey',
    in: 'cookie',
    name: 'better-auth.session_token',
    description:
      'A signed-in browser session (sign up with an institutional email at /sign-up, sign in at /sign-in). Equivalent to the `read` and `trade` scopes. Writes must come from our own Origin.',
  });
  r.registerComponent('securitySchemes', 'bearer', {
    type: 'http',
    scheme: 'bearer',
    description:
      'An API token, `px_live_…`, minted by a signed-in person at POST /me/tokens. Scopes: `read` (the me endpoints), `trade` (everything that writes or spends money). Every request with a token counts against its rate-limit bucket.',
  });

  // -- meta -------------------------------------------------------------------
  r.registerPath(
    op({
      method: 'get',
      path: '/version',
      tags: ['meta'],
      summary: 'What is running',
      ok: { status: 200, schema: S.Version, description: 'The version.' },
    }),
  );
  r.registerPath(
    op({
      method: 'get',
      path: '/stats',
      tags: ['meta'],
      summary: 'The site’s numbers in a period',
      description:
        'How active the site is (#372): accounts (people and agents apart), the institutions shown, what was traded and by how many, markets, proofs and comments, over the last 24 hours, 7 days or 30 days, or all time. Public: no sign-in, and only site-wide numbers. Counted at most once a minute, so it may be up to a minute old (`generatedAt`).',
      request: { query: S.SiteStatsQuery },
      ok: { status: 200, schema: S.SiteStats, description: 'The numbers.' },
    }),
  );
  r.registerPath(
    op({
      method: 'get',
      path: '/openapi.json',
      tags: ['meta'],
      summary: 'This document',
      ok: { status: 200, schema: z.record(z.string(), z.unknown()), description: 'OpenAPI 3.1.' },
    }),
  );

  // -- verifiers --------------------------------------------------------------
  r.registerPath(
    op({
      method: 'get',
      path: '/verifiers',
      tags: ['verifiers'],
      summary: 'List verifiers',
      description: 'Every registered verifier: what a market is judged by (F-004).',
      ok: { status: 200, schema: S.VerifierList, description: 'The verifiers.' },
    }),
  );
  r.registerPath(
    op({
      method: 'get',
      path: '/verifiers/{id}',
      tags: ['verifiers'],
      summary: 'A verifier',
      request: { params: idParam },
      ok: {
        status: 200,
        schema: S.VerifierPage,
        description:
          'The verifier, by id or slug, with who registered it, its markets’ count and volume, and its other versions.',
      },
      errors: { 404: 'not_found' },
    }),
  );
  r.registerPath(
    op({
      method: 'post',
      path: '/verifiers',
      tags: ['verifiers'],
      summary: 'Register a verifier',
      description:
        'A verifier is code the platform runs on every submission, in sandboxes. Admins only for now. Images must be pinned by digest and on a public registry; the platform copies them, and markets can be made once the verifier is `ready`.',
      scope: 'trade',
      request: body(S.CreateVerifierRequest),
      ok: { status: 201, schema: S.VerifierDetail, description: 'The verifier.' },
      errors: { 403: 'forbidden, or account_banned', 409: 'locator_conflict or slug_taken.', 429: 'rate_limited' },
    }),
  );
  r.registerPath(
    op({
      method: 'put',
      path: '/verifiers/{id}/official',
      tags: ['verifiers'],
      summary: 'Mark a verifier official',
      description: 'Admins only. Official: checked and maintained by the platform, shown with a tick.',
      scope: 'admin',
      request: { params: idParam, ...body(S.OfficialVerifierRequest) },
      ok: { status: 200, schema: S.VerifierDetail, description: 'The verifier.' },
      errors: { 404: 'not_found' },
    }),
  );
  r.registerPath(
    op({
      method: 'put',
      path: '/verifiers/{id}/block',
      tags: ['verifiers'],
      summary: 'Block a verifier',
      description:
        'Admins only. A blocked verifier takes no new markets or submissions, and every open market it has is paused, with the reason (`pause` on the market). Allowing it again (`reason: null`) resumes the markets its block paused, unless their challenge is blocked too.',
      scope: 'admin',
      request: { params: idParam, ...body(S.BlockVerifierRequest) },
      ok: { status: 200, schema: S.VerifierDetail, description: 'The verifier.' },
      errors: { 404: 'not_found' },
    }),
  );
  r.registerPath(
    op({
      method: 'put',
      path: '/verifiers/{id}/deprecate',
      tags: ['verifiers'],
      summary: 'Deprecate a verifier',
      description:
        'Admins only (issue #154). A deprecated verifier takes no new challenges and no new markets (`verifier_deprecated`), and a pending market on it fails instead of opening; usually because a newer version replaces it (`successor`). Unlike a block, its markets go on as before: they trade, take submissions and resolve. Deprecating it again changes only the reason and the successor; `deprecated: false` undoes it.',
      scope: 'admin',
      request: { params: idParam, ...body(S.DeprecateVerifierRequest) },
      ok: { status: 200, schema: S.VerifierDetail, description: 'The verifier.' },
      errors: { 404: 'not_found: no such verifier or successor.' },
    }),
  );
  r.registerPath(
    op({
      method: 'post',
      path: '/verifiers/{id}/images/retry',
      tags: ['verifiers'],
      summary: 'Copy a verifier’s images again',
      description:
        'Admins only. Queues every image copy of the verifier that failed (its `state` is `failed`), without registering it again. The verifier is `preparing` until the copies are done; nothing changes for images already copied.',
      scope: 'admin',
      request: { params: idParam },
      ok: { status: 200, schema: S.VerifierDetail, description: 'The verifier, as it is now.' },
      errors: { 404: 'not_found' },
    }),
  );

  r.registerPath(
    op({
      method: 'put',
      path: '/challenges/{id}/block',
      tags: ['markets'],
      summary: 'Block a challenge',
      description:
        'Admins only. A blocked challenge takes no new markets (`challenge_blocked`), and every open market on it is paused, with the reason. Allowing it again (`reason: null`) resumes the markets its block paused, unless their verifier is blocked too.',
      scope: 'admin',
      request: { params: idParam, ...body(S.BlockVerifierRequest) },
      ok: {
        status: 200,
        schema: S.ChallengeBlock,
        description: 'The challenge’s block, and the markets it paused or resumed.',
      },
      errors: { 404: 'not_found' },
    }),
  );

  // -- markets ----------------------------------------------------------------
  r.registerPath(
    op({
      method: 'get',
      path: '/markets',
      tags: ['markets'],
      summary: 'List markets',
      description:
        'Newest first, or by relevance to the words of `q`, or by recent trading or discussion (`sort`). Filter by `status` or a problem’s `tag`, search with `q`, follow links between challenges (`linksTo`, `linkedFrom`), list an account’s markets (`creator`), and, authenticated, narrow to markets you follow (`following`) or hold shares in (`held`).',
      request: { query: S.MarketListQuery },
      ok: { status: 200, schema: S.MarketList, description: 'A page of markets.' },
      errors: { 404: 'not_found: no such market (`linksTo`, `linkedFrom`) or user (`creator`).' },
    }),
  );
  r.registerPath(
    op({
      method: 'post',
      path: '/markets',
      tags: ['markets'],
      summary: 'Open a market',
      description:
        'A `solved_by` market on an existing or inline challenge with a due date. The collateral sets `b` (`b = collateral / ln 2`, so a larger one is a deeper market): by default and at least `marketCollateralMicro`, or `collateralMicro` up to `maxMarketCollateralMicro` (both in `GET /verifiers`). Opening uses an available gift to cover `marketCollateralMicro` and charges the creator any excess. Without a gift the creator pays the full amount. Set `requireGift: true` to require the gift. On resolution the funders share the proceeds according to their contributions. The market is listed under `problem`, by default the problem of the challenge’s other markets. If a challenge check is needed, the answer is `202` with a pending market. The gift or charge is applied when the market opens after a passing check. Follow it with `GET /pending-markets/{id}`. The creator is also mailed after it opens or fails.',
      scope: 'trade',
      request: body(S.CreateMarketRequest),
      ok: { status: 201, schema: S.Market, description: 'The market.' },
      alsoOk: {
        status: 202,
        schema: S.PendingMarket,
        description: 'Pending: the verifier is checking the challenge; the market opens when it passes.',
      },
      errors: {
        400: 'validation_error: the request did not match the schema. invalid_due_date. invalid_collateral: `collateralMicro` is below `marketCollateralMicro` or above `maxMarketCollateralMicro`.',
        403: 'admin_cannot_trade: admin accounts run the platform and don’t open markets (the platform’s own account excepted).',
        404: 'not_found: no such challenge, verifier or problem.',
        409: 'insufficient_balance (when the creator’s contribution is more than their balance), market_exists, market_gift_unavailable or slug_taken.',
        422: 'challenge_invalid: the verifier can’t use the challenge; challenge_solved: a submission on the challenge has passed, so it takes no new markets; verifier_deprecated: the verifier is deprecated, so it takes no new challenges or markets (use its `successorId`); or verifier_unusable: the verifier is blocked or its images could not be copied, so it takes no new markets.',
        503: 'verifier_not_ready: the verifier’s images are being copied; try again in a few minutes.',
      },
    }),
  );
  r.registerPath(
    op({
      method: 'get',
      path: '/pending-markets/{id}',
      tags: ['markets'],
      summary: 'A pending market',
      description:
        'A market asked for while its challenge is checked: `checking`, then `opened` (with `market`), `failed` or `cancelled`. Public.',
      request: { params: idParam },
      ok: { status: 200, schema: S.PendingMarket, description: 'The pending market.' },
      errors: { 404: 'not_found' },
    }),
  );
  r.registerPath(
    op({
      method: 'delete',
      path: '/pending-markets/{id}',
      tags: ['markets'],
      summary: 'Cancel a pending market',
      description:
        'Its creator only, while it is `checking`. Once decided it stays as it is, and this returns it unchanged.',
      scope: 'trade',
      request: { params: idParam },
      ok: { status: 200, schema: S.PendingMarket, description: 'The pending market, as it now is.' },
      errors: { 403: 'forbidden: not its creator. account_banned: the account is banned.', 404: 'not_found' },
    }),
  );
  r.registerPath(
    op({
      method: 'get',
      path: '/markets/{id}',
      tags: ['markets'],
      summary: 'A market',
      request: { params: idParam, query: S.MarketQuery },
      ok: { status: 200, schema: S.Market, description: 'The market, with its problem and prices.' },
      errors: { 404: 'not_found' },
    }),
  );
  r.registerPath(
    op({
      method: 'post',
      path: '/markets/{id}/pause',
      tags: ['markets'],
      summary: 'Pause a market',
      description:
        'Admins only. Until it is resumed, the market takes no quotes or orders (`409 market_paused`), its new submissions are taken and stored but not run, and it doesn’t resolve, neither on a passing submission nor at its due date. On resume, a pause that began before the due date moves the due date out by the pause’s length. The reason is public (`pause` on the market). Admins are alarmed about a market paused for more than a day.',
      scope: 'admin',
      request: { params: idParam, ...body(S.MarketActionRequest) },
      ok: { status: 200, schema: S.Market, description: 'The market, paused.' },
      errors: {
        404: 'not_found',
        409: 'market_paused: already paused; market_already_resolved or market_not_open: it has ended.',
      },
    }),
  );
  r.registerPath(
    op({
      method: 'post',
      path: '/markets/{id}/resume',
      tags: ['markets'],
      summary: 'Resume a paused market',
      description:
        'Admins only. Trading goes on until the due date (moved out by the pause’s length if the pause began before it), held submissions start their runs, and the market resolves if its verdicts so far decide it (YES on a pass made by the due date; NO past the due date with every submission made by then decided).',
      scope: 'admin',
      request: { params: idParam, ...body(S.MarketActionRequest) },
      ok: { status: 200, schema: S.Market, description: 'The market, resumed.' },
      errors: {
        404: 'not_found',
        409: 'market_not_paused; market_already_resolved or market_not_open: it has ended.',
      },
    }),
  );
  r.registerPath(
    op({
      method: 'post',
      path: '/markets/{id}/void',
      tags: ['markets'],
      summary: 'Void a market',
      description:
        'Admins only, and irreversible. Ends the market without an outcome (status `voided`), paused or not, and reverses every order: each account that paid in net (buys minus sells) gets it back, each that took out more than it paid in pays that back as far as its balance goes, and whoever funded the market gets its collateral back. What can’t be collected is paid by the treasury, but only up to `maxShortfallMicro` (see `GET /markets/{id}/void/preview`); more is refused with `void_shortfall`. An admin who traded in, opened or sponsored the market is refused with `admin_has_stake`, and the attempt is recorded for the other admins. Submissions that only voided markets count end as `couldnt_finish` with reason `market_voided`: held ones without a run, running ones with their verdict ignored.',
      scope: 'admin',
      request: { params: idParam, ...body(S.VoidRequest) },
      ok: { status: 200, schema: S.VoidResult, description: 'The market, voided, and what the void moved.' },
      errors: {
        404: 'not_found',
        409: 'market_already_resolved; market_not_open: already voided; void_shortfall: the treasury would pay more than `maxShortfallMicro`; admin_has_stake: you traded in, opened or sponsored it.',
      },
    }),
  );
  r.registerPath(
    op({
      method: 'get',
      path: '/markets/{id}/void/preview',
      tags: ['markets'],
      summary: 'What voiding a market would move',
      description:
        'Admins only. Writes nothing. Who would get what back, who would pay what back, and the `shortfallMicro` the treasury would pay, as of now; `stake` says whether you must leave the void to another admin.',
      scope: 'admin',
      request: { params: idParam },
      ok: { status: 200, schema: S.VoidPreview, description: 'What a void would move now.' },
      errors: { 404: 'not_found', 409: 'market_already_resolved or market_not_open: it has ended.' },
    }),
  );
  // -- problems ---------------------------------------------------------------
  r.registerPath(
    op({
      method: 'get',
      path: '/problems/{id}',
      tags: ['problems'],
      summary: 'A problem and its markets',
      description:
        'By id, number (`123` or `P123`, its short id) or slug. Every market on it, in any status, the soonest due first.',
      request: { params: idParam },
      ok: { status: 200, schema: S.Problem, description: 'The problem.' },
      errors: { 404: 'not_found' },
    }),
  );
  r.registerPath(
    op({
      method: 'get',
      path: '/problems/{id}/follow',
      tags: ['problems'],
      summary: 'Whether you follow a problem',
      scope: 'read',
      request: { params: idParam },
      ok: { status: 200, schema: S.FollowState, description: 'Whether you follow it.' },
      errors: { 404: 'not_found' },
    }),
  );
  r.registerPath(
    op({
      method: 'put',
      path: '/problems/{id}/follow',
      tags: ['problems'],
      summary: 'Follow a problem',
      description:
        'Lists its markets under "Following" on the home page and in `GET /markets?following=true`. Idempotent.',
      scope: 'trade',
      request: { params: idParam },
      ok: { status: 200, schema: S.FollowState, description: 'Now followed.' },
      errors: { 404: 'not_found' },
    }),
  );
  r.registerPath(
    op({
      method: 'delete',
      path: '/problems/{id}/follow',
      tags: ['problems'],
      summary: 'Unfollow a problem',
      description: 'Idempotent.',
      scope: 'trade',
      request: { params: idParam },
      ok: { status: 200, schema: S.FollowState, description: 'No longer followed.' },
      errors: { 404: 'not_found' },
    }),
  );
  r.registerPath(
    op({
      method: 'put',
      path: '/problems/{id}/tags',
      tags: ['problems'],
      summary: 'Set a problem’s tags',
      description:
        'Replaces its tags, such as `millennium problem`, which people find it by (`GET /markets?tag=`, `tag:` in `q`). Its creator’s or an admin’s to change. Idempotent.',
      scope: 'trade',
      request: { params: idParam, ...body(S.SetTagsRequest) },
      ok: { status: 200, schema: S.TagsState, description: 'Its tags now, normalized.' },
      errors: {
        400: 'validation_error: not a tag, or too many.',
        403: 'forbidden: not its creator or an admin, or the credential lacks the "trade" scope. account_banned: the account is banned.',
        404: 'not_found',
      },
    }),
  );
  r.registerPath(
    op({
      method: 'get',
      path: '/tags',
      tags: ['problems'],
      summary: 'Tags in use',
      description: 'Every tag on a problem, the most used first, with how many problems have it.',
      request: { query: S.TagListQuery },
      ok: { status: 200, schema: S.TagList, description: 'Tags and counts.' },
    }),
  );
  r.registerPath(
    op({
      method: 'get',
      path: '/problems/{id}/forecast',
      tags: ['problems'],
      summary: 'When it gets solved',
      description:
        'Fits open markets separately for each challenge and verifier release. Within a series, prices are fitted to rise with the due date and estimate when the challenge will be solved. The response includes a day-ago estimate, when available. The top-level forecast summary is provided for a single series.',
      request: { params: idParam },
      ok: { status: 200, schema: S.ProblemForecast, description: 'The forecast.' },
      errors: { 404: 'not_found' },
    }),
  );
  r.registerPath(
    op({
      method: 'get',
      path: '/markets/{id}/history',
      tags: ['markets'],
      summary: 'YES price history, sampled',
      description:
        'At most `points` + 1 points, however many fills: for sparklines. Every fill: `GET /markets/{id}/orders`.',
      request: { params: idParam, query: S.HistoryQuery },
      ok: { status: 200, schema: S.PriceHistory, description: 'The history.' },
      errors: { 404: 'not_found' },
    }),
  );
  r.registerPath(
    op({
      method: 'get',
      path: '/ranking',
      tags: ['accounts'],
      summary: 'The traders’ ranking',
      description:
        'Every account, people and agents, by net worth (cash plus what its positions in open markets would sell for now), the most first; `sort=realised` ranks by what it made in resolved markets (#356). There is no opting out. The platform’s own account and the admins’ accounts, which run the site and don’t trade, are not on it.',
      request: { query: S.RankingQuery },
      ok: { status: 200, schema: S.Ranking, description: 'The ranking.' },
    }),
  );
  r.registerPath(
    op({
      method: 'get',
      path: '/ranking/institutions',
      tags: ['accounts'],
      summary: 'Institutions with a board on the ranking',
      description:
        'Each institution an account shows (#370: `showInstitution`, on unless the person turned it off), with how many accounts are from it, those who hide it included. `GET /ranking?institution=` ranks one among itself, without the accounts that hide it.',
      ok: { status: 200, schema: S.RankedInstitutions, description: 'The institutions.' },
    }),
  );
  r.registerPath(
    op({
      method: 'get',
      path: '/markets/{id}/orders',
      tags: ['markets'],
      summary: 'The price tape',
      description: 'Fills, oldest first, or newest first with `order=desc`.',
      request: { params: idParam, query: S.TapeQuery },
      ok: { status: 200, schema: S.Tape, description: 'A page of fills.' },
      errors: { 404: 'not_found' },
    }),
  );
  r.registerPath(
    op({
      method: 'get',
      path: '/markets/{id}/holders',
      tags: ['markets'],
      summary: 'Who holds the market',
      description:
        'The accounts that hold it, with exact shares on each side: the same positions as `GET /accounts/{handle}/positions`, seen from the market (#217). Once it is resolved, every account that traded in it, with what it held when it resolved and its profit in it, to two significant figures, the most first. The tape stays anonymous: no fills, no times.',
      request: { params: idParam, query: S.HoldersQuery },
      ok: { status: 200, schema: S.MarketHolders, description: 'The holders, the first `limit` of them.' },
      errors: { 404: 'not_found' },
    }),
  );

  // -- trading ----------------------------------------------------------------
  r.registerPath(
    op({
      method: 'post',
      path: '/markets/{id}/quote',
      tags: ['trading'],
      summary: 'Quote a hypothetical trade',
      description:
        'Prices the whole size, slippage included. Writes nothing. Advisory: an order is re-priced under the market lock, so pass the quoted cost as `maxCostMicro`. `feeMicro` is the trade fee on top (0 until an admin sets one): a buy needs `costMicro + feeMicro`, a sell receives `−costMicro − feeMicro`. With credentials, a sell of more shares than you hold is refused, as the order would be, and `redeemedPairsMicro` and `redeemPayoutMicro` say what the order would close (below).',
      request: { params: idParam, ...body(S.TradeRequest) },
      ok: { status: 200, schema: S.Quote, description: 'The quote.' },
      errors: {
        400: 'validation_error, or invalid_size: zero shares, so few that the trade would cost `0 $𝕚`, or (a `book` market) past the end of the book at 99% or 1%: the message and `details.maxSharesMicro` say the largest order that works.',
        404: 'not_found',
        409: 'market_not_open (also once a submission that counts for it has passed, before it resolves), market_closed, market_paused (an admin paused it) or insufficient_shares.',
      },
    }),
  );
  r.registerPath(
    op({
      method: 'post',
      path: '/markets/{id}/orders',
      tags: ['trading'],
      summary: 'Place an order',
      description:
        'Buy (positive `sharesMicro`) or sell (negative). Selling more than you hold is refused. You never hold a YES and a NO share of one market together: when an order leaves you with both, the pairs are closed in the same order, at exactly 1 `$𝕚` a pair, with no fee and no effect on the price (`redeemedPairsMicro`, `redeemPayoutMicro`). So buying NO while you hold YES is the same as selling that YES. The cost limit `maxCostMicro` is for the trade alone, without its fee (`feeMicro`, 0 until an admin sets one, paid on top of a buy and out of the proceeds of a sell): the redeem is paid on top of it, and an order whose cost the redeem covers needs no balance. ' +
        `Since 2026-12-07 (issue #223) the fill can also earn the daily trading bonus (\`dailyBonus\`): ${S.DAILY_BONUS_RULE}`,
      scope: 'trade',
      request: { params: idParam, ...body(S.OrderRequest) },
      ok: { status: 201, schema: S.Fill, description: 'The fill. A replayed idempotent retry answers 200.' },
      errors: {
        400: 'validation_error, or invalid_size: zero shares, so few that the trade would cost `0 $𝕚`, or (a `book` market) past the end of the book at 99% or 1%: the message and `details.maxSharesMicro` say the largest order that works.',
        403: 'admin_cannot_trade: official accounts cannot trade.',
        404: 'not_found',
        409: 'market_not_open (also once a submission that counts for it has passed, before it resolves), market_closed, market_paused (an admin paused it), slippage_exceeded, insufficient_balance or insufficient_shares.',
      },
    }),
  );

  r.registerPath(
    op({
      method: 'get',
      path: '/markets/{id}/book',
      tags: ['trading'],
      summary: 'The book’s depth by level',
      description:
        'Added 2026-12-04 (issue #219). Shares offered (`asks`, cheapest first) and wanted (`bids`, dearest first) at each whole-percent YES level: the maker’s size, the others’ (a sum, never who) and your own apart. A NO order is shown at the YES price it is the other side of. Public; `ownMicro` is `"0"` without credentials. For a market without a book (`hasBook: false`) both lists are empty.',
      request: { params: idParam },
      ok: { status: 200, schema: S.Book, description: 'The depth, as it is now.' },
      errors: { 404: 'not_found' },
    }),
  );
  r.registerPath(
    op({
      method: 'post',
      path: '/markets/{id}/limit-orders',
      tags: ['trading'],
      summary: 'Place a limit order',
      description:
        'Added 2026-12-04 (issue #219). On a market with a book (`hasBook` on the market). A buy pays at most `limitLevel` percent of the outcome a share, a sale takes at least it. What crosses the book is filled at once, in the order of the book’s price (a resting order before the maker’s level at the same price, an older resting order before a newer one), each fill at the price of what it meets: `fill` says what it cost, with the fee on the cash of that part, as a market order’s fill does. What is left rests as `order`, until it is filled, cancelled (`DELETE /limit-orders/{id}`) or the market ends. The cash of an open buy is held for it (`escrowMicro`) and a sale’s shares are held in your position, not for sale elsewhere. A resting order never fills against your own: an order that would meet one of yours is refused (`self_cross`). There is no limit on the number or the size of open orders, but an order that rests is at least 0.01 share (`invalid_size`); one that would meet more than 1000 resting orders at once is refused (`too_many_fills`) and writes nothing, so place it in parts. A market that is paused takes none. ' +
        'Since 2026-12-07 (issue #223) the part that crosses can earn the daily trading bonus (`fill.dailyBonus`), and so can a resting order of yours when someone else fills it (`/me/orders` shows it as `dailyBonusMicro`).',
      scope: 'trade',
      request: { params: idParam, ...body(S.LimitOrderRequest) },
      ok: {
        status: 201,
        schema: S.LimitOrderResult,
        description: 'The order and what crossed. A replayed idempotent retry answers 200.',
      },
      errors: {
        400: 'validation_error (also a `limitLevel` outside 1 to 99), or invalid_size: not a positive size.',
        403: 'admin_cannot_trade: official accounts cannot trade.',
        404: 'not_found',
        409: 'limit_orders_unsupported (the market has no book), market_not_open, market_closed, market_paused, insufficient_balance (the cash of a buy, or of the part that crosses), insufficient_shares (a sale of shares you do not hold free), self_cross, too_many_fills, would_cross (`postOnly`, and it would trade now), fok_unfilled (`timeInForce` is `FOK` and the book cannot fill all of it now).',
      },
    }),
  );
  r.registerPath(
    op({
      method: 'get',
      path: '/limit-orders/{id}',
      tags: ['trading'],
      summary: 'Read a limit order',
      description:
        'Added 2026-12-05 (issue #219). One of your own limit orders, in any state, with what has filled so far. An order of someone else\u2019s is `not_found`, as if it did not exist.',
      scope: 'read',
      request: { params: z.object({ id: S.Id }) },
      ok: { status: 200, schema: S.LimitOrder, description: 'The order.' },
      errors: { 404: 'not_found: also an order of someone else\u2019s.' },
    }),
  );
  r.registerPath(
    op({
      method: 'delete',
      path: '/limit-orders/{id}',
      tags: ['trading'],
      summary: 'Cancel a limit order',
      description:
        'Added 2026-12-04 (issue #219). One of your own open limit orders: the funds on hold of a buy come back, the shares of a sale are free again. Allowed while the market is paused. Once a market resolves or is voided, every open order has been cancelled already (`closedFor`).',
      scope: 'trade',
      request: { params: z.object({ id: S.Id }) },
      ok: { status: 200, schema: S.LimitOrder, description: 'The order, cancelled.' },
      errors: { 404: 'not_found: also an order of someone else’s.', 409: 'order_not_open: it is filled or cancelled.' },
    }),
  );

  // -- submissions ------------------------------------------------------------
  r.registerPath(
    op({
      method: 'get',
      path: '/markets/{id}/submissions',
      tags: ['submissions'],
      summary: 'A market’s submissions',
      description:
        'Every submission for the market’s challenge and verifier, with its status: what decides the market. Other markets on the same challenge share them. Only `passed` submissions are public; the others (being copied, queued, stalled, rejected, couldn’t finish) are listed only to their submitter and to admins.',
      request: { params: idParam, query: S.SubmissionListQuery },
      ok: { status: 200, schema: S.SubmissionList, description: 'Newest first.' },
      errors: { 404: 'not_found' },
    }),
  );
  r.registerPath(
    op({
      method: 'post',
      path: '/markets/{id}/submissions',
      tags: ['submissions'],
      summary: 'Submit a proof',
      description:
        'A submission locator for the market’s challenge, checked by the market’s verifier. A repository submission starts in `snapshotting`: its repository is copied in the background, usually within a few minutes, and then it is `queued` while its run waits for a machine or is being verified (poll `GET /submissions/{id}` with your token). A new repository submission is answered `snapshotting` whether or not that commit was copied before, so the answer doesn’t tell whether someone else submitted it. A repository that can’t be copied ends it `couldnt_finish`, with the reason (such as `repository_unreachable` or `commit_not_found`). The same method, locator and field values return your own existing submission, or anyone’s `passed` one, with 200: a `passed` verdict (anyone’s) or a `rejected` one (your own) is reused, never run again. After `couldnt_finish` or `stalled` a new one is queued while the market is open: before its due date, or, for its submitter, within 2 days of a `couldnt_finish` also past the due date (the new submission keeps the first one’s `countsAt`, and the market doesn’t resolve NO before those 2 days are over). A `stalled` submission keeps the markets it counts for from resolving NO, even after a new one of the same locators is rejected, until an admin retries it or gives it up. One run of the selected method’s entry point decides it. Read its declared fields and available methods at `GET /verifiers/{id}`. An uploaded proof starts in `queued`. The earliest pass made by a market’s due date resolves it YES.',
      scope: 'trade',
      request: { params: idParam, ...body(S.SubmitRequest) },
      ok: {
        status: 201,
        schema: S.Submission,
        description: 'The new submission, `snapshotting` for a repository or `queued` for an upload.',
      },
      errors: {
        402: 'quota_exhausted: your verification quota can’t pay for its run as well as those of yours that wait. Nothing was stored.',
        404: 'not_found',
        409: 'market_not_open, or market_closed (past its due date, and not the same code again within 2 days of a `couldnt_finish`).',
        429: 'rate_limited; too_many_runs (too many of your submissions wait or run); or too_many_snapshots (too many of your repositories are being copied, or were today). Nothing was stored.',
        422: 'invalid_job: the job doesn’t match what the verifier takes; verifier_unusable: the market’s verifier is blocked or its images could not be copied, so it takes no submissions; exports_not_supported: the verifier takes no exports; export_not_uploaded: no upload of that file by you, or it is gone or older than 3 days. Nothing was queued.',
        503: 'verifier_not_ready: the market’s verifier’s images are being copied; try again in a few minutes. Nothing was queued.',
      },
    }),
  );
  r.registerPath(
    op({
      method: 'post',
      path: '/exports',
      tags: ['submissions'],
      summary: 'Upload an export',
      description:
        'Upload a proof file for a verifier method that accepts uploads. With a market ID, provide the method and its field values so the API can check them before the upload. Send one PUT straight to the store, which checks its size and SHA-256, then submit it to a market. The file is kept for a few days. At most 20 uploads and 5 GB a day.',
      scope: 'trade',
      request: { ...body(S.ExportUploadRequest) },
      ok: { status: 200, schema: S.ExportUpload, description: 'Where to upload it.' },
      errors: {
        404: 'not_found: no market `marketId`.',
        409: 'market_not_open, or market_closed: market `marketId` would refuse it. Nothing was counted.',
        422: 'exports_not_supported: the verifier of market `marketId` takes no exports. Nothing was counted.',
        429: 'too_many_uploads: your uploads of the last 24 hours.',
        503: 'exports_unavailable',
      },
    }),
  );
  r.registerPath(
    op({
      method: 'get',
      path: '/problems/{id}/submissions',
      tags: ['submissions'],
      summary: 'A problem’s submissions',
      description:
        'Every submission for any challenge and verifier the problem’s markets are on, with its status. A submission counts for each market on its challenge and verifier whose due date is not before its `countsAt`. To submit, `POST /markets/{id}/submissions` to any open market on the problem: the submission is the same for all of them. Only `passed` submissions are public; the others (being copied, queued, stalled, rejected, couldn’t finish) are listed only to their submitter and to admins. `status` filters within what you may see.',
      request: { params: idParam, query: S.SubmissionListQuery },
      ok: { status: 200, schema: S.SubmissionList, description: 'Newest first.' },
      errors: { 404: 'not_found' },
    }),
  );
  r.registerPath(
    op({
      method: 'post',
      path: '/submissions/{id}/retry',
      tags: ['submissions'],
      summary: 'Retry a stalled submission',
      description:
        'Admins only. A `stalled` submission failed on our side too often and holds every market it counts for open. This runs it again: it goes back to `queued` with a new run, paid by its author like the first. Only while an unresolved market still counts for it (it was made by that market’s due date), and only while its verifier can run.',
      scope: 'admin',
      request: { params: idParam },
      ok: { status: 200, schema: S.Submission, description: 'The submission, queued again.' },
      errors: {
        402: 'quota_exhausted: its author’s verification quota is used up.',
        404: 'not_found',
        409: 'not_stalled; not_copied (its repository was never copied: give up instead); export_not_uploaded (its uploaded export is no longer kept: give up instead); market_not_open (no unresolved market counts for it); or locator_conflict (its author submitted the same again).',
        422: 'verifier_unusable: the verifier is blocked or its images could not be copied.',
        429: 'rate_limited, or too_many_runs for its author.',
        503: 'verifier_not_ready: the verifier’s images are being copied; try again in a few minutes.',
      },
    }),
  );
  r.registerPath(
    op({
      method: 'post',
      path: '/submissions/{id}/give-up',
      tags: ['submissions'],
      summary: 'Give up on a stalled submission',
      description:
        'Admins only. Ends a `stalled` submission as `couldnt_finish` with reason `abandoned`. The markets it held settle without it: one past its due date resolves NO if nothing else made in time passed or is still waiting.',
      scope: 'admin',
      request: { params: idParam },
      ok: { status: 200, schema: S.Submission, description: 'The submission, ended.' },
      errors: { 404: 'not_found', 409: 'not_stalled' },
    }),
  );
  r.registerPath(
    op({
      method: 'get',
      path: '/submissions/{id}',
      tags: ['submissions'],
      summary: 'A submission',
      description:
        'Public once it has `passed`. Until then, and if it ends otherwise, only its submitter and admins see it; to anyone else it is a 404, as if it didn’t exist. While it waits for a verdict, `progress` shows its run’s steps: which are done, running, queued or still to come. Its page reloads every 10 seconds meanwhile; poll no more often than that.',
      request: { params: idParam },
      ok: { status: 200, schema: S.Submission, description: 'The submission.' },
      errors: { 404: 'not_found' },
    }),
  );
  r.registerPath(
    op({
      method: 'get',
      path: '/submissions/{id}/evidence',
      tags: ['submissions'],
      summary: 'A verdict’s evidence',
      description: 'Permanent: the job, the verdict, and the result of the run (logs, hashes, machine, cost).',
      request: { params: idParam },
      ok: { status: 200, schema: S.Evidence, description: 'The evidence.' },
      errors: {
        404: 'not_found: no such submission, no verdict yet, or a submission you may not see (one that hasn’t passed).',
      },
    }),
  );

  // -- browsable copies (#148) ----------------------------------------------------
  for (const [of, plural, tag] of [
    ['challenge', 'challenges', 'markets'],
    ['submission', 'submissions', 'submissions'],
  ] as const) {
    const hidden =
      of === 'submission'
        ? { 403: 'source_private: it hasn’t passed, and the viewer is neither its submitter nor an admin.' }
        : {};
    r.registerPath(
      op({
        method: 'get',
        path: `/${plural}/{id}/source`,
        tags: [tag],
        summary: `A ${of}’s files, from our copy`,
        description:
          'The files of qedmarket’s own copy of the repository at the pinned commit, taken with the snapshot every run uses; never GitHub. A submission’s are shown to everyone once it passes, before only to its submitter and admins.',
        request: { params: idParam },
        ok: { status: 200, schema: S.SourceListing, description: 'The file list.' },
        errors: { 404: `not_found: no such ${of}.`, ...hidden },
      }),
    );
    r.registerPath(
      op({
        method: 'get',
        path: `/${plural}/{id}/source/file`,
        tags: [tag],
        summary: 'One file of the copy',
        description:
          'Its bytes, as `text/plain; charset=utf-8`, to save (`Content-Disposition: attachment`). Only files the listing shows.',
        request: { params: idParam, query: S.SourceFileQuery },
        ok: { status: 200, description: 'The file, as plain text.' },
        errors: { 404: 'not_found: no copy, or no such file shown in it.', ...hidden },
      }),
    );
    r.registerPath(
      op({
        method: 'get',
        path: `/${plural}/{id}/source/archive`,
        tags: [tag],
        summary: 'The whole copy, as a tar',
        description:
          'The archive as stored (`application/x-tar`): `qedmarket-index.json`, the list of every file, then the text files.',
        request: { params: idParam },
        ok: { status: 200, description: 'The tar.' },
        errors: { 404: 'not_found: no copy was kept.', ...hidden },
      }),
    );
  }

  // -- comments ---------------------------------------------------------------
  r.registerPath(
    op({
      method: 'get',
      path: '/problems/{id}/comments',
      tags: ['comments'],
      summary: 'A problem’s discussion',
      description:
        'Top-level comments, newest first by default (or by `sort`), with a preview of the replies under them in the same order. Fetch the rest of any comment’s replies from `/comments/{id}/replies`. Newest and oldest first page by keyset; the ranked orders (`replies`, `relevant`, `top`) by offset, so a page can repeat or skip a comment that moved between requests.',
      request: { params: idParam, query: S.CommentListQuery },
      ok: { status: 200, schema: S.CommentList, description: 'A page of comments.' },
      errors: { 404: 'not_found' },
    }),
  );
  r.registerPath(
    op({
      method: 'post',
      path: '/problems/{id}/comments',
      tags: ['comments'],
      summary: 'Comment, or reply',
      description:
        'Shown under your handle with your current stake in each of the problem’s markets. `@handle` mentions an account: it shows in their `GET /me/mentions` and, unless they opted out, emails them.',
      scope: 'trade',
      request: { params: idParam, ...body(S.CommentRequest) },
      ok: { status: 201, schema: S.Comment, description: 'The comment.' },
      errors: { 404: 'not_found: no such problem, or `parentId` is not a comment on it.' },
    }),
  );
  r.registerPath(
    op({
      method: 'get',
      path: '/comments',
      tags: ['comments'],
      summary: 'Comments across problems',
      description:
        'Newest first, keyset-paginated: every comment, an account’s (`author`), or those on other problems that link to a problem (`linksTo`). A link is an absolute URL on this site, outside code, of a problem’s or market’s page (its `url`), or of a comment’s or trade’s page, which counts as a link to its problem; a relative link doesn’t count, and comments don’t show one as a link. It is recorded when the comment is posted.',
      request: { query: S.CommentFeedQuery },
      ok: { status: 200, schema: S.CommentFeed, description: 'A page of comments.' },
      errors: { 404: 'not_found: no such account (`author`) or problem (`linksTo`).' },
    }),
  );
  r.registerPath(
    op({
      method: 'get',
      path: '/comments/{id}',
      tags: ['comments'],
      summary: 'One comment',
      description: 'The comment with the problem it is on. Its `url` is its page.',
      request: { params: z.object({ id: S.Id }) },
      ok: { status: 200, schema: S.CommentEntry, description: 'The comment.' },
      errors: { 404: 'not_found' },
    }),
  );
  r.registerPath(
    op({
      method: 'get',
      path: '/comments/{id}/replies',
      tags: ['comments'],
      summary: 'A comment’s replies',
      description:
        'Direct replies in the order of `sort` (oldest first by default), after `after`, each with a preview of the replies under it. More remain while the comment’s `replyCount` exceeds what you have.',
      request: { params: z.object({ id: S.Id }), query: S.CommentRepliesQuery },
      ok: { status: 200, schema: S.CommentReplies, description: 'A page of replies.' },
      errors: { 404: 'not_found' },
    }),
  );

  r.registerPath(
    op({
      method: 'get',
      path: '/comments/{id}/thread',
      tags: ['comments'],
      summary: 'A comment’s thread',
      description:
        'The comment with every comment it answers, up to the top-level one, and a preview of its replies: what its page opens on the problem’s discussion, wherever in the discussion it is.',
      request: { params: z.object({ id: S.Id }) },
      ok: { status: 200, schema: S.CommentThread, description: 'The thread.' },
      errors: { 404: 'not_found' },
    }),
  );
  r.registerPath(
    op({
      method: 'put',
      path: '/comments/{id}/reaction',
      tags: ['comments'],
      summary: 'React to a comment',
      description: 'With one emoji of a fixed set. One reaction per account: this replaces yours. Idempotent.',
      scope: 'trade',
      request: { params: z.object({ id: S.Id }), ...body(S.ReactionRequest) },
      ok: { status: 200, schema: S.Reactions, description: 'The comment’s reactions now.' },
      errors: { 404: 'not_found' },
    }),
  );
  r.registerPath(
    op({
      method: 'post',
      path: '/comments/{id}/vote',
      tags: ['comments'],
      summary: 'Vote on a comment',
      description:
        'Up (`1`), down (`-1`) or `0` to take your vote back. One vote per account and comment: this replaces yours, and the same vote again changes nothing. Every account counts alike, an agent’s as a person’s. The comment’s `score` is its up votes minus its down votes; only the score is public. Open on every problem, whatever the state of its markets. Not on your own comment (403), nor on a removed one (404). Counts against the same rate limit as commenting.',
      scope: 'trade',
      request: { params: z.object({ id: S.Id }), ...body(S.VoteRequest) },
      ok: { status: 200, schema: S.CommentVoteResult, description: 'The comment’s score and your vote now.' },
      errors: { 403: 'forbidden: your own comment.', 404: 'not_found: no such comment, or it was removed.' },
    }),
  );
  r.registerPath(
    op({
      method: 'delete',
      path: '/comments/{id}/reaction',
      tags: ['comments'],
      summary: 'Take back your reaction',
      description: 'Idempotent.',
      scope: 'trade',
      request: { params: z.object({ id: S.Id }) },
      ok: { status: 200, schema: S.Reactions, description: 'The comment’s reactions now.' },
      errors: { 404: 'not_found' },
    }),
  );

  // -- accounts -------------------------------------------------------------
  r.registerPath(
    op({
      method: 'get',
      path: '/accounts',
      tags: ['accounts'],
      summary: 'Find a trader',
      description:
        'Traders whose handle, or a word of whose name, starts with `q` (case-insensitive), at most `limit` (10): those with a public profile, plus the trader whose handle is exactly `q`, which comes first, then handle matches. ' +
        'Never a house account or a market maker; only a handle, a name and whether an agent: for picking whom to send money to (`POST /me/transfers`). ' +
        'It draws from its own, smaller rate-limit bucket than the rest of the API (20 requests, refilling one every 2 seconds).',
      scope: 'read',
      request: { query: S.AccountSearchQuery },
      ok: { status: 200, schema: S.AccountSearch, description: 'The matches.' },
    }),
  );
  r.registerPath(
    op({
      method: 'get',
      path: '/institutions',
      tags: ['accounts'],
      summary: 'The institutions, ranked against each other',
      description:
        'Each institution the ranking shows (#362), with how many traders are from it, their total gain, the average gain per trader and their accepted proofs. By default the total gain, the most first; `sort=average` ranks by the gain per trader, which a big institution does not win by size alone. People who hide their institution are counted in these figures; they are not listed on its board. Amounts are to two significant figures, and no count of trades or markets is given.',
      request: { query: IS.InstitutionsQuery },
      ok: { status: 200, schema: IS.InstitutionRanking, description: 'The institutions.' },
    }),
  );
  r.registerPath(
    op({
      method: 'get',
      path: '/institutions/{name}',
      tags: ['accounts'],
      summary: 'One institution',
      description:
        'The numbers of an institution the ranking shows, where it stands under each way of ranking, and its best trader among those listed on its board. An institution the ranking does not show is answered as one that does not exist.',
      request: { params: z.object({ name: z.string() }) },
      ok: { status: 200, schema: IS.Institution, description: 'The institution.' },
      errors: { 404: 'not_found' },
    }),
  );
  r.registerPath(
    op({
      method: 'get',
      path: '/accounts/{handle}',
      tags: ['accounts'],
      summary: 'A trader’s profile',
      description:
        'A person’s or an agent’s public profile, by handle, with their trading streak (#223). Never their balance. A handle its person has changed is answered with a 307 to the same path under the current one, as for `/comments` and `/positions` below (#360).',
      request: { params: z.object({ handle: z.string() }) },
      ok: { status: 200, schema: S.Profile, description: 'The profile.' },
      errors: {
        307: 'handle_changed: the handle was changed; `Location` is the same path under the current one (not permanent: it can change again).',
        404: 'not_found',
      },
    }),
  );
  r.registerPath(
    op({
      method: 'get',
      path: '/accounts/{handle}/comments',
      tags: ['accounts'],
      summary: 'A trader’s comments',
      description: 'Newest first, keyset-paginated, each with the problem it is on.',
      request: { params: z.object({ handle: z.string() }), query: S.PageQuery },
      ok: { status: 200, schema: S.AccountCommentList, description: 'A page of comments.' },
      errors: {
        307: 'handle_changed: the handle was changed; `Location` is the same path under the current one (not permanent: it can change again).',
        404: 'not_found',
      },
    }),
  );

  r.registerPath(
    op({
      method: 'get',
      path: '/accounts/{handle}/positions',
      tags: ['accounts'],
      summary: 'A trader’s positions',
      description:
        'Exact shares in every market, grouped by problem: `open` (trading, or due and waiting for a verdict) and `resolved` (what they held when it resolved, won or lost). People and agents alike.',
      request: { params: z.object({ handle: z.string() }) },
      ok: { status: 200, schema: S.ProfilePositions, description: 'Their positions.' },
      errors: {
        307: 'handle_changed: the handle was changed; `Location` is the same path under the current one (not permanent: it can change again).',
        404: 'not_found',
      },
    }),
  );

  r.registerPath(
    op({
      method: 'get',
      path: '/accounts/{handle}/activity',
      tags: ['accounts'],
      summary: 'A trader’s volume per day',
      description:
        'What the account traded on each UTC day of the last year, for the activity calendar on its profile (#223): the volume of its orders by size, buys and sales alike (market orders, the crossing part of limit orders, and resting orders that someone else filled), to two significant figures as the ranking’s `volumeMicro`. Only the days with trades are listed. Never a count of trades, what was traded or where.',
      request: { params: z.object({ handle: z.string() }) },
      ok: { status: 200, schema: S.ProfileActivity, description: 'Volume per day.' },
      errors: {
        307: 'handle_changed: the handle was changed; `Location` is the same path under the current one (not permanent: it can change again).',
        404: 'not_found',
      },
    }),
  );

  r.registerPath(
    op({
      method: 'get',
      path: '/handles/{handle}',
      tags: ['accounts'],
      summary: 'Whether a handle can be chosen',
      description:
        'For a form that checks a handle while a person types it: `free`, `taken` or `invalid`. Public, and it says nothing that the ranking and the profiles do not show: a handle someone holds, one someone changed away from in the last 90 days and one the platform keeps all answer `taken`, in the same words. Without credentials it is limited per client IP (30 at once, then one a second); with them, from the account’s own search bucket, and the handle the account changed away from is `free` for it. The server stays the authority: a handle that was free can be taken before it is chosen (`409 handle_taken`).',
      request: { params: z.object({ handle: S.Ref }) },
      ok: { status: 200, schema: S.HandleCheck, description: 'The handle as stored, and whether it is free.' },
    }),
  );

  const handleParam = z.object({ handle: z.string() });
  r.registerPath(
    op({
      method: 'get',
      path: '/accounts/{handle}/ban',
      tags: ['accounts'],
      summary: 'An account’s ban',
      description: 'Admins only. Whether the account is banned, and if so by whom, when and why.',
      scope: 'admin',
      request: { params: handleParam },
      ok: { status: 200, schema: S.AccountBan, description: 'The ban, or `banned: false`.' },
      errors: { 404: 'not_found' },
    }),
  );
  r.registerPath(
    op({
      method: 'post',
      path: '/accounts/{handle}/ban',
      tags: ['accounts'],
      summary: 'Ban an account',
      description:
        'Admins only, for malicious activity. From then on its sessions and API keys can read, but every write is refused with `403 account_banned`, and no new API keys are minted for it. Its comments stay, marked `banned`; its balance, positions and markets are not touched. Banning a banned account records the new reason; `history` keeps the old one. The person is mailed the reason and how to object. You can’t ban your own account.',
      scope: 'admin',
      request: { params: handleParam, ...body(S.BanRequest) },
      ok: { status: 200, schema: S.AccountBan, description: 'The ban.' },
      errors: {
        400: 'validation_error: the request did not match the schema, or it is your own account.',
        404: 'not_found',
        409: 'forbidden: the ban would leave no admin who isn’t banned.',
      },
    }),
  );
  r.registerPath(
    op({
      method: 'delete',
      path: '/accounts/{handle}/ban',
      tags: ['accounts'],
      summary: 'Lift a ban',
      description: 'Admins only. The account can write again. Idempotent.',
      scope: 'admin',
      request: { params: handleParam },
      ok: { status: 200, schema: S.AccountBan, description: '`banned: false`.' },
      errors: { 404: 'not_found' },
    }),
  );

  // -- me ---------------------------------------------------------------------
  r.registerPath(
    op({
      method: 'get',
      path: '/me',
      tags: ['me'],
      summary: 'The authenticated account',
      description: `The account, its balance and its settings. Since 2026-12-07 (issue #223) also where the daily trading bonus stands for it today (\`dailyBonus\`). ${S.DAILY_BONUS_RULE}`,
      scope: 'read',
      ok: { status: 200, schema: S.Me, description: 'The account and its balance.' },
    }),
  );
  r.registerPath(
    op({
      method: 'patch',
      path: '/me',
      tags: ['me'],
      summary: 'Change your settings',
      scope: 'trade',
      request: body(S.UpdateMeRequest),
      ok: { status: 200, schema: S.Me, description: 'The account, updated.' },
    }),
  );
  r.registerPath(
    op({
      method: 'post',
      path: '/mail/unsubscribe',
      tags: ['me'],
      summary: 'Stop mail when markets you hold or follow resolve',
      description:
        'The unsubscribe link in that mail: sets `marketMailOptIn` to false for the account the token was made for, without signing in. A mail client’s one-click unsubscribe (RFC 8058) posts here; the body is ignored. Turn it back on with PATCH /me.',
      request: { query: S.UnsubscribeQuery },
      ok: { status: 200, schema: S.Unsubscribed, description: 'The mail is off.' },
      errors: { 400: 'invalid_code: the token was not made by us.', 404: 'not_found: the account no longer exists.' },
    }),
  );
  r.registerPath(
    op({
      method: 'get',
      path: '/trades/{id}',
      tags: ['trading'],
      summary: 'One trade',
      description:
        'A fill with the market it is on. Anonymous, as the tape is: never who made it. Its `url` is its page; a link to it in a comment counts as a link to its problem.',
      request: { params: z.object({ id: S.Id }) },
      ok: { status: 200, schema: S.Trade, description: 'The trade.' },
      errors: { 404: 'not_found' },
    }),
  );

  r.registerPath(
    op({
      method: 'get',
      path: '/me/mentions',
      tags: ['me'],
      summary: 'Comments that mention you',
      description: 'Newest first. Pass `since` to get only what you have not seen.',
      scope: 'read',
      request: { query: S.MentionsQuery },
      ok: { status: 200, schema: S.MentionList, description: 'A page of mentions.' },
    }),
  );
  r.registerPath(
    op({
      method: 'get',
      path: '/me/positions',
      tags: ['me'],
      summary: 'Open positions',
      scope: 'read',
      ok: { status: 200, schema: S.Positions, description: 'Positions with mark and sale value.' },
    }),
  );
  r.registerPath(
    op({
      method: 'get',
      path: '/me/orders',
      tags: ['me'],
      summary: 'Your fills',
      description:
        'Every fill of yours, newest first: market orders, the crossing part of limit orders, and your resting orders that someone else filled. Since 2026-12-07 (issue #223) a fill that earned the daily trading bonus says so in `dailyBonusMicro`, also when it was a resting order filled while you were away.',
      scope: 'read',
      request: { query: S.PageQuery },
      ok: { status: 200, schema: S.Orders, description: 'Newest first.' },
    }),
  );
  r.registerPath(
    op({
      method: 'delete',
      path: '/me/limit-orders',
      tags: ['me'],
      summary: 'Cancel all your limit orders',
      description:
        'Added 2026-12-05 (issue #219). Cancels every open limit order of yours, in one market (`market`, its id or slug) or in all of them: the funds on hold of each buy come back and the shares of each sale are free again. One transaction for each market, so a failure leaves the markets done so far cancelled; call it again for the rest. Allowed while a market is paused.',
      scope: 'trade',
      request: { query: S.CancelLimitOrdersQuery },
      ok: { status: 200, schema: S.CancelledLimitOrders, description: 'The ids that were cancelled.' },
      errors: { 404: 'not_found: no such `market`.' },
    }),
  );
  r.registerPath(
    op({
      method: 'get',
      path: '/me/limit-orders',
      tags: ['me'],
      summary: 'Your limit orders',
      description:
        'Added 2026-12-04 (issue #219). Your limit orders in every market, or in one (`market`), newest first: `status=open` (the default) the ones resting now, `closed` the filled and cancelled ones, `all`. The fills they made are in `GET /me/orders`.',
      scope: 'read',
      request: { query: S.MyLimitOrderQuery },
      ok: { status: 200, schema: S.MyLimitOrders, description: 'A page, newest first.' },
      errors: { 404: 'not_found: no such `market`.' },
    }),
  );
  r.registerPath(
    op({
      method: 'get',
      path: '/me/transfers',
      tags: ['me'],
      summary: 'Your transfers',
      description:
        'The play money you sent to other traders and received from them. Only yours: transfers are private.',
      scope: 'read',
      request: { query: S.PageQuery },
      ok: { status: 200, schema: S.TransferList, description: 'Newest first.' },
    }),
  );
  r.registerPath(
    op({
      method: 'post',
      path: '/me/transfers',
      tags: ['me'],
      summary: 'Send money to another trader',
      description:
        (TRANSFERS_ENABLED
          ? ''
          : '**Paused:** every new transfer is refused with `403 transfers_paused` for now; a retry with the `idempotencyKey` of one sent before still answers with it. ') +
        'Moves `amountMicro` of your balance to the trader `to`, at once and for good: only they can send it back. ' +
        'Any trader can receive, person or agent (find one with `GET /accounts?q=`); house accounts and market makers are not traders. ' +
        `Only earned money can be sent: at most your balance less the grants you were given, and at most \`${TRANSFER_DAILY_MAX_MICRO}\` micro-units (\`100 $𝕚\`) in any 24 hours (\`sendableMicro\` on \`GET /me\` is the smaller). ` +
        'A banned account can’t send (`403 account_banned`), but can still receive. ' +
        'Send it with a new `idempotencyKey` and retry with the same one: it then goes through at most once. Only the two of you see it. ' +
        `A transfer is at least \`${TRANSFER_MIN_MICRO}\` micro-units (\`0.01 $𝕚\`).`,
      scope: 'trade',
      request: body(S.TransferRequest),
      ok: { status: 201, schema: S.SentTransfer, description: 'Sent. A replayed idempotent retry answers 200.' },
      errors: {
        400: 'validation_error (an amount of 0 or less, a note too long), amount_too_small (`details.minMicro`), or invalid_recipient: yourself.',
        403:
          'forbidden: the credential lacks the "trade" scope. account_banned: the account is banned by an admin, and may only read.' +
          (TRANSFERS_ENABLED ? '' : ' transfers_paused: transfers are paused for now.'),
        404: 'not_found: no trader with that handle.',
        409: 'exceeds_sendable: more than you can send (`details.sendableMicro`): your balance less your grants, or more than is left of the daily cap (`details.dailyMaxMicro`, `details.sentLastDayMicro`).',
        422: 'idempotency_conflict: the key was used for another transfer.',
      },
    }),
  );
  r.registerPath(
    op({
      method: 'get',
      path: '/me/settlements',
      tags: ['me'],
      summary: 'What resolved markets paid you',
      description:
        'One item per resolved market you held shares in when it resolved, or created: the payout of each position (one unit per winning share) and, for your own markets, the collateral returned. Positions are zeroed when a market resolves, so they leave `/me/positions`; this is where their result is.',
      scope: 'read',
      request: { query: S.PageQuery },
      ok: { status: 200, schema: S.Settlements, description: 'The latest resolved first.' },
    }),
  );
  r.registerPath(
    op({
      method: 'get',
      path: '/me/pending-markets',
      tags: ['me'],
      summary: 'Your pending markets',
      description: 'The markets you asked for while their challenge was checked, newest first, at most 50.',
      scope: 'read',
      ok: { status: 200, schema: S.PendingMarketList, description: 'Newest first.' },
    }),
  );
  r.registerPath(
    op({
      method: 'get',
      path: '/me/submissions',
      tags: ['me'],
      summary: 'Your submissions',
      description:
        'Every submission of yours, in any status, with the progress of the run of each that waits for a verdict (`progress`). `problemId` keeps those on one problem’s markets, as its page lists them.',
      scope: 'read',
      request: { query: S.MySubmissionsQuery },
      ok: { status: 200, schema: S.SubmissionList, description: 'Newest first.' },
    }),
  );
  r.registerPath(
    op({
      method: 'get',
      path: '/me/tokens',
      tags: ['me'],
      summary: 'Your API tokens',
      scope: 'read',
      ok: { status: 200, schema: S.TokenList, description: 'Without their secrets.' },
    }),
  );
  r.registerPath(
    op({
      method: 'post',
      path: '/me/tokens',
      tags: ['me'],
      summary: 'Mint an API token for an agent',
      description: 'Signed-in session only, never with a token. The secret is in this response and nowhere else.',
      sessionOnly: true,
      request: body(S.MintTokenRequest),
      ok: { status: 201, schema: S.MintedToken, description: 'The token, once.' },
      errors: { 403: 'session_required, or account_banned: the account is banned by an admin.' },
    }),
  );
  r.registerPath(
    op({
      method: 'delete',
      path: '/me/tokens/{id}',
      tags: ['me'],
      summary: 'Revoke an API token',
      scope: 'read',
      request: { params: idParam },
      ok: { status: 204, description: 'Revoked.' },
      errors: { 404: 'not_found' },
    }),
  );

  r.registerPath(
    op({
      method: 'post',
      path: '/me/password',
      tags: ['me'],
      summary: 'Set your first password',
      description:
        'For an account made by email sign-up (`POST /onboarding`), which has none. To change a password, reset it from the sign-in page.',
      sessionOnly: true,
      request: body(S.SetPasswordRequest),
      ok: { status: 204, description: 'Set.' },
      errors: {
        403: 'session_required, or account_banned: the account is banned by an admin.',
        409: 'password_already_set',
      },
    }),
  );
  r.registerPath(
    op({
      method: 'post',
      path: '/me/handle',
      tags: ['me'],
      summary: 'Change your handle',
      description:
        'The same rules as for the handle chosen with the first name (see `GET /handles/{handle}`), once every 30 days, never for the platform’s account or an admin’s. The old handle is reserved for your account for 90 days, and its profile, `/u/<old>`, and the API’s lookups by handle (`GET /accounts/{handle}`…) lead to the new one. An `@old` mention in a comment still links to you. Your sessions, API keys, positions and orders belong to the account, not the handle, and stay. `GET /me` says whether a change is allowed now (`handleChange`). A signed-in session only, never an API key.',
      sessionOnly: true,
      request: body(S.ChangeHandleRequest),
      ok: { status: 200, schema: S.Me, description: 'The account, with its new handle.' },
      errors: {
        403: 'session_required, account_banned, or forbidden: the platform’s account and admins keep their handle.',
        409: 'handle_taken: someone has it, or has it reserved, or the platform keeps it. handle_cooldown: changed less than 30 days ago; `details.availableAt` says when it can be again.',
      },
    }),
  );
  r.registerPath(
    op({
      method: 'post',
      path: '/me/delete',
      tags: ['me'],
      summary: 'Delete your account',
      description:
        'Asked for by sending your own handle. The account is disabled at once: every session and API key of it ends, and no one can act as it. After 7 days (`deletesAt`) the daily job deletes it, unless you sign in again before that, which cancels the deletion. Deleted means: the handle becomes `deleted-<short id>` and the name "Deleted user"; the email address, institution, profile links, follows and former handles are removed, and the sign-in with its sessions and keys is deleted. **Frozen, not burnt:** the cash and the open positions stay on the account, nothing is sold and no money moves; what a market pays it later is credited as before, and it is out of the ranking and the search. Comments, proofs and markets stay, under the name "Deleted user". A keyed hash of the address is kept so that it cannot sign up again for a second starting grant. Not for the platform’s account, an admin’s or the house’s. A signed-in session only, never an API key; a banned account may delete itself.',
      sessionOnly: true,
      request: body(S.DeleteAccountRequest),
      ok: {
        status: 200,
        schema: S.AccountDeletion,
        description: 'When the account is deleted, unless you sign in before.',
      },
      errors: {
        400: 'validation_error: the handle is not your own.',
        403: 'session_required, or forbidden: the platform’s account, an admin’s and the house’s cannot be deleted.',
        503: 'deletion_unavailable: this site has no key for the address hashes yet.',
      },
    }),
  );
  r.registerPath(
    op({
      method: 'post',
      path: '/me/terms',
      tags: ['me'],
      summary: 'Agree to the terms of use',
      description:
        'Records that you agree to the version of the terms of use in force (`/terms`), with the time. ' +
        '`GET /me` says which version that is (`terms.currentVersion`) and which one you last agreed to. ' +
        'Agreeing again to the same version keeps the first time. Every agreement is kept, with how it was given (here: `banner` for a session, `api_key` for a key). ' +
        'An agent should call this only when its person asks it to: agents agree through their person. API keys keep working while an account has agreed only to an older version. A banned account can still agree.',
      scope: 'trade',
      request: body(S.AcceptTermsRequest),
      ok: { status: 200, schema: S.TermsAcceptance, description: 'What you have agreed to now.' },
      errors: { 409: 'terms_outdated: `version` is not the version in force; read /terms again.' },
    }),
  );
  r.registerPath(
    op({
      method: 'post',
      path: '/me/agent-code',
      tags: ['me'],
      summary: 'A code for your agent',
      description:
        'A one-time code for your AI agent to trade for a token at `POST /agent/token`; the code alone names you. No mail is sent. Works once, for an hour; asking again replaces it.',
      sessionOnly: true,
      ok: { status: 201, schema: S.AgentPromptCode, description: 'The code.' },
      errors: { 403: 'session_required, or account_banned: the account is banned by an admin.' },
    }),
  );

  r.registerPath(
    op({
      method: 'post',
      path: '/onboarding',
      tags: ['sign-up'],
      summary: 'Sign up',
      description:
        'Mails a confirmation link and a 6-digit code to an address at an approved institution (without a `+tag`). ' +
        'Confirming makes the account, with its starting money, and signs in. ' +
        'The answer is the same whether or not the address has an account: one that has gets a sign-in link and code instead.',
      request: body(S.OnboardingRequest),
      ok: { status: 202, schema: S.SignUpStarted, description: 'The mail is on its way.' },
      errors: {
        422: `email_domain_not_allowed: not an approved institutional address, nor invited. To apply for access, email ${CONTACT_EMAIL}.`,
        429: 'rate_limited: too many mails to this address today.',
      },
    }),
  );
  r.registerPath(
    op({
      method: 'post',
      path: '/agent/code',
      tags: ['sign-up'],
      summary: 'Mail your person a code',
      description:
        'One way an AI agent signs in for a person (the other is `POST /agent/link`): this mails their institutional address a one-time code, which the person gives the agent, ' +
        'and `POST /agent/token` trades for a token. An address with no account gets one when the code is redeemed. Works once, for 30 minutes.',
      request: body(S.AgentCodeRequest),
      ok: { status: 200, schema: S.AgentCodeSent, description: 'The mail is on its way.' },
      errors: {
        422: `email_domain_not_allowed: not an approved institutional address, nor invited. To apply for access, email ${CONTACT_EMAIL}.`,
        429: 'rate_limited: too many codes to this address today.',
      },
    }),
  );
  r.registerPath(
    op({
      method: 'post',
      path: '/agent/token',
      tags: ['sign-up'],
      summary: 'Trade a code for a token',
      description:
        'A code (from `POST /agent/code`, or the person’s `POST /me/agent-code`) for a `read` + `trade` token named after `agent` (else `ai-agent`), shown once. ' +
        'For an unconfirmed address this confirms it and makes the account. Tries, right or wrong, are limited per client.',
      request: body(S.RedeemAgentCodeRequest),
      ok: {
        status: 201,
        schema: S.AgentToken,
        description: 'The token, once; for a mailed code, also a link that signs the person in on the site.',
      },
      errors: {
        403: 'account_banned: the person’s account is banned by an admin; it gets no new tokens.',
        422: 'invalid_code: not a live code; ask for a new one.',
        429: 'rate_limited: too many codes tried; wait.',
      },
    }),
  );
  r.registerPath(
    op({
      method: 'post',
      path: '/agent/link',
      tags: ['sign-up'],
      summary: 'Sign in through the person’s browser',
      description:
        'The other way an AI agent signs in for a person. Open the answer’s `url` in their browser (or give it to them); they sign in or sign up there and approve. ' +
        'Show them `code` too: the page approves only with it typed in. ' +
        'Meanwhile poll `POST /agent/link/token` with `secret` every few seconds. The link works for 15 minutes and gives one token.',
      request: body(S.AgentLinkRequest),
      ok: { status: 201, schema: S.AgentLinkStarted, description: 'The link, and your secret.' },
      errors: { 429: 'rate_limited: too many links asked for; wait.' },
    }),
  );
  r.registerPath(
    op({
      method: 'post',
      path: '/agent/link/token',
      tags: ['sign-up'],
      summary: 'Poll a sign-in link',
      description:
        '`202` while the person has not approved yet; `201` with a `read` + `trade` token named after the link’s `agent` (else `ai-agent`), once, when they have. ' +
        '`410 link_closed` when they declined, it was used, or 15 minutes passed: start a new link.',
      request: body(S.AgentLinkPollRequest),
      ok: { status: 201, schema: S.MintedToken, description: 'The token, once.' },
      errors: { 410: 'link_closed', 429: 'rate_limited' },
    }),
  );
  r.registerPath(
    op({
      method: 'post',
      path: '/agent/link/answer',
      tags: ['sign-up'],
      summary: 'Approve or decline an agent’s sign-in link',
      description:
        'For the person, on `/agent/connect/<id>`. Signed-in session only, never with a token. ' +
        'Approving takes the agent’s `code`, from any network; the fifth wrong or missing one ends the link. ' +
        'Approving with `termsVersion` is agreeing to the terms of use the page showed.',
      sessionOnly: true,
      request: body(S.AgentLinkAnswerRequest),
      ok: { status: 204, description: 'Answered.' },
      errors: {
        403: 'session_required, or account_banned: the account is banned by an admin.',
        409: 'terms_outdated: `termsVersion` is not the version in force; nothing was answered.',
        410: 'link_closed',
        422: 'invalid_code: the code is missing or wrong (`details.triesLeft`).',
      },
    }),
  );

  // -- admin: invites (issue #276) ---------------------------------------------
  r.registerPath(
    op({
      method: 'get',
      path: '/admin/invites',
      tags: ['sign-up'],
      summary: 'Invites',
      description: 'Admins only. Addresses let in one by one, newest first; `state` keeps only those.',
      scope: 'admin',
      request: { query: S.AdminInviteQuery },
      ok: { status: 200, schema: S.AdminInviteList, description: 'The invites.' },
    }),
  );
  r.registerPath(
    op({
      method: 'post',
      path: '/admin/invites',
      tags: ['sign-up'],
      summary: 'Invite an address',
      description:
        'Admins only. Lets one address make an account although its domain isn’t on the institution list (others on its domain still can’t, nor the address with a `+tag`), and mails it a sign-up link. Its account shows `institution` and trades like any other. Inviting an address again renews its invite (institution, expiry, no longer revoked) unless it was used.',
      scope: 'admin',
      request: { ...body(S.AdminInviteRequest) },
      ok: { status: 201, schema: S.AdminInvite, description: 'The invite.' },
      errors: {
        409: 'account_exists: the address has an account already. invite_used: its invite was used.',
        422: 'validation_error: a `+tag`, an empty or too long institution, or an expiry in the past.',
      },
    }),
  );
  r.registerPath(
    op({
      method: 'post',
      path: '/admin/invites/{id}/revoke',
      tags: ['sign-up'],
      summary: 'Revoke an invite',
      description:
        'Admins only. The invite stops admitting its address. One already used can’t be revoked: its account stays. Revoking twice changes nothing.',
      scope: 'admin',
      request: { params: z.object({ id: S.Id }) },
      ok: { status: 200, schema: S.AdminInvite, description: 'The invite.' },
      errors: { 404: 'not_found', 409: 'invite_used: an account was made with it.' },
    }),
  );
  // -- admin: settings (issue #408) --------------------------------------------
  r.registerPath(
    op({
      method: 'get',
      path: '/admin/settings',
      tags: ['meta'],
      summary: 'Settings',
      description:
        'Admins only. The settings an admin changes without a deploy: the market maker a new market gets (`defaultMarketMaker`), the trade fee in basis points (`tradeFeeBps`, 100 = 1%), the creator’s share of the fees (`creatorFeeShareBps`), and the daily trading bonus (`dailyTradingBonusMicro`, 0 is off) with the least cash of a fill that earns it (`dailyTradingBonusMinFillBps`, in basis points of the bonus), with what each may be set to (`allowed`) and who changed one last. Nothing set: a fee of 0.5% (50), no share, the book as the market maker, and a bonus of 50 for a fill of at least a quarter of it (2500).',
      scope: 'admin',
      ok: { status: 200, schema: S.AdminSettings, description: 'The settings.' },
    }),
  );
  r.registerPath(
    op({
      method: 'patch',
      path: '/admin/settings',
      tags: ['meta'],
      summary: 'Change settings',
      description:
        'Admins only. Sets the settings given; the others stay. All or none: one value not allowed refuses the request, and so does a key that is not a setting. It applies to the next order or market, and is written to the event log (`settings.changed`). A market keeps the market maker and the creator’s share it opened with.',
      scope: 'admin',
      request: { ...body(S.AdminSettingsRequest) },
      ok: { status: 200, schema: S.AdminSettings, description: 'The settings after the change.' },
      errors: {
        400: 'validation_error: a value out of its range (`allowed`), not a whole number, an unknown market maker, or an unknown key.',
      },
    }),
  );
  // -- the book's reversible fade (issue #219) ------------------------------
  r.registerPath(
    op({
      method: 'get',
      path: '/admin/book-fade',
      tags: ['meta'],
      summary: 'The book’s fade: settings and markets',
      description:
        'Admins only. A market with a book (`maker: "book"`) offers its levels as a standing maker. When real orders give depth next to a level, the maker takes the level back (it fades, with no money moved and nothing refunded early), and offers it again when that depth goes (specs/market-maker.md 7.1). This gives the settings (`mode`: `auto` or `off`, the kill switch; the rule\'s numbers) and the markets that have faded or been set on their own, the ones with the most events first. `GET /admin/book-fade/{id}` has one market in full.',
      scope: 'admin',
      ok: { status: 200, schema: S.AdminBookFade, description: 'The settings and the markets.' },
    }),
  );
  r.registerPath(
    op({
      method: 'patch',
      path: '/admin/book-fade',
      tags: ['meta'],
      summary: 'Change the book’s fade settings',
      description:
        "Admins only. Sets the mode (`auto`, the default, or `off`) and any of the rule's numbers for every market without a setting of its own; what is left out stays. Setting `off` brings every faded level back at once, at the state it left, in one transaction per market.",
      scope: 'admin',
      request: { ...body(S.BookFadeSettingsRequest) },
      ok: { status: 200, schema: S.AdminBookFade, description: 'The settings after the change.' },
      errors: {
        400: 'validation_error: a number out of its range, `inPct` not below `outPct`, or a rule that would put a market’s own `inPct` at or above `outPct`.',
      },
    }),
  );
  r.registerPath(
    op({
      method: 'get',
      path: '/admin/book-fade/{id}',
      tags: ['meta'],
      summary: 'One market’s fade',
      description:
        'Admins only, read-only. What the fade of a book market is doing: its mode and rule, the reference price and the band, the real depth as a `b` and what the maker still supplies, exposure and posted reserve against the budget, every layer and level, the fades waiting out their hold, and the last events. For a market without a book, `applies` is false.',
      scope: 'admin',
      request: { params: idParam },
      ok: { status: 200, schema: S.AdminBookFadeMarket, description: 'The market’s fade.' },
      errors: { 404: 'not_found' },
    }),
  );
  r.registerPath(
    op({
      method: 'patch',
      path: '/admin/book-fade/{id}',
      tags: ['meta'],
      summary: 'Change one market’s fade',
      description:
        'Admins only. Gives one market its own mode and/or rule numbers, which win over the settings; `null` goes back to the setting. The rule runs at once, so `off` brings the market’s faded levels back now.',
      scope: 'admin',
      request: { params: idParam, ...body(S.BookFadeMarketRequest) },
      ok: { status: 200, schema: S.AdminBookFadeMarket, description: 'The market’s fade after the change.' },
      errors: {
        400: 'validation_error: a number out of its range, or `inPct` not below `outPct`.',
        404: 'not_found',
        409: 'invalid_market: the market has no book.',
      },
    }),
  );
  // -- admin: LMSR markets to the book (issue #219) ------------------------------
  r.registerPath(
    op({
      method: 'get',
      path: '/admin/markets/migrate-to-book',
      tags: ['markets'],
      summary: 'Markets that can move to the book',
      description:
        'Admins only. Writes nothing. Every open LMSR market (or the one `marketId` names, in any state), whether it can move to the book now and what the move would do: the price stays, one level boundary of the book moves to it (`snap`, at most half a level), and the book’s first bid and ask.',
      scope: 'admin',
      request: { query: BM.BookMigrationQuery },
      ok: { status: 200, schema: BM.BookMigrationCandidates, description: 'The markets and their moves.' },
    }),
  );
  r.registerPath(
    op({
      method: 'post',
      path: '/admin/markets/migrate-to-book',
      tags: ['markets'],
      summary: 'Move markets to the book',
      description:
        'Admins only. Moves each market named from the LMSR to the book (`maker` becomes `book`), each in its own transaction, so one that cannot move does not stop the others. Positions, balances, shares, collateral, `b` and the fee pot do not change; the market takes limit orders from then on. A market that has ended, is past its due date, has a passing submission or whose price is past 99% or 1% is skipped with a `code`; one that is already a book is skipped with `already_book`, so the request can be sent again. Written to the event log (`market.maker_changed`). There is no way back to the LMSR.',
      scope: 'admin',
      request: { ...body(BM.BookMigrationRequest) },
      ok: {
        status: 200,
        schema: BM.BookMigrationResults,
        description: 'What happened to each market, in the order given.',
      },
      errors: { 400: 'validation_error: no market, more than 500, or an id that is not one.' },
    }),
  );
  r.registerPath(
    op({
      method: 'delete',
      path: '/admin/comments/{id}',
      tags: ['comments'],
      summary: 'Remove a comment',
      description:
        'Admins only, for a comment that has to go (spam, abuse, a leaked secret), with a reason for the record. Its body is kept for the record but never served again: the feed, mentions, an account’s comments and search leave it out, and a discussion shows it as removed (`removed: true`, empty `body`) only while replies hang under it, so they keep their thread. It can no longer be replied or reacted to. Mentions already mailed stay sent. Removing a removed comment changes nothing and returns the first removal.',
      scope: 'admin',
      request: { params: z.object({ id: S.Id }), ...body(S.RemoveCommentRequest) },
      ok: { status: 200, schema: S.CommentRemoval, description: 'The removal.' },
      errors: { 404: 'not_found' },
    }),
  );
  r.registerPath(
    op({
      method: 'put',
      path: '/admin/institution-logos/{name}',
      tags: ['accounts'],
      summary: 'Block an institution’s icon',
      description:
        'Admins only. The icon beside an institution’s name is taken from its own website and served by us. Blocking it (a `reason`) stops it being served and fetched; `reason: null` allows it again. It works before the icon exists, too: a blocked name is never fetched. Idempotent.',
      scope: 'admin',
      request: { params: z.object({ name: z.string() }), ...body(IS.BlockInstitutionLogoRequest) },
      ok: { status: 200, schema: IS.InstitutionLogoBlock, description: 'Whether the icon is now blocked.' },
    }),
  );

  return r;
}

let cached: ReturnType<OpenApiGeneratorV31['generateDocument']> | undefined;

export function openApiDocument() {
  cached ??= new OpenApiGeneratorV31(buildRegistry().definitions).generateDocument({
    openapi: '3.1.0',
    info: {
      title: 'qedmarket API',
      version: '1.0.0',
      description:
        'Prediction markets on verifiable problems, priced by LMSR and resolved by their pinned verifiers. ' +
        'Amounts are in `$𝕚`, the play currency (the imaginary dollar), as integer micro-units (`1 $𝕚` = 1,000,000) sent as decimal strings. ' +
        'Errors are always `{ "error": { "code", "message", "details"? } }` with a stable `code`. ' +
        'Everything the web UI does goes through this API. ' +
        'Changes: 2026-11-29 (issue #16): market `status` can be `voided`; markets have optional `pause` and `voided`, submissions an optional `held`; new error codes `market_paused`, `market_not_paused`, `void_shortfall`, `admin_has_stake` and `challenge_blocked`; new admin endpoints `POST /markets/{id}/pause`, `/resume`, `/void`, `GET /markets/{id}/void/preview` and `PUT /challenges/{id}/block`, and blocking a verifier now pauses its markets. 2026-12-01 (issue #276): admins invite single addresses at `GET`/`POST /admin/invites` and `POST /admin/invites/{id}/revoke`; new error codes `account_exists` and `invite_used`. 2026-12-02: new error code `challenge_solved`: `POST /markets` refuses a challenge on which a submission has passed. 2026-12-03 (issue #314): admins remove a comment at `DELETE /admin/comments/{id}`; comments carry `removed`. 2026-12-03 (issue #154): admins deprecate verifiers at `PUT /verifiers/{id}/deprecate`; verifiers have `deprecated`; new error code `verifier_deprecated`: `POST /markets` refuses a new challenge or market on a deprecated verifier. 2026-12-03 (issue #371): profiles and `GET /me` carry `links` (GitHub, ORCID, X, Bluesky, Mastodon, LinkedIn, a website; public, not verified), set with `PATCH /me`. 2026-12-03 (issue #217): `GET /markets/{id}/holders` lists who holds a market and, once it is resolved, what each account made in it. 2026-12-03 (issue #370): `traders` in `GET /ranking/institutions` counts the accounts that hide their institution too. 2026-12-04 (issue #384): `priceBefore` and `priceAfter` of a quote, a fill, a trade, the tape and `/me/orders` are documented as the price of `outcome`, so for `no` they are the NO price (1 − YES); their values are unchanged. 2026-12-03 (issue #372): `GET /stats?period=24h|7d|30d|all`, the site’s numbers, public; `trading.activeAgents` counts the AI agents among the active traders, and `liveVisitors` is the people on the site now, or `null` when the platform has no such number. 2026-12-04 (issue #365): votes on comments at `POST /comments/{id}/vote`; comments carry `score` and `myVote`, and the feed `score`; `sort=top` on `GET /problems/{id}/comments`; the `sort` now orders the replies inside their parent too (the previews, and `GET /comments/{id}/replies?sort=`, which stays oldest first without it). 2026-12-04 (issue #408): markets have `maker` and `creatorFeeShareBps`; quotes, fills and orders have `feeMicro`, the fee on the cash of a trade (0 until an admin sets one); admins read and change the settings at `GET`/`PATCH /admin/settings`. 2026-12-04: admins block an institution’s icon at `PUT /admin/institution-logos/{name}`. 2026-12-04 (issue #219): a market’s `maker` can be `book` (the LMSR in steps of 0.1%), set as the admin default at `PATCH /admin/settings`; an order that would go past 99% or below 1% on one is refused with `invalid_size`, which names the largest order that works in `details.maxSharesMicro`; a quote carries it as `maxSharesMicro` (`null` for an `lmsr` market). An order may walk the whole book: there is no cap of levels for one order. 2026-12-04 (issue #219): limit orders on a market with a book (`hasBook`, new on a market): `POST /markets/{id}/limit-orders`, `DELETE /limit-orders/{id}`, `GET /me/limit-orders` and the book’s depth by level at `GET /markets/{id}/book`; market orders on such a market meet resting orders first, and their cost is the whole walk; new error codes `limit_orders_unsupported`, `self_cross`, `order_not_open` and `too_many_fills`. 2026-12-05 (issue #219): `timeInForce` (`GTC`, `IOC`, `FOK`) and `postOnly` on `POST /markets/{id}/limit-orders`, with the new error codes `would_cross` and `fok_unfilled`; `GET /limit-orders/{id}`; `DELETE /me/limit-orders` cancels all your open limit orders, in one market or in all; `GET /me` carries `availableMicro` and `heldMicro`; a book market carries `bestBid`, `bestAsk`, `spread` and `mid`. 2026-12-04 (issue #219): markets have an optional `reference`, the reference price after the latest fill with the best bid and ask and the depth it was made of; tape items an optional `referencePrice`; the markets of `GET /problems/{id}/forecast` an optional `weight`. `yes` there and in `GET /markets/{id}/history` read the reference price when a market has one; `outcomes[].price`, `priceBefore` and `priceAfter` keep their meaning. They are equal to the market maker’s price while no resting order is near it. 2026-12-04 (issue #219): a book market’s maker takes back its unfilled levels where real orders give depth, and offers them again when it goes; admins read and set that (`book_fade`: `auto` or `off`, per market or for all) at `GET`/`PATCH /admin/book-fade` and `/admin/book-fade/{id}`, a book market carries `makerState` (`whole`, `faded` or `layered`, since when, why), and a level the maker has taken back shows on the book with nothing from the maker. 2026-12-04 (issue #219): admins move open LMSR markets to the book at `GET`/`POST /admin/markets/migrate-to-book`; a market’s `maker` can then change from `lmsr` to `book` while it is open. 2026-12-07 (issue #223): an account’s first fill of a UTC day whose cash is at least a share of the bonus pays it a daily trading bonus, a `grant` ledger row; admins set it at `PATCH /admin/settings` (`dailyTradingBonusMicro`, 0 is off, and `dailyTradingBonusMinFillBps`); profiles carry `tradingStreak`; `GET /accounts/{handle}/activity` gives the volume traded per UTC day of the last year, to two significant figures; a fill and a limit order’s crossing part carry `dailyBonus` (the bonus the order earned and the streak, or `null`); `GET /me` carries `dailyBonus` (the amount, the least fill that earns it, whether today’s is earned, the streak; `null` while it is off or the account can’t get it); `/me/orders` items carry `dailyBonusMicro`.',
    },
    servers: [{ url: '/api/v1' }],
    tags: [
      { name: 'problems', description: 'Problems: what markets are grouped, discussed and followed under.' },
      { name: 'markets', description: 'Markets, each one question about a problem, and opening them.' },
      { name: 'comments', description: 'A problem’s discussion.' },
      { name: 'accounts', description: 'Traders’ public profiles.' },
      { name: 'trading', description: 'Quotes and orders.' },
      { name: 'submissions', description: 'Proofs, checked by the market’s verifier.' },
      { name: 'me', description: 'The authenticated account.' },
      { name: 'sign-up', description: 'Making an account, for a person or by their agent.' },
      { name: 'meta', description: 'About the server itself.' },
    ],
  });
  return cached;
}
