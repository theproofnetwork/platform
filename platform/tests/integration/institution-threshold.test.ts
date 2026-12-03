/**
 * Issues #343 and #370: an account's institution is shown once at least N confirmed accounts are from it, N a setting
 * in the database (1 until an admin changes it, applied at once); until then only its name and handle are shown and
 * the institution has no board. A person can also hide theirs (`showInstitution`, on by default): they are then off
 * the board and shown without it, but still count in the institution's totals and in N. Against a real Postgres.
 */
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { user as authUser } from '@/db/auth-schema';
import { accounts } from '@/db/schema';
import { getInstitutionMinAccounts } from '@/server/settings';
import { ranking } from '@/server/views';
import { api, personWithToken } from './api-client';
import { closePool, db, resetDatabase } from './helpers';

let root: Person | null = null;

beforeEach(async () => {
  await resetDatabase();
  root = null;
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

/** An admin changes N through the API, as the dashboard does. The admin is an account too, with no institution. */
async function setMin(n: number) {
  if (!root) {
    root = await personWithToken('root', ['read', 'trade', 'admin']);
    // Its address would give it the institution of example.org, which would then count among the ones tested.
    await db.update(accounts).set({ institution: null }).where(eq(accounts.id, root.account.id));
  }
  const res = await api('PATCH', '/admin/settings', { token: root.token, body: { institutionMinAccounts: n } });
  expect(res.status).toBe(200);
}

type Row = {
  handle: string;
  institution: string | null;
  institutionHidden: boolean;
  institutionHiddenReason: 'person' | 'too_few' | null;
};
const rows = async () => ((await api('GET', '/ranking')).body.items as Row[]).filter((i) => i.handle !== 'root');
const institutionsOn = async () => Object.fromEntries((await rows()).map((i) => [i.handle, i.institution]));
const hide = (p: Person, on = false) => api('PATCH', '/me', { token: p.token, body: { showInstitution: on } });

describe('an institution shown once at least N people are from it (#343, #370)', () => {
  it('F-370-MIN1: nothing set, N is 1: a lone account shows its institution, and its board and listing appear', async () => {
    expect(await getInstitutionMinAccounts()).toBe(1);
    const [alone] = await people('alone', 1, 'Tiny Institute');
    expect((await institutionsOn())[alone.account.handle]).toBe('Tiny Institute');
    const all = await api('GET', '/ranking');
    expect(all.body.institutionMinAccounts).toBe(1);
    expect(all.body.items[0]).toMatchObject({ institutionHidden: false, institutionHiddenReason: null });
    expect(all.body.items).toHaveLength(1);
    expect((await api('GET', '/ranking?institution=Tiny%20Institute')).body.items).toHaveLength(1);
    expect((await api('GET', '/ranking/institutions')).body.items).toEqual([{ name: 'Tiny Institute', traders: 1 }]);
    expect((await api('GET', '/me', { token: alone.token })).body).toMatchObject({
      institution: 'Tiny Institute',
      institutionPublic: true,
      showInstitution: true,
    });
  });

  it('F-343-AC1, F-370-MIN2: with N = 3 and fewer accounts, each shows by name and handle only, and the institution has no board', async () => {
    await setMin(3);
    const few = await people('few', 2, 'Small College');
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
    // The API says an institution is hidden, why, and the number; never which institution.
    const res = await api('GET', '/ranking');
    expect(res.body.institutionMinAccounts).toBe(3);
    const row = (res.body.items as Row[]).find((i) => i.handle === few[0].account.handle)!;
    expect(row).toMatchObject({ institution: null, institutionHidden: true, institutionHiddenReason: 'too_few' });
    expect(JSON.stringify(res.body)).not.toContain('Small College');
    const own = await ranking({ limit: 100, agents: true, viewer: few[0].account.id });
    expect(own.find((r) => r.handle === few[0].account.handle)?.institution).toBeNull();
    // Their own /me still says it, and that others do not see it.
    expect((await api('GET', '/me', { token: few[0].token })).body).toMatchObject({
      institution: 'Small College',
      institutionPublic: false,
    });
  });

  it('F-370-MIN2: the Nth account makes them all show it, and the board appears', async () => {
    await setMin(3);
    const two = await people('p', 2, 'Small College');
    const third = await personWithToken('third');
    await at(third, 'Small College');
    const by = await institutionsOn();
    for (const p of [...two, third]) expect(by[p.account.handle]).toBe('Small College');
    expect((await rows()).every((i) => !i.institutionHidden)).toBe(true);
    expect((await api('GET', '/ranking?institution=Small%20College')).body.items).toHaveLength(3);
    expect((await api('GET', '/ranking/institutions')).body.items).toEqual([{ name: 'Small College', traders: 3 }]);
    expect((await api('GET', '/me', { token: third.token })).body.institutionPublic).toBe(true);
  });

  it('F-370-MIN3: changing N changes the result at once: no redeploy, no cache', async () => {
    const group = await people('g', 3, 'Mid College');
    expect(Object.values(await institutionsOn())).toEqual(['Mid College', 'Mid College', 'Mid College']);
    // Raised above the three: hidden on the very next request, everywhere it is shown.
    await setMin(4);
    expect(Object.values(await institutionsOn())).toEqual([null, null, null]);
    expect((await api('GET', '/ranking/institutions')).body.items).toEqual([]);
    expect((await api('GET', '/ranking?institution=Mid%20College')).body.items).toEqual([]);
    expect((await api('GET', '/me', { token: group[0].token })).body.institutionPublic).toBe(false);
    // Exactly the three: at least N, so shown again.
    await setMin(3);
    expect(Object.values(await institutionsOn())).toEqual(['Mid College', 'Mid College', 'Mid College']);
    expect((await api('GET', '/ranking?institution=Mid%20College')).body.items).toHaveLength(3);
    await setMin(1);
    expect((await api('GET', '/ranking/institutions')).body.items).toEqual([{ name: 'Mid College', traders: 3 }]);
  });

  it('F-343-AC2: only confirmed accounts count, and never the house’s or the platform’s', async () => {
    await setMin(3);
    const two = await people('p', 2, 'Small College');
    const unconfirmed = await personWithToken('unconfirmed');
    await at(unconfirmed, 'Small College');
    await db.update(authUser).set({ emailVerified: false }).where(eq(authUser.id, unconfirmed.account.userId!));
    const platform = await personWithToken('site');
    await at(platform, 'Small College');
    await db.update(accounts).set({ isPlatform: true }).where(eq(accounts.id, platform.account.id));
    // Two confirmed, one unconfirmed, the platform's: still under 3.
    const by = await institutionsOn();
    for (const p of two) expect(by[p.account.handle]).toBeNull();
    expect((await api('GET', '/ranking/institutions')).body.items).toEqual([]);
  });
});

describe('a person hides their institution (#370)', () => {
  it('F-370-MIN4: it is on by default, set through PATCH /me, and a person who hides it shows without it', async () => {
    const [ada, bob] = await people('p', 2, 'Example University');
    expect((await api('GET', '/me', { token: ada.token })).body.showInstitution).toBe(true);
    const off = await hide(ada);
    expect(off.status).toBe(200);
    expect(off.body).toMatchObject({
      showInstitution: false,
      institution: 'Example University',
      institutionPublic: false,
    });
    const items = await rows();
    // Hidden by the person: no name, and the reason is theirs, not the size.
    expect(items.find((i) => i.handle === ada.account.handle)).toMatchObject({
      institution: null,
      institutionHidden: true,
      institutionHiddenReason: 'person',
    });
    // The other one still shows it.
    expect(items.find((i) => i.handle === bob.account.handle)).toMatchObject({
      institution: 'Example University',
      institutionHidden: false,
    });
    expect(JSON.stringify(items.find((i) => i.handle === ada.account.handle))).not.toContain('Example University');
    // Back on: shown again.
    expect((await hide(ada, true)).body.institutionPublic).toBe(true);
    expect((await institutionsOn())[ada.account.handle]).toBe('Example University');
  });

  it('F-370-MIN5: a person who hides is off the institution’s board, even on their own view of it', async () => {
    const [ada, bob, cy] = await people('p', 3, 'Example University');
    await hide(ada);
    const board = (await api('GET', '/ranking?institution=Example%20University')).body.items as Row[];
    expect(board.map((i) => i.handle).sort()).toEqual([bob.account.handle, cy.account.handle].sort());
    // Ranked among those listed, from 1.
    expect((board as unknown as { rank: number }[]).map((i) => i.rank)).toEqual([1, 2]);
    const own = await ranking({ limit: 100, agents: true, institution: 'Example University', viewer: ada.account.id });
    expect(own.map((r) => r.handle)).not.toContain(ada.account.handle);
    // On everyone's board they are still ranked: it is their institution that is left out.
    expect((await rows()).map((i) => i.handle)).toContain(ada.account.handle);
  });

  it('F-370-MIN6: they still count in the totals: the institution’s number of accounts, and the minimum', async () => {
    await setMin(3);
    const [ada, bob, cy] = await people('p', 3, 'Example University');
    await hide(ada);
    await hide(bob);
    // Two of three hide: the institution still has 3 confirmed accounts, so it is shown, for the one who shows it.
    const items = await rows();
    expect(items.find((i) => i.handle === cy.account.handle)).toMatchObject({ institution: 'Example University' });
    for (const p of [ada, bob]) {
      expect(items.find((i) => i.handle === p.account.handle)).toMatchObject({
        institution: null,
        institutionHiddenReason: 'person',
      });
    }
    // Its list counts all three, though its board lists one.
    expect((await api('GET', '/ranking/institutions')).body.items).toEqual([
      { name: 'Example University', traders: 3 },
    ]);
    expect((await api('GET', '/ranking?institution=Example%20University')).body.items).toHaveLength(1);
    // Hiding does not make the institution small: with all three hiding, it is still not "too few". Nobody shows
    // it, so it has no board and is not listed: its name would give away what they hid.
    await hide(cy);
    expect((await rows()).map((i) => i.institutionHiddenReason)).toEqual(['person', 'person', 'person']);
    expect((await api('GET', '/ranking/institutions')).body.items).toEqual([]);
    expect((await api('GET', '/ranking?institution=Example%20University')).body.items).toEqual([]);
  });

  it('F-370-MIN7: when both hold, the person’s choice is the reason given', async () => {
    await setMin(5);
    const [ada, bob] = await people('p', 2, 'Small College');
    await hide(ada);
    const items = await rows();
    expect(items.find((i) => i.handle === ada.account.handle)!.institutionHiddenReason).toBe('person');
    expect(items.find((i) => i.handle === bob.account.handle)!.institutionHiddenReason).toBe('too_few');
  });

  it('F-370-MIN8: an account without an institution has nothing hidden, whatever its switch says', async () => {
    const none = await personWithToken('none');
    await db.update(accounts).set({ institution: null }).where(eq(accounts.id, none.account.id));
    await hide(none);
    expect((await rows())[0]).toMatchObject({
      institution: null,
      institutionHidden: false,
      institutionHiddenReason: null,
    });
  });
});
