import { describe, expect, it } from 'vitest';
import { refusal } from '@/components/orders';

describe('a refused order', () => {
  it('I48: after the session expired, says so and refreshes the page to offer signing in', () => {
    const expired = refusal(401, { error: { code: 'unauthorized', message: 'sign in required' } });
    expect(expired.result).toEqual({
      ok: false,
      code: 'unauthorized',
      text: 'You are signed out: your session has ended.',
    });
    expect(expired.refresh).toBe(true);
    expect(refusal(401, null).result.code).toBe('unauthorized');
  });

  it('keeps the idempotency key only for a retry after a 429 or a 5xx', () => {
    expect(refusal(429, { error: { code: 'rate_limited' } }).keepKey).toBe(true);
    // A gateway's 5xx can follow a committed order: the key stays, and the outcome is unknown (#78's review).
    for (const status of [500, 502, 503, 504]) {
      const failed = refusal(status, { error: { code: 'internal', message: 'bad gateway' } });
      expect([failed.keepKey, failed.unknown], String(status)).toEqual([true, true]);
    }
    const slipped = refusal(409, { error: { code: 'slippage_exceeded' } });
    expect([slipped.keepKey, slipped.refresh]).toEqual([false, false]);
    expect(refusal(400, { error: { code: 'odd', message: 'as the server says' } }).result.text).toBe(
      'as the server says',
    );
  });
});
