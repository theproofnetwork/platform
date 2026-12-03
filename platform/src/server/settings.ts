import { desc, eq, sql } from 'drizzle-orm';
import { getDb } from '@/db';
import { accounts, settings, type Account } from '@/db/schema';
import { INSTITUTION_MIN_ACCOUNTS } from '@/lib/settings';
import { ApiError } from './api/errors';
import * as events from './events';
import type { Db } from './ledger';

/**
 * Settings an admin changes without a deploy (#370), kept in the `settings` table: one row per key, a JSON value. This
 * module alone knows the keys, their types and their defaults; a key with no row has its default. Nothing is cached:
 * a change applies on the next request, on every Worker.
 *
 * Every change goes through `PATCH /api/v1/admin/settings` (admin scope), and is in the `events` log as
 * `settings.changed`, under the admin. The row keeps who made the last change and when.
 */

/** The key of {@link INSTITUTION_MIN_ACCOUNTS}'s value. */
export const INSTITUTION_MIN_ACCOUNTS_KEY = 'institution_min_accounts';

/**
 * The minimum number of confirmed accounts an institution needs to be shown (#370), as SQL to put inside a query: the
 * query then reads it with the rows it filters, so a change applies at once and no query holds a stale number. A row
 * that isn't a number, or is lower than the minimum, counts as the default or the minimum, so a mistake made by hand
 * in the database can't hide every institution. The numbers are our own constants, so they are written in.
 */
export const institutionMinAccountsSql = sql`coalesce(
  (select greatest((s.value #>> '{}')::numeric::int, ${sql.raw(String(INSTITUTION_MIN_ACCOUNTS.min))})
   from ${settings} s where s.key = ${sql.raw(`'${INSTITUTION_MIN_ACCOUNTS_KEY}'`)} and jsonb_typeof(s.value) = 'number'),
  ${sql.raw(String(INSTITUTION_MIN_ACCOUNTS.default))})`;

/** The minimum number of confirmed accounts an institution needs to be shown, as the database has it now. */
export async function getInstitutionMinAccounts(database: Db = getDb()): Promise<number> {
  const result = await database.execute<{ n: number }>(sql`select ${institutionMinAccountsSql} as n`);
  return Number(result.rows[0].n);
}

export interface SettingsView {
  institutionMinAccounts: number;
  /** When any setting last changed; `null` while none ever has (every setting has its default). */
  updatedAt: Date | null;
  /** The handle of the admin who made that change; `null` if none, or their account is gone. */
  updatedBy: string | null;
}

/** Every setting as it is now, and who last changed one. */
export async function getSettings(database: Db = getDb()): Promise<SettingsView> {
  const [last] = await database
    .select({ updatedAt: settings.updatedAt, handle: accounts.handle })
    .from(settings)
    .leftJoin(accounts, eq(accounts.id, settings.updatedBy))
    .orderBy(desc(settings.updatedAt))
    .limit(1);
  return {
    institutionMinAccounts: await getInstitutionMinAccounts(database),
    updatedAt: last?.updatedAt ?? null,
    updatedBy: last?.handle ?? null,
  };
}

export interface SettingsPatch {
  institutionMinAccounts?: number;
}

/**
 * Changes the settings given, for `by`, an admin; the others stay. Refuses a value out of range (the API's schema
 * does so first). Returns every setting as it is then. Nothing given changes nothing and logs nothing.
 */
export async function updateSettings(
  patch: SettingsPatch,
  by: Account,
  database: Db = getDb(),
  now: Date = new Date(),
): Promise<SettingsView> {
  const n = patch.institutionMinAccounts;
  if (n !== undefined) {
    if (!Number.isInteger(n) || n < INSTITUTION_MIN_ACCOUNTS.min || n > INSTITUTION_MIN_ACCOUNTS.max) {
      throw new ApiError(
        400,
        'validation_error',
        `institutionMinAccounts is a whole number from ${INSTITUTION_MIN_ACCOUNTS.min} to ${INSTITUTION_MIN_ACCOUNTS.max}`,
      );
    }
    await database
      .insert(settings)
      .values({ key: INSTITUTION_MIN_ACCOUNTS_KEY, value: n, updatedAt: now, updatedBy: by.id })
      .onConflictDoUpdate({ target: settings.key, set: { value: n, updatedAt: now, updatedBy: by.id } });
    events.log('settings.changed', { accountId: by.id });
  }
  return getSettings(database);
}
