# Questions on the #78 edit lists

Open questions from working through the edits requested on #78. Answer inline; everything else is being done meanwhile.

## Answered from the code

- **Why can't I open a new deadline for P110?** Not P110 in particular: in the dev build no challenge takes a new
  market. A market needs its verifier `ready`, which means its images have been copied (`imagesState`,
  `server/compute/images.ts`). Locally nothing copies them, so both seeded verifiers stay `preparing` and the form
  refuses. The seed opened its markets directly, past that check. Fix (in progress): the seed marks its verifiers'
  images as copied, so the dev build can open markets.
- **Two verifiers in the dev build:** neither is the legacy runner. `lean` is the official one; `lean-community` is
  a made-up third-party verifier the seed added on 2026-11-28 so the UI shows a non-official verifier and a long
  description (`seedVariety` in `scripts/seed.ts`). See question 1.

## Open

1. **Keep the made-up third-party verifier in the seed?** It is the only data showing the "third-party" mark and a
   verifier without the official tick. Keep it (default), or drop it?
2. **Rename the admin to `qedmarket`:** I am renaming the seed's admin account (`admin@proofexchange.test`, handle
   `admin`) to handle `qedmarket` with the official tick wherever it appears. Is there a production admin account that
   should be renamed too, and should the tick follow the admin scope (any admin) or one platform account only?
   Default meanwhile: one platform account, the handle `qedmarket`.
3. **Slogans for the home page:** the title and abstract become short, slogan-like lines over the four onboarding
   steps. I am drafting the wording; please check it on the page once pushed.
4. **Source line count over the whole repository:** today it counts the challenge's module file. Counting every file
   needs the snapshot step to report it, and in production snapshots are taken by fetch nodes, so the count would go
   through the node contract (`contract/`, `executor/`) into a new column on challenges. Which files should count: all
   of them, or the `.lean` files only? And is changing the node contract for it fine? Not started until answered.

