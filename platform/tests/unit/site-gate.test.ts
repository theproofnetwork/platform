import { describe, expect, it } from 'vitest';
import { GATE_COOKIE, gateToken, siteGate, withCookie } from '@/server/site-gate';

const PASSWORD = 'correct horse';
const basic = (user: string, pw: string) => `Basic ${btoa(`${user}:${pw}`)}`;
const req = (path: string, headers: Record<string, string> = {}) =>
  new Request(`https://qedmarket.com${path}`, { headers });

describe('siteGate', () => {
  it('lets everything through without a password set', async () => {
    const r = req('/');
    const result = await siteGate(r, undefined);
    expect(result).toEqual({ pass: r });
  });

  it('asks for a password', async () => {
    const result = await siteGate(req('/markets'), PASSWORD);
    expect('refuse' in result).toBe(true);
    if ('refuse' in result) {
      expect(result.refuse.status).toBe(401);
      expect(result.refuse.headers.get('WWW-Authenticate')).toMatch(/^Basic /);
    }
  });

  it('refuses a wrong password', async () => {
    const result = await siteGate(req('/', { authorization: basic('x', 'wrong') }), PASSWORD);
    expect('refuse' in result).toBe(true);
  });

  it('accepts the password with any user name, sets a cookie and drops the Basic header', async () => {
    const result = await siteGate(req('/api/v1/me', { authorization: basic('anyone', PASSWORD) }), PASSWORD);
    expect('pass' in result).toBe(true);
    if ('pass' in result) {
      expect(result.pass.headers.get('authorization')).toBeNull();
      expect(result.setCookie).toContain(`${GATE_COOKIE}=${await gateToken(PASSWORD)}`);
      expect(result.setCookie).toMatch(/HttpOnly; Secure; SameSite=Lax/);
    }
  });

  it('accepts the cookie, and drops a Basic header the browser still sends', async () => {
    const token = await gateToken(PASSWORD);
    const result = await siteGate(
      req('/', { cookie: `a=b; ${GATE_COOKIE}=${token}`, authorization: basic('x', 'stale') }),
      PASSWORD,
    );
    expect('pass' in result).toBe(true);
    if ('pass' in result) {
      expect(result.setCookie).toBeUndefined();
      expect(result.pass.headers.get('authorization')).toBeNull();
    }
  });

  it('refuses a cookie made with another password', async () => {
    const result = await siteGate(req('/', { cookie: `${GATE_COOKIE}=${await gateToken('old')}` }), PASSWORD);
    expect('refuse' in result).toBe(true);
  });

  it('lets API keys through to the API only, untouched', async () => {
    const headers = { authorization: 'Bearer px_live_abc' };
    const api = await siteGate(req('/api/v1/markets', headers), PASSWORD);
    expect('pass' in api && api.pass.headers.get('authorization')).toBe('Bearer px_live_abc');
    expect('refuse' in (await siteGate(req('/markets', headers), PASSWORD))).toBe(true);
    expect('refuse' in (await siteGate(req('/api/v1/markets', { authorization: 'Bearer other' }), PASSWORD))).toBe(
      true,
    );
  });

  it('lets /healthz through', async () => {
    expect('pass' in (await siteGate(req('/healthz'), PASSWORD))).toBe(true);
  });

  it('checks the user name when one is set', async () => {
    const right = await siteGate(req('/', { authorization: basic('qed', PASSWORD) }), PASSWORD, 'qed');
    expect('pass' in right).toBe(true);
    if ('pass' in right) expect(right.setCookie).toContain(`${GATE_COOKIE}=${await gateToken(PASSWORD, 'qed')}`);
    const wrongUser = await siteGate(req('/', { authorization: basic('other', PASSWORD) }), PASSWORD, 'qed');
    expect('refuse' in wrongUser).toBe(true);
    const wrongPassword = await siteGate(req('/', { authorization: basic('qed', 'wrong') }), PASSWORD, 'qed');
    expect('refuse' in wrongPassword).toBe(true);
  });

  it('refuses a cookie from before the user name was set', async () => {
    const old = await gateToken(PASSWORD);
    expect('refuse' in (await siteGate(req('/', { cookie: `${GATE_COOKIE}=${old}` }), PASSWORD, 'qed'))).toBe(true);
    const current = await gateToken(PASSWORD, 'qed');
    expect('pass' in (await siteGate(req('/', { cookie: `${GATE_COOKIE}=${current}` }), PASSWORD, 'qed'))).toBe(true);
  });
});

describe('withCookie', () => {
  it('adds the cookie to the response', () => {
    const res = withCookie(new Response('ok', { headers: { 'x-a': '1' } }), 'site_gate=t');
    expect(res.headers.get('set-cookie')).toBe('site_gate=t');
    expect(res.headers.get('x-a')).toBe('1');
  });
});
