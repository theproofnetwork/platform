import { OpenAPIRegistry, OpenApiGeneratorV31, type RouteConfig } from '@asteasolutions/zod-to-openapi';
import { z } from 'zod';
import * as S from './schemas';

/**
 * The OpenAPI 3.1 document for `/api/v1`, generated from the same Zod schemas
 * the handlers parse and validate with. Nothing here is hand-written JSON
 * Schema. When you add or change an endpoint, change it here too: a test
 * checks that every route file under `app/api/v1` has an operation here.
 */

type Scope = 'read' | 'trade';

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
    ok: { status: 200 | 201 | 204; schema?: z.ZodType; description: string };
    scope?: Scope;
    sessionOnly?: boolean;
    errors?: Partial<Record<400 | 401 | 403 | 404 | 409 | 413, string>>;
  },
): RouteConfig {
  const { ok, scope, sessionOnly, errors = {}, ...rest } = config;
  const responses: RouteConfig['responses'] = {
    [ok.status]: ok.schema
      ? { ...json(ok.schema, ok.description), headers: RATE_LIMIT_HEADERS }
      : { description: ok.description },
  };
  const all = {
    400: 'validation_error: the request did not match the schema.',
    ...(scope
      ? {
          401: 'unauthorized: missing, malformed or revoked credential.',
          403: `forbidden: the credential lacks the "${scope}" scope.`,
        }
      : { 401: 'unauthorized: a token was sent and it is invalid. (No token at all is fine.)' }),
    429: 'rate_limited: this credential’s bucket is empty. See Retry-After.',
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
      'A signed-in browser session (sign in with GitHub at /api/auth). Equivalent to the `read` and `trade` scopes. Writes must come from our own Origin.',
  });
  r.registerComponent('securitySchemes', 'bearer', {
    type: 'http',
    scheme: 'bearer',
    description:
      'An API token, `px_live_…`, minted by a signed-in person at POST /me/tokens. Scopes: `read` (the me endpoints), `trade` (everything that writes or spends credits). Every request with a token counts against its rate-limit bucket.',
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
      path: '/openapi.json',
      tags: ['meta'],
      summary: 'This document',
      ok: { status: 200, schema: z.record(z.string(), z.unknown()), description: 'OpenAPI 3.1.' },
    }),
  );

  // -- problems ---------------------------------------------------------------
  r.registerPath(
    op({
      method: 'get',
      path: '/problems',
      tags: ['problems'],
      summary: 'List problems',
      description: 'Newest first.',
      request: { query: S.PageQuery },
      ok: { status: 200, schema: S.ProblemList, description: 'A page of problems.' },
    }),
  );
  r.registerPath(
    op({
      method: 'post',
      path: '/problems',
      tags: ['problems'],
      summary: 'Create a problem',
      description:
        'Stores the statement, pinned to the resolver type’s current image, and queues its validation. It is `validating` until the resolver has checked the statement.',
      scope: 'trade',
      request: body(S.CreateProblemRequest),
      ok: { status: 201, schema: S.Problem, description: 'The problem.' },
      errors: { 409: 'slug_taken', 413: 'too_large: the statement is over the resolver type’s limit.' },
    }),
  );
  r.registerPath(
    op({
      method: 'get',
      path: '/problems/{id}',
      tags: ['problems'],
      summary: 'A problem',
      request: { params: idParam },
      ok: { status: 200, schema: S.Problem, description: 'The problem.' },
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
      description: 'Newest first.',
      request: { query: S.MarketListQuery },
      ok: { status: 200, schema: S.MarketList, description: 'A page of markets.' },
    }),
  );
  r.registerPath(
    op({
      method: 'post',
      path: '/markets',
      tags: ['markets'],
      summary: 'Open a market',
      description:
        'On an existing problem, or on a new one given inline. You pay `subsidyMicro`, which is the bounty and sets `b`. The market is `pending` until the problem is valid.',
      scope: 'trade',
      request: body(S.CreateMarketRequest),
      ok: { status: 201, schema: S.Market, description: 'The market.' },
      errors: {
        404: 'not_found: no such problem.',
        409: 'insufficient_balance, problem_not_valid or slug_taken.',
      },
    }),
  );
  r.registerPath(
    op({
      method: 'get',
      path: '/markets/{id}',
      tags: ['markets'],
      summary: 'A market',
      request: { params: idParam },
      ok: { status: 200, schema: S.Market, description: 'The market, with its problem and prices.' },
      errors: { 404: 'not_found' },
    }),
  );
  r.registerPath(
    op({
      method: 'post',
      path: '/markets/{id}/liquidity',
      tags: ['markets'],
      summary: 'Fund a market',
      description:
        'Adds credits to the market maker. `b` grows and no price moves. At resolution you get your pro rata share of what the maker has left.',
      scope: 'trade',
      request: { params: idParam, ...body(S.FundRequest) },
      ok: { status: 200, schema: S.Funded, description: 'The new `b` and what it cost.' },
      errors: { 404: 'not_found', 409: 'market_not_open or insufficient_balance.' },
    }),
  );
  r.registerPath(
    op({
      method: 'get',
      path: '/markets/{id}/orders',
      tags: ['markets'],
      summary: 'The price tape',
      description: 'Fills, oldest first.',
      request: { params: idParam, query: S.TapeQuery },
      ok: { status: 200, schema: S.Tape, description: 'A page of fills.' },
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
        'Prices the whole size, slippage included. Writes nothing. Advisory: an order is re-priced under the market lock, so pass the quoted cost as `maxCostMicro`.',
      request: { params: idParam, ...body(S.TradeRequest) },
      ok: { status: 200, schema: S.Quote, description: 'The quote.' },
      errors: { 404: 'not_found' },
    }),
  );
  r.registerPath(
    op({
      method: 'post',
      path: '/markets/{id}/orders',
      tags: ['trading'],
      summary: 'Place an order',
      description: 'Buy (positive `sharesMicro`) or sell (negative). Selling more than you hold is refused.',
      scope: 'trade',
      request: { params: idParam, ...body(S.OrderRequest) },
      ok: { status: 201, schema: S.Fill, description: 'The fill. A replayed idempotent retry answers 200.' },
      errors: {
        404: 'not_found',
        409: 'market_not_open, slippage_exceeded, insufficient_balance or insufficient_shares.',
      },
    }),
  );

  // -- submissions ------------------------------------------------------------
  r.registerPath(
    op({
      method: 'post',
      path: '/markets/{id}/submissions',
      tags: ['submissions'],
      summary: 'Submit a resolution',
      description:
        'For `lean`, a proof or disproof of the statement. Stored privately and checked by the resolver; the earliest accepted submission resolves the market.',
      scope: 'trade',
      request: { params: idParam, ...body(S.SubmitRequest) },
      ok: { status: 201, schema: S.Submission, description: 'The submission, queued for checking.' },
      errors: { 404: 'not_found', 409: 'market_not_open', 413: 'too_large' },
    }),
  );
  r.registerPath(
    op({
      method: 'get',
      path: '/submissions/{id}',
      tags: ['submissions'],
      summary: 'A submission',
      description: 'Its content is visible to its author, and to everyone once accepted.',
      request: { params: idParam },
      ok: { status: 200, schema: S.Submission, description: 'The submission.' },
      errors: { 404: 'not_found' },
    }),
  );

  // -- comments ---------------------------------------------------------------
  r.registerPath(
    op({
      method: 'get',
      path: '/markets/{id}/comments',
      tags: ['comments'],
      summary: 'A market’s discussion',
      description:
        'Top-level comments, newest first, keyset-paginated, with a preview of the replies under them. Fetch the rest of any comment’s replies from `/comments/{id}/replies`.',
      request: { params: idParam, query: S.CommentListQuery },
      ok: { status: 200, schema: S.CommentList, description: 'A page of comments.' },
      errors: { 404: 'not_found' },
    }),
  );
  r.registerPath(
    op({
      method: 'post',
      path: '/markets/{id}/comments',
      tags: ['comments'],
      summary: 'Comment, or reply',
      description:
        'Shown under your handle with your current stake in the market. `@handle` mentions an account: it shows in their `GET /me/mentions` and, unless they opted out, emails them.',
      scope: 'trade',
      request: { params: idParam, ...body(S.CommentRequest) },
      ok: { status: 201, schema: S.Comment, description: 'The comment.' },
      errors: { 404: 'not_found: no such market, or `parentId` is not a comment on it.' },
    }),
  );
  r.registerPath(
    op({
      method: 'get',
      path: '/comments/{id}/replies',
      tags: ['comments'],
      summary: 'A comment’s replies',
      description:
        'Direct replies, oldest first, after `after`, each with a preview of the replies under it. More remain while the comment’s `replyCount` exceeds what you have.',
      request: { params: z.object({ id: S.Id }), query: S.CommentRepliesQuery },
      ok: { status: 200, schema: S.CommentReplies, description: 'A page of replies.' },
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
      scope: 'read',
      request: { query: S.PageQuery },
      ok: { status: 200, schema: S.Orders, description: 'Newest first.' },
    }),
  );
  r.registerPath(
    op({
      method: 'get',
      path: '/me/submissions',
      tags: ['me'],
      summary: 'Your submissions',
      scope: 'read',
      request: { query: S.PageQuery },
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
      errors: { 403: 'session_required' },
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

  return r;
}

let cached: ReturnType<OpenApiGeneratorV31['generateDocument']> | undefined;

export function openApiDocument() {
  cached ??= new OpenApiGeneratorV31(buildRegistry().definitions).generateDocument({
    openapi: '3.1.0',
    info: {
      title: 'proofexchange API',
      version: '1.0.0',
      description:
        'Prediction markets on verifiable problems, priced by LMSR and resolved by a resolver image (Lean by default). ' +
        'Amounts are credits in integer micro-units (1 credit = 1,000,000) sent as decimal strings. ' +
        'Errors are always `{ "error": { "code", "message", "details"? } }` with a stable `code`. ' +
        'Everything the web UI does goes through this API.',
    },
    servers: [{ url: '/api/v1' }],
    tags: [
      { name: 'problems', description: 'Verifiable problems: statements pinned to a resolver image.' },
      { name: 'markets', description: 'Markets on problems, and funding them.' },
      { name: 'trading', description: 'Quotes and orders.' },
      { name: 'submissions', description: 'Proofs and disproofs, checked by the resolver.' },
      { name: 'me', description: 'The authenticated account.' },
      { name: 'meta', description: 'About the server itself.' },
    ],
  });
  return cached;
}
