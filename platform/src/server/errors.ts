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
  | 'void_too_large'
  | 'void_limit'
  | 'market_blocked'
  | 'account_in_debt'
  | 'verifier_unusable'
  | 'admin_has_stake'
  | 'challenge_blocked'
  | 'market_exists'
  | 'idempotency_conflict'
  | 'invalid_due_date'
  | 'slug_taken'
  | 'invalid_size'
  | 'insufficient_balance'
  | 'insufficient_shares'
  | 'slippage_exceeded'
  | 'invalid_market'
  | 'account_banned';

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
