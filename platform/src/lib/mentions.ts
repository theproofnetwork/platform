/**
 * `@handle` mentions in comments, ported from acceptodds' `lib/aliases.ts`
 * (where a person was mentioned by a per-paper alias; here everyone is
 * mentioned by handle).
 *
 * A mention is an @ at the start or after a character that cannot be part of
 * an address (so `ada@lovelace` is not one), then a handle: lower-case
 * letters, digits and inner hyphens (`server/accounts.ts` `handleBase`),
 * standing alone. Matched case-insensitively. A name is only a mention if an
 * account has that handle (`server/comments.ts`); anything else stays text.
 */
const MENTION = /(^|[^\w@.])@([a-z0-9](?:[a-z0-9-]*[a-z0-9])?)(?![\w@-])/gi;

/** The distinct handles a text `@`-mentions, lower-cased, in order of first mention: candidates, not yet resolved. */
export function mentionedNames(text: string): string[] {
  const seen = new Set<string>();
  for (const m of text.matchAll(MENTION)) seen.add(m[2].toLowerCase());
  return [...seen];
}

/** A text cut at its mentions: plain strings, and `{ name }` where a mention of one of `known` stands. */
export function splitMentions(text: string, known: ReadonlySet<string>): (string | { name: string; text: string })[] {
  const out: (string | { name: string; text: string })[] = [];
  let at = 0;
  for (const m of text.matchAll(MENTION)) {
    const name = m[2].toLowerCase();
    if (!known.has(name)) continue;
    const start = m.index + m[1].length;
    if (start > at) out.push(text.slice(at, start));
    out.push({ name, text: `@${m[2]}` });
    at = start + 1 + m[2].length;
  }
  if (at < text.length) out.push(text.slice(at));
  return out;
}
