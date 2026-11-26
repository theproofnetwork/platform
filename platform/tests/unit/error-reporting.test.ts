import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { ERROR_MESSAGE_MAX, analyticsErrorMessage } from '@/lib/analytics';

const ORIGIN = 'https://proofexchange.org';

describe('analyticsErrorMessage', () => {
  it('cleans URLs in the message like page URLs', () => {
    expect(analyticsErrorMessage(`Failed to fetch ${ORIGIN}/api/v1/me?token=abc&page=2`, ORIGIN)).toBe(
      `Failed to fetch ${ORIGIN}/api/v1/me?page=2`,
    );
    expect(analyticsErrorMessage('GET https://other.example/x?key=s3cret failed', ORIGIN)).toBe(
      'GET https://other.example/x failed',
    );
  });

  it('masks email addresses and long tokens', () => {
    expect(analyticsErrorMessage('no account for jane.doe@uni.example', ORIGIN)).toBe('no account for [email]');
    expect(analyticsErrorMessage('bad token px_live_NEE2RN5YVcfDrg8R7LSy387aY9KuBmliEg8IZyod2j0', ORIGIN)).toBe(
      'bad token [token]',
    );
  });

  it('keeps ordinary messages as they are', () => {
    expect(analyticsErrorMessage("TypeError: Cannot read properties of undefined (reading 'x')", ORIGIN)).toBe(
      "TypeError: Cannot read properties of undefined (reading 'x')",
    );
  });

  it('never exceeds the length limit', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 2000 }), (s) => {
        expect(analyticsErrorMessage(s, ORIGIN).length).toBeLessThanOrEqual(ERROR_MESSAGE_MAX);
      }),
    );
  });
});
