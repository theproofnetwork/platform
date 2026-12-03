/**
 * Issue #220: a problem's embeddable view, `/embed/problems/<n>`: read-only, public, framable by any page, with no
 * cookie. Called as the route does, against a real Postgres.
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { GET } from '@/app/embed/problems/[slug]/route';
import { EMBED_POLICY } from '@/lib/embed';
import { personWithToken } from './api-client';
import { closePool, makeMarket, resetDatabase } from './helpers';

beforeEach(async () => {
  await resetDatabase();
}, 60_000);

afterAll(closePool);

const embed = (ref: string, query = '') =>
  GET(new Request(`http://test.local/embed/problems/${ref}${query}`), { params: Promise.resolve({ slug: ref }) });

describe('the embed route (#220)', () => {
  it('F-220-AC1: answers a problem with a page of its own, for any page to frame, with no cookie', async () => {
    const alice = await personWithToken('alice');
    await makeMarket(alice.account.id, 'collatz', 'Is Collatz true?');
    const res = await embed('100');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    expect(res.headers.get('content-security-policy')).toBe(EMBED_POLICY);
    expect(res.headers.get('x-robots-tag')).toBe('noindex');
    expect(res.headers.get('cache-control')).toBe('public, max-age=60');
    expect(res.headers.has('set-cookie')).toBe(false);
    const page = await res.text();
    expect(page).toContain('P100');
    expect(page).toContain('50%');
    expect(page).toContain('href="http://test.local/problems/100"');
    expect(page).not.toContain('<script');
  });

  it('F-220-AC2: shows the view, market and axes asked for, and ignores anything else', async () => {
    const alice = await personWithToken('alice');
    await makeMarket(alice.account.id, 'collatz', 'Is Collatz true?');
    expect(await (await embed('100', '?view=number')).text()).not.toContain('<svg');
    expect(await (await embed('100', '?view=timeline&axes=1')).text()).toContain('Price by due date');
    expect(await (await embed('100', '?view=nonsense&market=never&theme=dark')).text()).toContain('Price over time');
  });

  it('F-220-AC3: a problem that doesn’t exist is a 404', async () => {
    expect((await embed('999')).status).toBe(404);
    expect((await embed('not-a-problem')).status).toBe(404);
  });
});
