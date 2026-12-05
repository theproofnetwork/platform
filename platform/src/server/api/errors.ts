import { EngineError, type EngineErrorCode } from '../errors';

/**
 * The public API's error codes. Every error the API returns has the shape
 * `{ error: { code, message, details? } }` with `code` from this list.
 *
 * **Stable.** Agents branch on these strings, so renaming or removing one is a
 * breaking change to `/api/v1`. Adding one is not.
 */
export const API_ERROR_CODES = [
  // from the engine (server/errors.ts)
  'not_found',
  'market_not_open',
  'market_already_resolved',
  'market_closed',
  'market_paused',
  'market_not_paused',
  'void_shortfall',
  'admin_has_stake',
  'challenge_blocked',
  'challenge_solved',
  'verifier_deprecated',
  'market_exists',
  'idempotency_conflict',
  'invalid_due_date',
  'invalid_collateral',
  'slug_taken',
  'invalid_size',
  'insufficient_balance',
  'market_gift_unavailable',
  'insufficient_shares',
  'slippage_exceeded',
  'invalid_market',
  'admin_cannot_trade',
  // limit orders (issue #219)
  'limit_orders_unsupported',
  'self_cross',
  'order_not_open',
  'too_many_fills',
  'would_cross',
  'fok_unfilled',
  // from the HTTP layer
  'validation_error',
  'unauthorized',
  'forbidden',
  'session_required',
  'account_banned',
  'rate_limited',
  'locator_conflict',
  'invalid_job',
  'quota_exhausted',
  'budget_exhausted',
  'too_many_runs',
  // snapshots of challenge and submission repositories (server/snapshots/)
  'repository_unreachable',
  'commit_not_found',
  'submodules_not_supported',
  'repository_too_large',
  'snapshot_failed',
  'snapshots_unavailable',
  'snapshots_busy',
  'too_many_snapshots',
  'challenge_being_checked',
  'verifier_not_ready',
  'verifier_unusable',
  'not_stalled',
  'not_copied',
  'challenge_invalid',
  'challenge_not_checked',
  'method_not_allowed',
  'internal_error',
  // sign-up and agent codes
  'email_domain_not_allowed',
  'password_already_set',
  'invalid_code',
  'link_closed',
  'source_private',
  // the terms of use (lib/terms.ts)
  'terms_outdated',
  // transfers (issue #70)
  'invalid_recipient',
  'amount_too_small',
  'exceeds_sendable',
  'transfers_paused',
  // uploaded exports (issue #33)
  'exports_unavailable',
  'exports_not_supported',
  'export_not_uploaded',
  'too_many_uploads',
  // invites (issue #276)
  'account_exists',
  'invite_used',
  // handles (issue #360)
  'handle_taken',
  'handle_cooldown',
  'handle_changed',
  // deleting an account (issue #360)
  'address_used',
  'deletion_unavailable',
] as const;

export type ApiErrorCode = (typeof API_ERROR_CODES)[number];

// Compile-time check that every engine code is also an API code.
const _engineCodesAreApiCodes: readonly ApiErrorCode[] = [] as EngineErrorCode[];
void _engineCodesAreApiCodes;

export class ApiError extends Error {
  readonly code: ApiErrorCode;
  readonly status: number;
  readonly details?: Record<string, unknown>;
  readonly headers?: Record<string, string>;

  constructor(
    status: number,
    code: ApiErrorCode,
    message: string,
    details?: Record<string, unknown>,
    headers?: Record<string, string>,
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
    this.headers = headers;
  }
}

const ENGINE_STATUS: Record<EngineErrorCode, number> = {
  not_found: 404,
  invalid_size: 400,
  market_not_open: 409,
  market_already_resolved: 409,
  market_closed: 409,
  market_paused: 409,
  market_not_paused: 409,
  void_shortfall: 409,
  admin_has_stake: 409,
  challenge_blocked: 422,
  challenge_solved: 422,
  verifier_deprecated: 422,
  market_exists: 409,
  market_gift_unavailable: 409,
  idempotency_conflict: 422,
  invalid_due_date: 400,
  invalid_collateral: 400,
  slug_taken: 409,
  insufficient_balance: 409,
  insufficient_shares: 409,
  slippage_exceeded: 409,
  invalid_market: 409,
  account_banned: 403,
  admin_cannot_trade: 403,
  limit_orders_unsupported: 409,
  self_cross: 409,
  order_not_open: 409,
  too_many_fills: 409,
  would_cross: 409,
  fok_unfilled: 409,
};

export function fromEngineError(err: EngineError): ApiError {
  return new ApiError(ENGINE_STATUS[err.code], err.code, err.message, err.details);
}
