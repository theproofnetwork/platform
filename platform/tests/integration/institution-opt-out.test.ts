/**
 * Issue #370: every account's institution is shown, from the first sign-up (no threshold any more, #343's), unless
 * its person hides it on the account page. Hiding takes the person off the listing and the board, not out of the
 * institution's totals. Against a real Postgres.
 */
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { accounts } from '@/db/schema';
import { ranking } from '@/server/views';
import { api, personWithToken } from './api-client';
import { closePool, db, resetDatabase } from './helpers';

beforeEach(async () => {
  await resetDatabase();
}, 60_000);

afterAll(closePool);

type Person = Awaited<ReturnType<typeof personWithToken>>;
type Row = { handle: string; institution: string | null; institutionHidden: boolean };

async function at(p: Person, institution: string) {
  await db.update(accounts).set({ institution }).where(eq(accounts.id, p.account.id));
}

const rows = async (path = '/ranking') =>
  Object.fromEntries(((await api('GET', path)).body.items as Row[]).map((i) => [i.handle, i]));

describe('every institution shown, each person can hide theirs (#370)', () => {
  it('F-370-AC1: one account is enough: its institution is shown and has a board', async () => {
    const ada = await personWithToken('ada');
    await at(ada, 'Small College');
    expect((await rows()).ada).toMatchObject({ institution: 'Small College', institutionHidden: false });
    expect(Object.keys(await rows('/ranking?institution=Small%20College'))).toEqual(['ada']);
    expect((await api('GET', '/ranking/institutions')).body.items).toEqual([{ name: 'Small College', traders: 1 }]);
  });

  it('F-370-AC2: a new account shows it; turned off, the row hides it and leaves the board; on again, it is back', async () => {
    const ada = await personWithToken('ada');
    const bob = await personWithToken('bob');
    await at(ada, 'Small College');
    await at(bob, 'Small College');
    expect((await api('GET', '/me', { token: ada.token })).body).toMatchObject({
      showInstitution: true,
      institutionPublic: true,
    });

    const off = await api('PATCH', '/me', { token: ada.token, body: { showInstitution: false } });
    expect(off.status).toBe(200);
    expect(off.body).toMatchObject({ showInstitution: false, institutionPublic: false, institution: 'Small College' });
    const all = await rows();
    expect(all.ada).toMatchObject({ institution: null, institutionHidden: true });
    expect(all.bob).toMatchObject({ institution: 'Small College', institutionHidden: false });
    // Never which institution.
    expect(JSON.stringify(all.ada)).not.toContain('Small College');
    expect(Object.keys(await rows('/ranking?institution=Small%20College'))).toEqual(['bob']);
    // She still counts in its total: hiding takes her off the board, not out of the institution.
    expect((await api('GET', '/ranking/institutions')).body.items).toEqual([{ name: 'Small College', traders: 2 }]);
    // She still sees her own row on its board's view, not listed.
    const own = await ranking({ limit: 100, agents: true, institution: 'Small College', viewer: ada.account.id });
    expect(own.map((r) => r.handle)).toEqual(['bob']);

    await api('PATCH', '/me', { token: ada.token, body: { showInstitution: true } });
    expect((await rows()).ada).toMatchObject({ institution: 'Small College', institutionHidden: false });
  });

  it('F-370-AC3: an institution only hidden accounts are from has no board and isn’t listed', async () => {
    const ada = await personWithToken('ada');
    await at(ada, 'Tiny Institute');
    await api('PATCH', '/me', { token: ada.token, body: { showInstitution: false } });
    expect((await api('GET', '/ranking/institutions')).body.items).toEqual([]);
    expect(await rows('/ranking?institution=Tiny%20Institute')).toEqual({});
  });

  it('F-370-AC4: people who hide still count in the institution’s total, though its board lists only those who show it', async () => {
    const people = await Promise.all(['ada', 'bob', 'cyd'].map((name) => personWithToken(name)));
    for (const p of people) await at(p, 'Small College');
    const hide = (p: Person, on: boolean) => api('PATCH', '/me', { token: p.token, body: { showInstitution: on } });
    await hide(people[0], false);
    await hide(people[1], false);
    // Two of three hide: the institution still has three accounts, and a board with the one who shows it.
    expect((await api('GET', '/ranking/institutions')).body.items).toEqual([{ name: 'Small College', traders: 3 }]);
    expect(Object.keys(await rows('/ranking?institution=Small%20College'))).toEqual(['cyd']);
    // The two are still ranked among everyone: it is their institution that is left out.
    const all = await rows();
    expect(Object.keys(all).sort()).toEqual(['ada', 'bob', 'cyd']);
    expect(all.ada).toMatchObject({ institution: null, institutionHidden: true });
    expect(all.cyd).toMatchObject({ institution: 'Small College', institutionHidden: false });
    // All three hide: nobody shows it, so it has no board and is not listed, as before.
    await hide(people[2], false);
    expect((await api('GET', '/ranking/institutions')).body.items).toEqual([]);
    expect(await rows('/ranking?institution=Small%20College')).toEqual({});
    // Back on for one: the total is three again, not one.
    await hide(people[1], true);
    expect((await api('GET', '/ranking/institutions')).body.items).toEqual([{ name: 'Small College', traders: 3 }]);
  });
});
