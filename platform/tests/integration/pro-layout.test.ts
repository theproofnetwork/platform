/**
 * Issue #211: the problem page's pro layout is an account setting, off by default, read and set through `/me`.
 * Against a real Postgres.
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { api, personWithToken } from './api-client';
import { closePool, resetDatabase } from './helpers';

let alice: Awaited<ReturnType<typeof personWithToken>>;

beforeEach(async () => {
  await resetDatabase();
  alice = await personWithToken('alice');
});

afterAll(closePool);

describe('pro layout setting (#211)', () => {
  it('is off for a new account', async () => {
    const me = await api('GET', '/me', { token: alice.token });
    expect(me.status).toBe(200);
    expect(me.body.proLayout).toBe(false);
  });

  it('turns on and off through PATCH /me, and only that setting changes', async () => {
    const on = await api('PATCH', '/me', { token: alice.token, body: { proLayout: true } });
    expect(on.status).toBe(200);
    expect(on.body.proLayout).toBe(true);
    expect(on.body.mentionMailOptIn).toBe(true);
    expect(on.body.marketMailOptIn).toBe(true);
    expect((await api('GET', '/me', { token: alice.token })).body.proLayout).toBe(true);
    const off = await api('PATCH', '/me', { token: alice.token, body: { proLayout: false } });
    expect(off.body.proLayout).toBe(false);
  });

  it('takes a boolean only', async () => {
    const res = await api('PATCH', '/me', { token: alice.token, body: { proLayout: 'yes' } });
    expect(res.status).toBe(400);
  });
});
