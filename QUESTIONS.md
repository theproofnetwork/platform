# Questions on the #78 edit lists

Open questions from working through the edits requested on #78. Answer inline; everything else is being done meanwhile.

## Answered from the code

- **Why can't I open a new deadline for P110?** Not P110 in particular: in the dev build no challenge takes a new
  market. A market needs its verifier `ready`, which means its images have been copied (`imagesState`,
  `server/compute/images.ts`). Locally nothing copies them, so both seeded verifiers stay `preparing` and the form
  refuses. The seed opened its markets directly, past that check. Fix (in progress): the seed marks its verifiers'
  images as copied, so the dev build can open markets.
- **Two verifiers in the dev build:** neither is the legacy runner. `lean` is the official one; `community-checker`
  ("Community Checker") is a made-up third-party verifier the seed added on 2026-11-28 so the UI shows a non-official
  verifier and a long description (`seedVariety` in `scripts/seed.ts`, `scripts/seed-third-party.ts`). See question 1.

## Answered on #78

1. **Keep the made-up third-party verifier in the seed?** It is the only data showing the "third-party" mark and a
   verifier without the official tick. Keep it (default), or drop it?
   **Answer:** keep it, but with a name that has nothing to do with Lean. Done: it was `lean-community`
   ("Lean 4 (community rules)"), now `community-checker` ("Community Checker").
2. **Rename the admin to `qedmarket`:** I am renaming the seed's admin account (`admin@proofexchange.test`, handle
   `admin`) to handle `qedmarket` with the official tick wherever it appears. Is there a production admin account that
   should be renamed too, and should the tick follow the admin scope (any admin) or one platform account only?
   Default meanwhile: one platform account, the handle `qedmarket`.
   **Answer:** one platform account, not every admin. There is no production yet (#84), so no production account to
   rename. Done: the flag `accounts.is_platform` (at most one account, migration `0021`) gives the tick, never the
   admin scope or the handle; the API says `official` on comment authors, profiles, the ranking and a problem's
   creator. The seed's admin is `@qedmarket`; at the cutover an operator runs
   `npm run account:platform -- --handle <handle>`. Nobody else can get the handle from their name.
3. **Slogans for the home page:** the title and abstract become short, slogan-like lines over the four onboarding
   steps. I am drafting the wording; please check it on the page once pushed.
   **Answer:** real-yfprojects checks them.
4. **Source line count over the whole repository:** today it counts the challenge's module file. Counting every file
   needs the snapshot step to report it, and in production snapshots are taken by fetch nodes, so the count would go
   through the node contract (`contract/`, `executor/`) into a new column on challenges. Which files should count: all
   of them, or the `.lean` files only? And is changing the node contract for it fine? Not started until answered.
   **Answer:** all lines, through an optional field. Done: a fetch node reports `lineCount` (every regular file of at
   most 1 MiB without a NUL in its first 8000 bytes, as git tells text; links, binary and larger files count 0), kept
   in `challenges.source_lines` (migration `0022`) and shown as "view full source (N lines)". A node from before it
   sends none, and the page counts the module file as before. The node bundle must be republished for it to count.
