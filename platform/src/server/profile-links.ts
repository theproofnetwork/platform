import { and, eq, sql } from 'drizzle-orm';
import { getDb } from '@/db';
import { accountLinks } from '@/db/schema';
import {
  isBlankLink,
  LINK_KINDS,
  parseProfileLink,
  profileLinkUrl,
  type LinkKind,
  isLinkKind,
} from '@/lib/profile-links';
import { ApiError } from './api/errors';
import type { Db, Executor } from './ledger';

/** A link as the profile and `GET /me` show it. */
export interface ProfileLinkView {
  kind: LinkKind;
  /** The handle or id, or for a website its address. */
  value: string;
  /** Where it goes: always built from `value` by `lib/profile-links.ts`, never typed by the person. */
  url: string;
  /** When the person proved the link is theirs. Always `null` until verification exists (#371). */
  verifiedAt: Date | null;
}

/** What to change: a value sets that site's link, `null` (or an empty text) removes it, a site left out stays. */
export type ProfileLinkChanges = Partial<Record<LinkKind, string | null>>;

/**
 * An account's links, in the order of `LINK_KINDS`. A row whose value would not pass the check today (it can only
 * have got there some other way) is left out, so the page never links to something unchecked.
 */
export async function listProfileLinks(accountId: string, database: Executor = getDb()): Promise<ProfileLinkView[]> {
  const rows = await database.select().from(accountLinks).where(eq(accountLinks.accountId, accountId));
  const links: ProfileLinkView[] = [];
  for (const row of rows) {
    if (!isLinkKind(row.kind)) continue;
    const url = profileLinkUrl(row.kind, row.value);
    if (url) links.push({ kind: row.kind, value: row.value, url, verifiedAt: row.verifiedAt });
  }
  return links.sort((a, b) => LINK_KINDS.indexOf(a.kind) - LINK_KINDS.indexOf(b.kind));
}

/**
 * Sets and removes the links of `accountId`: every value is checked first (a 400 `validation_error` naming the
 * site, and nothing is written), then all changes are made in one transaction. A link given again with the value it
 * has keeps its `verified_at`; one with a different value loses it, since what was proved is the old value.
 */
export async function setProfileLinks(
  accountId: string,
  changes: ProfileLinkChanges,
  database: Db = getDb(),
): Promise<void> {
  const sets: { kind: LinkKind; value: string }[] = [];
  const removes: LinkKind[] = [];
  for (const kind of LINK_KINDS) {
    const typed = changes[kind];
    if (typed === undefined) continue;
    if (isBlankLink(typed)) {
      removes.push(kind);
      continue;
    }
    const parsed = parseProfileLink(kind, typed as string);
    if (!parsed.ok) throw new ApiError(400, 'validation_error', parsed.problem);
    sets.push({ kind, value: parsed.value });
  }
  if (sets.length === 0 && removes.length === 0) return;
  await database.transaction(async (tx) => {
    for (const kind of removes) {
      await tx.delete(accountLinks).where(and(eq(accountLinks.accountId, accountId), eq(accountLinks.kind, kind)));
    }
    for (const { kind, value } of sets) {
      await tx
        .insert(accountLinks)
        .values({ accountId, kind, value })
        .onConflictDoUpdate({
          target: [accountLinks.accountId, accountLinks.kind],
          set: {
            value,
            verifiedAt: sql`case when ${accountLinks.value} = ${value} then ${accountLinks.verifiedAt} else null end`,
          },
        });
    }
  });
}

/**
 * Removes every link of an account and says how many there were. The one way to do it: a deleted account (#360)
 * calls this, in its own transaction if it passes one, so no link outlives the person who put it there.
 */
export async function clearProfileLinks(accountId: string, database: Executor = getDb()): Promise<number> {
  const removed = await database
    .delete(accountLinks)
    .where(eq(accountLinks.accountId, accountId))
    .returning({ kind: accountLinks.kind });
  return removed.length;
}
