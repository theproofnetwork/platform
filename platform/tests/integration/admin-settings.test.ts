import { and, eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { events, settings } from '@/db/schema';
import { INSTITUTION_MIN_ACCOUNTS } from '@/lib/settings';
import { getInstitutionMinAccounts, getSettings, INSTITUTION_MIN_ACCOUNTS_KEY } from '@/server/settings';
import { api, personWithToken } from './api-client';
import { closePool, db, resetDatabase } from './helpers';

/**
 * Issue #370: the admins' settings, `GET`/`PATCH /api/v1/admin/settings`: admin scope, validated, kept in the
 * `settings` table, read on every request, and written to the event log like the other admin actions.
 */

beforeEach(async () => {
  await resetDatabase();
}, 60_000);

afterAll(closePool);

const admin = () => personWithToken('root', ['read', 'trade', 'admin']);
const patch = (token: string | undefined, body: unknown) => api('PATCH', '/admin/settings', { token, body });

describe('admin settings (#370)', () => {
  it('F-370-ADM1: admin scope only: nobody gets 401, a trader 403, on both methods', async () => {
    const trader = await personWithToken('alice');
    const root = await admin();
    expect((await api('GET', '/admin/settings')).status).toBe(401);
    expect((await patch(undefined, { institutionMinAccounts: 2 })).status).toBe(401);
    expect((await api('GET', '/admin/settings', { token: trader.token })).status).toBe(403);
    expect((await patch(trader.token, { institutionMinAccounts: 2 })).status).toBe(403);
    // Nothing was written by the refused ones.
    expect(await db.select().from(settings)).toEqual([]);
    expect((await api('GET', '/admin/settings', { token: root.token })).status).toBe(200);
    // Other methods on the path say what is allowed.
    const post = await api('POST', '/admin/settings', { token: root.token, body: {} });
    expect(post.status).toBe(405);
    expect(post.headers.get('allow')).toBe('GET, PATCH');
  });

  it('F-370-ADM2: nothing set, the minimum is 1; changing it is read back, with who and when', async () => {
    const root = await admin();
    expect(INSTITUTION_MIN_ACCOUNTS.default).toBe(1);
    expect(await getInstitutionMinAccounts()).toBe(1);
    const before = await api('GET', '/admin/settings', { token: root.token });
    expect(before.body).toEqual({ institutionMinAccounts: 1, updatedAt: null, updatedBy: null });

    const res = await patch(root.token, { institutionMinAccounts: 4 });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ institutionMinAccounts: 4, updatedBy: root.account.handle });
    expect(typeof res.body.updatedAt).toBe('string');
    expect((await api('GET', '/admin/settings', { token: root.token })).body).toEqual(res.body);
    expect(await getInstitutionMinAccounts()).toBe(4);
    // One row, by key, with the admin who made it.
    const [row] = await db.select().from(settings);
    expect(row).toMatchObject({ key: INSTITUTION_MIN_ACCOUNTS_KEY, value: 4, updatedBy: root.account.id });

    // Again: the same row changes, it doesn't grow.
    expect((await patch(root.token, { institutionMinAccounts: 1000 })).body.institutionMinAccounts).toBe(1000);
    expect(await db.select().from(settings)).toHaveLength(1);
    expect((await getSettings()).institutionMinAccounts).toBe(1000);
  });

  it('F-370-ADM3: a number from 1 to 1000, a whole one; anything else is a 400 that changes nothing', async () => {
    const root = await admin();
    expect((await patch(root.token, { institutionMinAccounts: 2 })).status).toBe(200);
    for (const bad of [0, -1, 1001, 2.5, '3', null, true, [3], {}]) {
      const res = await patch(root.token, { institutionMinAccounts: bad });
      expect(res.status, JSON.stringify(bad)).toBe(400);
      expect(res.body.error.code).toBe('validation_error');
    }
    // An unknown setting is refused too, so a typo isn't taken for a change.
    expect((await patch(root.token, { institutionMinAccount: 3 })).status).toBe(400);
    expect((await api('PATCH', '/admin/settings', { token: root.token })).status).toBe(400);
    expect((await api('GET', '/admin/settings', { token: root.token })).body.institutionMinAccounts).toBe(2);
    // The ends are fine.
    expect((await patch(root.token, { institutionMinAccounts: 1 })).status).toBe(200);
    expect((await patch(root.token, { institutionMinAccounts: 1000 })).status).toBe(200);
  });

  it('F-370-ADM4: nothing to change changes nothing, and logs nothing', async () => {
    const root = await admin();
    const res = await patch(root.token, {});
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ institutionMinAccounts: 1, updatedAt: null, updatedBy: null });
    expect(await db.select().from(settings)).toEqual([]);
  });

  it('F-370-ADM5: every change is in the event log, under the admin that made it', async () => {
    const root = await admin();
    const other = await personWithToken('other', ['read', 'trade', 'admin']);
    const logged = async (who: string) =>
      (
        await db
          .select()
          .from(events)
          .where(and(eq(events.kind, 'settings.changed'), eq(events.accountId, who)))
      ).length;
    // The log is written in the background, after the commit.
    const until = async (who: string, n: number) => {
      for (let i = 0; i < 100 && (await logged(who)) < n; i += 1) await new Promise((r) => setTimeout(r, 20));
    };
    await patch(root.token, { institutionMinAccounts: 3 });
    await until(root.account.id, 1);
    expect(await logged(root.account.id)).toBe(1);
    await patch(other.token, { institutionMinAccounts: 5 });
    await patch(root.token, { institutionMinAccounts: 2 });
    await until(other.account.id, 1);
    await until(root.account.id, 2);
    expect(await logged(root.account.id)).toBe(2);
    expect(await logged(other.account.id)).toBe(1);
    // The row keeps only the last: the other admin's change, then root's again.
    expect((await api('GET', '/admin/settings', { token: root.token })).body.updatedBy).toBe(root.account.handle);
    // A refused or empty request logs nothing.
    await patch(root.token, { institutionMinAccounts: 0 });
    await patch(root.token, {});
    await new Promise((r) => setTimeout(r, 100));
    expect(await logged(root.account.id)).toBe(2);
  });

  it('F-370-ADM6: a value that is not a number in the database counts as the default, never an error', async () => {
    await db.insert(settings).values({ key: INSTITUTION_MIN_ACCOUNTS_KEY, value: 'many' });
    expect(await getInstitutionMinAccounts()).toBe(1);
    // A hand-written 0 or negative can't hide every institution either.
    await db.update(settings).set({ value: 0 }).where(eq(settings.key, INSTITUTION_MIN_ACCOUNTS_KEY));
    expect(await getInstitutionMinAccounts()).toBe(1);
    await db.update(settings).set({ value: 7 }).where(eq(settings.key, INSTITUTION_MIN_ACCOUNTS_KEY));
    expect(await getInstitutionMinAccounts()).toBe(7);
  });

  it('F-370-ADM7: the OpenAPI document describes both methods, admin only', async () => {
    const doc = (await api('GET', '/openapi.json')).body;
    const path = doc.paths['/admin/settings'];
    expect(Object.keys(path).sort()).toEqual(['get', 'patch']);
    for (const op of [path.get, path.patch]) expect(op.security).toEqual([{ bearer: ['admin'] }, { session: [] }]);
    const body = path.patch.requestBody.content['application/json'].schema;
    expect(JSON.stringify(doc.components.schemas.AdminSettingsRequest)).toContain('"maximum":1000');
    expect(body).toBeDefined();
  });
});
