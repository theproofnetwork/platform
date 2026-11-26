import { describe, expect, it } from 'vitest';
import { placeholderFetch } from '@/placeholder-worker';

const env = { SITE_PASSWORD: 'pw', SITE_USER: 'qed' };
const basic = (user: string, pw: string) => `Basic ${btoa(`${user}:${pw}`)}`;

describe('placeholder Worker', () => {
  it('redirects www to the apex', async () => {
    const res = await placeholderFetch(new Request('https://www.qedmarket.com/markets?a=1'), env);
    expect(res.status).toBe(301);
    expect(res.headers.get('location')).toBe('https://qedmarket.com/markets?a=1');
  });

  it('asks for the login', async () => {
    const res = await placeholderFetch(new Request('https://qedmarket.com/'), env);
    expect(res.status).toBe(401);
  });

  it('points to staging after the login, with the cookie', async () => {
    const res = await placeholderFetch(
      new Request('https://qedmarket.com/', { headers: { authorization: basic('qed', 'pw') } }),
      env,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('set-cookie')).toContain('site_gate=');
    expect(await res.text()).toContain('https://staging.qedmarket.com');
  });

  it('answers 404 for other paths, and /healthz without the login', async () => {
    const other = await placeholderFetch(
      new Request('https://qedmarket.com/markets', { headers: { authorization: basic('qed', 'pw') } }),
      env,
    );
    expect(other.status).toBe(404);
    expect((await placeholderFetch(new Request('https://qedmarket.com/healthz'), env)).status).toBe(200);
  });
});
