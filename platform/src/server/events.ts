import { getPool } from '@/db';
import { background } from './runtime';

/**
 * The global log, never a source of truth (acceptodds invariant 1.4).
 *
 * Two rules, both absolute:
 *
 *  1. **Never log a payload.** The table has no payload column and must not
 *     grow one: a payload makes the log a shadow copy that disagrees with the
 *     real tables.
 *  2. **A logging failure never raises into the caller.** A trade that
 *     succeeded and then failed to be logged is a successful trade.
 *
 * It writes on the pool, after the caller's commit, and the table has no
 * foreign keys, so a log write can never take a lock the engine holds.
 */
export type EventKind =
  | 'market.created'
  | 'market.pending'
  | 'market.resolved'
  | 'market.held'
  | 'market.paused'
  | 'market.resumed'
  | 'market.voided'
  | 'market.void_refused'
  | 'market.maker_changed'
  | 'order.placed'
  | 'transfer.sent'
  | 'account.created'
  | 'account.platform'
  | 'account.platform_handle_freed'
  | 'account.handle_changed'
  | 'account.deletion_requested'
  | 'account.deletion_cancelled'
  | 'account.deleted'
  | 'account.admin'
  | 'account.admin_revoked'
  | 'account.banned'
  | 'account.unbanned'
  | 'challenge.created'
  | 'problem.created'
  | 'verifier.created'
  | 'verifier.official'
  | 'verifier.replaced'
  | 'verifier.deprecated'
  | 'verifier.undeprecated'
  | 'submission.created'
  | 'submission.decided'
  | 'comment.posted'
  | 'comment.removed'
  | 'comment.mention_mailed'
  | 'onboarding.started'
  | 'token.minted'
  | 'terms.accepted'
  | 'invite.created'
  | 'invite.revoked'
  | 'invite.used'
  | 'settings.changed';

export function log(kind: EventKind, refs: { accountId?: string | null; marketId?: string | null } = {}): void {
  const pool = getPool();
  background(`events: ${kind}`, () =>
    pool.query('insert into events (kind, account_id, market_id) values ($1, $2, $3)', [
      kind,
      refs.accountId ?? null,
      refs.marketId ?? null,
    ]),
  );
}
