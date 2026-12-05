/**
 * One error shape for the whole platform. The `code` strings are part of the
 * public API contract: agents branch on them, so treat a change as breaking.
 */
export type EngineErrorCode =
  | 'not_found'
  | 'market_not_open'
  | 'market_already_resolved'
  | 'market_closed'
  | 'market_paused'
  | 'market_not_paused'
  | 'void_shortfall'
  | 'admin_has_stake'
  | 'challenge_blocked'
  | 'challenge_solved'
  | 'verifier_deprecated'
  | 'market_exists'
  | 'market_gift_unavailable'
  | 'idempotency_conflict'
  | 'invalid_due_date'
  | 'invalid_collateral'
  | 'slug_taken'
  | 'invalid_size'
  | 'insufficient_balance'
  | 'insufficient_shares'
  | 'slippage_exceeded'
  | 'invalid_market'
  | 'account_banned'
  | 'admin_cannot_trade'
  | 'limit_orders_unsupported'
  | 'self_cross'
  | 'order_not_open'
  | 'too_many_fills'
  | 'would_cross'
  | 'fok_unfilled';

export class EngineError extends Error {
  readonly code: EngineErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: EngineErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'EngineError';
    this.code = code;
    this.details = details;
  }
}
