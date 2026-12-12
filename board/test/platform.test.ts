import { describe, expect, it } from 'vitest';
import { httpPlatform, PlatformError } from '../src/platform.ts';

function fakeFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>): typeof fetch {
  return (async (url: string, init?: RequestInit) => handler(String(url), init)) as unknown as typeof fetch;
}
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('BOARD-AC7: what the board asks the platform', () => {
  it('BOARD-AC7 asks GET /api/v1/me with the key as a bearer token, and reads handle, scopes and banned', async () => {
    let seen: { url: string; auth: string | null } | undefined;
    const platform = httpPlatform('https://platform.example/', fakeFetch((url, init) => {
      seen = { url, auth: new Headers(init?.headers).get('authorization') };
      return json(200, { id: 'x', handle: 'ada', scopes: ['read'], banned: false, balanceMicro: '1' });
    }));
    expect(await platform.me('secret-key')).toEqual({ handle: 'ada', scopes: ['read'], banned: false });
    expect(seen).toEqual({ url: 'https://platform.example/api/v1/me', auth: 'Bearer secret-key' });
  });

  it('BOARD-AC7 says a key the platform refuses is invalid, and an unreachable platform is unavailable', async () => {
    const refused = httpPlatform('https://p.example', fakeFetch(() => json(401, { error: { code: 'unauthorized' } })));
    await expect(refused.me('k')).rejects.toMatchObject({ code: 'invalid_key' });
    const down = httpPlatform('https://p.example', fakeFetch(() => json(503, {})));
    await expect(down.me('k')).rejects.toMatchObject({ code: 'unavailable' });
    const unreachable = httpPlatform('https://p.example', fakeFetch(() => { throw new Error('connect ECONNREFUSED'); }));
    await expect(unreachable.me('k')).rejects.toBeInstanceOf(PlatformError);
  });

  it('BOARD-AC7 refuses an answer of an unexpected shape instead of guessing', async () => {
    const platform = httpPlatform('https://p.example', fakeFetch(() => json(200, { name: 'ada' })));
    await expect(platform.me('k')).rejects.toMatchObject({ code: 'unavailable' });
  });

  it('BOARD-AC10 reads an account’s public profile, and treats 404 as "no profile"', async () => {
    const platform = httpPlatform('https://p.example', fakeFetch((url) =>
      url.endsWith('/accounts/ada') ? json(200, { handle: 'ada', banned: true }) : json(404, {}),
    ));
    expect(await platform.profile('ada')).toEqual({ handle: 'ada', banned: true });
    expect(await platform.profile('nobody')).toBeNull();
  });
});
