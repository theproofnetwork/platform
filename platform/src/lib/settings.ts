/**
 * The settings an admin changes without a deploy (#370), what is the same on the server and in the pages. The values
 * live in the `settings` table (`server/settings.ts`).
 */

/**
 * How many confirmed accounts an institution needs to be shown (#370, replacing #343's fixed "more than 5"): with
 * fewer, its accounts show only their name and handle and it has no board. A small institution says much about who is
 * in it; the person's own switch (`accounts.showInstitution`) answers that now, and an admin raises this when it is
 * not enough. Counted among the confirmed accounts, people who hide their institution included.
 */
export const INSTITUTION_MIN_ACCOUNTS = { default: 1, min: 1, max: 1000 } as const;

/** What the placeholder for an institution that isn't shown yet says on hover, when too few are from it (#343, #370). */
export function institutionHiddenText(minAccounts: number): string {
  return `Hidden until ${minAccounts} people from it sign up`;
}

/** What the placeholder says on hover when the person hides their institution themselves (#370). */
export const INSTITUTION_HIDDEN_BY_PERSON_TEXT = 'This person hides their institution';

/** Why an institution is not shown beside an account: the person's choice, or too few accounts from it. */
export type InstitutionHiddenReason = 'person' | 'too_few';

/** The hover text for a reason, on someone else's row. */
export function institutionHiddenReasonText(reason: InstitutionHiddenReason, minAccounts: number): string {
  return reason === 'person' ? INSTITUTION_HIDDEN_BY_PERSON_TEXT : institutionHiddenText(minAccounts);
}

/** The same for the person's own account page: what it says on hover over their institution, which only they see. */
export function ownInstitutionHiddenText(reason: InstitutionHiddenReason, minAccounts: number): string {
  return reason === 'person'
    ? 'Others don’t see it: you hide it'
    : `Others don’t see it yet: ${institutionHiddenText(minAccounts).toLowerCase()}`;
}
