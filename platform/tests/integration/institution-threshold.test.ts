/**
 * Issue #343: an account's institution is public only once more than 5 confirmed accounts are from it; until then
 * only its name and handle are shown, and the institution has no board. Against a real Postgres.
 */
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { user as authUser } from '@/db/auth-schema';
import { accounts } from '@/db/schema';
import { INSTITUTION_SHOWN_ABOVE } from '@/lib/ranking';
import { ranking } from '@/server/views';
import { api, personWithToken } from './api-client';
import { closePool, db, resetDatabase } from './helpers';

beforeEach(async () => {
  await resetDatabase();
}, 60_000);

afterAll(closePool);

type Person = Awaited<ReturnType<typeof personWithToken>>;

async function at(p: Person, institution: string) {
  await db.update(accounts).set({ institution }).where(eq(accounts.id, p.account.id));
}

async function people(prefix: string, n: number, institution: string) {
  const made: Person[] = [];
  for (let i = 0; i < n; i++) {
    const p = await personWithToken(`${prefix}${i}`);
    await at(p, institution);
    made.push(p);
  }
  return made;
}

type Row = { handle: string; institution: string | null };
const institutionsOn = async () =>
  Object.fromEntries(((await api('GET', '/ranking')).body.items as Row[]).map((i) => [i.handle, i.institution]));

describe('an institution shown only once more than 5 people are from it (#343)', () => {
  it('F-343-AC1: with 5 or fewer, each shows by name and handle only, and the institution has no board', async () => {
    expect(INSTITUTION_SHOWN_ABOVE).toBe(5);
    const few = await people('few', 5, 'Small College');
    const by = await institutionsOn();
    for (const p of few) expect(by[p.account.handle]).toBeNull();
    const board = await api('GET', '/ranking?institution=Small%20College');
    expect(board.status).toBe(200);
    // The same as for an institution that doesn't exist.
    expect(board.body.items).toEqual((await api('GET', '/ranking?institution=Nowhere')).body.items);
    expect(board.body.items).toEqual([]);
    expect((await api('GET', '/ranking/institutions')).body.items).toEqual([]);
    // Not even on the person's own view of the board, or of everyone's.
    expect(
      await ranking({ limit: 100, agents: true, institution: 'Small College', viewer: few[0].account.id }),
    ).toEqual([]);
    // The API says an institution is hidden, never which one.
    const items = (await api('GET', '/ranking')).body.items as (Row & { institutionHidden: boolean })[];
    const row = items.find((i) => i.handle === few[0].account.handle)!;
    expect(row).toMatchObject({ institution: null, institutionHidden: true });
    expect(JSON.stringify(items)).not.toContain('Small College');
    const own = await ranking({ limit: 100, agents: true, viewer: few[0].account.id });
    expect(own.find((r) => r.handle === few[0].account.handle)?.institution).toBeNull();
  });

  it('F-343-AC2: once a 6th confirmed account is from it, all of them show it and the board appears', async () => {
    const five = await people('p', 5, 'Small College');
    const sixth = await personWithToken('sixth');
    await at(sixth, 'Small College');
    const by = await institutionsOn();
    for (const p of [...five, sixth]) expect(by[p.account.handle]).toBe('Small College');
    const items = (await api('GET', '/ranking')).body.items as { institutionHidden: boolean }[];
    expect(items.every((i) => !i.institutionHidden)).toBe(true);
    expect((await api('GET', '/ranking?institution=Small%20College')).body.items).toHaveLength(6);
    expect((await api('GET', '/ranking/institutions')).body.items).toEqual([{ name: 'Small College', traders: 6 }]);
    expect((await api('GET', '/me', { token: sixth.token })).body.institutionPublic).toBe(true);
  });

  it('F-343-AC2: only confirmed accounts count, and never the house’s or the platform’s', async () => {
    const five = await people('p', 5, 'Small College');
    const unconfirmed = await personWithToken('unconfirmed');
    await at(unconfirmed, 'Small College');
    await db.update(authUser).set({ emailVerified: false }).where(eq(authUser.id, unconfirmed.account.userId!));
    const platform = await personWithToken('site');
    await at(platform, 'Small College');
    await db.update(accounts).set({ isPlatform: true }).where(eq(accounts.id, platform.account.id));
    // Five confirmed, one unconfirmed, the platform's: still hidden.
    const by = await institutionsOn();
    for (const p of five) expect(by[p.account.handle]).toBeNull();
    expect((await api('GET', '/ranking/institutions')).body.items).toEqual([]);
  });

  it('F-343-AC3: an account always sees its own institution on /me', async () => {
    const [alone] = await people('alone', 1, 'Tiny Institute');
    const me = await api('GET', '/me', { token: alone.token });
    expect(me.body.institution).toBe('Tiny Institute');
    // And that others don't see it yet.
    expect(me.body.institutionPublic).toBe(false);
    expect((await institutionsOn())[alone.account.handle]).toBeNull();
  });
});
