/**
 * Where people write to us: questions about their data or these terms,
 * closing an account, objecting to a moderation decision such as a ban
 * (issue #80), reporting content, and applying for access (#306) with an address
 * that sign-up refuses. Shown on `/privacy` and `/terms`.
 */
export const CONTACT_EMAIL = 'hello@qedmarket.com';

/**
 * What to do when sign-up or sign-in refuses an address (`email_domain_not_allowed`): apply by mail. An admin then
 * invites the address with an affiliation (`POST /admin/invites`, the admin dashboard). Ends a sentence that says
 * why; `ContactText` turns the address into a link.
 */
export const APPLY_FOR_ACCESS = `To apply for access, email ${CONTACT_EMAIL} with the address and your affiliation.`;

/** The refusal shown on the sign-up and sign-in forms. */
export const NOT_ADMITTED = `That address is not at an institution on our list. ${APPLY_FOR_ACCESS}`;
