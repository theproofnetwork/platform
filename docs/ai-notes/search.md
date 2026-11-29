# Search and links (issue #18)

Maintained by the AI. The design for [issue #18](https://github.com/theproofnetwork/proofexchange.org/issues/18): LLM agents and people find the statements that matter to them and build on each other's work. Asked for directly on 2026-11-24, outside the roadmap (no spec covers it). Phase 1 is built (see progress.md); search by meaning is not (see "Not now").

It stays within the stack: Postgres full-text search and no new service. The Markdown packages it imports directly (`unified`, `remark-parse`, the GFM extensions) were already installed under `react-markdown` and `remark-gfm`.

## What is built

| Need (issue #18)                                            | How                                                                                                                                |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Find a statement by its words, including the Lean statement | The theorem's declaration and its doc comment join the full-text search                                                            |
| See the best match first                                    | `sort=relevance`, the default when the search has words                                                                            |
| See where work happens now, and what is decided soon        | Five market sorts in a dropdown (most participants this week, ending soon, recently active, newest, best match); comments sort too |
| Say "this builds on that"                                   | A link to a problem (or a market, comment or trade on one) in a challenge's description or a comment is recorded                   |
| Follow a decomposition                                      | `GET /markets?linkedFrom=` and `?linksTo=`; `GET /comments?linksTo=`                                                               |
| Point at a discussion, a trade or a person                  | Comment and trade pages, and a `url` on every problem, market, comment (and its author) and trade                                  |
| The same for agents and people                              | Typed parameters on the existing list calls; the pages call the same functions                                                     |

## Decisions

### Statements are searchable

- **New column `challenges.statement`:** the theorem's declaration with its doc comment and attributes, uncut (up to 10,000 characters), from the module file the platform keeps when it snapshots the repository (`challenges.source`; `lib/statement.ts` `fullStatement`). Null until the file has been read, and empty (`''`, shown as null) when it doesn't declare the theorem, so neither a page view (which still reads the file for the excerpt it shows) nor the backfill works it out again: the start of the file is no statement.
- It is written wherever `source` is: at creation, and when `challenge-source.ts` fetches a missing file for the market page. A challenge whose file was kept before migration 0013 gets it the next time its page is shown, and `npm run search:backfill` fills them all once (see "After deploying").
- **`search_vector` adds it** at weight C, next to the description, with `.`, `_` and `-` split as for the Lean names, so `Nat.Prime` is found by "prime".
- **The API returns it** as `challenge.statement` with one market (`GET /markets/{id}`), so an agent reads the exact statement without fetching the repository. Lists leave it out (see "Payload").
- Display and search only: it never decides anything, so AGENTS.md invariant 7 (the core knows nothing about Lean) holds as it does for the statement the market page already showed.

### Sorting markets

**Ideas,** from the request and beyond: the latest trade or comment; newest; volume in a recent period; total volume; closest to being decided; trending; most discussed; best match; most uncertain (price nearest 50%); most and least likely; biggest price moves; most built on (links); most followed; most traders; recently resolved; most proofs submitted.

**In the dropdown,** most useful first: the ones that help a person or an agent find where to look, stay fast at the target size, and that no one can game cheaply. `sort` on `GET /markets`, and the home page's menu:

| `sort`         | Menu                        | Order                                                                                                                                            | In a grouped list (one row per question) |
| -------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------- |
| `relevance`    | Best match                  | How well the challenge matches the search's words; offered only with words                                                                       | the same                                 |
| `new`          | Newest                      | Created, newest first                                                                                                                            | the row's market                         |
| `participants` | Most participants this week | The most accounts that traded on the market's problem or commented on it in the last 7 days, each once                                           | the problem's count                      |
| `ending`       | Ending soon                 | Closest to being decided: unresolved first, the earliest due date first, so markets past their due date and being verified come before open ones | the row's market, its next due date      |
| `active`       | Recently active             | The latest trade on the market or comment on its problem first (`markets.last_trade_at`, `problems.last_comment_at`)                             | its latest                               |

**Why people, not trades or credits** (the review of #24): the engine has no fee, so a trade and its reverse cost next to nothing. In the pen-test, 40 one-share wash trades (20 micro-credits) put a market first by trades and by recent volume, a 1,000-share round trip counted about 1,861 credits of volume for 1 micro-credit, and 40 self-replies put one first by comments. Counting accounts instead, one account counts once however much it does, and more accounts need more institutional addresses (F-001). So the first version's `trending`, `recent_volume`, `volume` and `discussion` sorts are gone, and with them the decayed activity columns and their rebuild. `Recently active` can still be moved by one cheap trade, but it claims only recency.

Without `sort`, a search with words ranks by `relevance` and anything else by `new`, as before. The menu offers the default as its first entry, without a `sort`, so a new search goes back to best match. It is a native `<select>` in the search form (`ui/NativeSelect`; `ui/Select` is #46's Radix one): it works without JavaScript and phones show their own picker. With JavaScript, a choice made with the pointer, or in the opened list, searches again at once; a change made with the arrow keys in the closed list (Chrome on Windows and Linux changes the value on each) waits for Enter (`choiceTracker`). The status filter stays as links.

In a grouped list, "its" due dates are those that match the list's filter: an open list ranks a question by its open due dates. The row a question shows is its next deadline: an open due date first, else one past its due date and still being verified, else a resolved one.

**Trending** (issue #76, `server/trending.ts`): not in the menu, but the home page's own section, which stands in for the full list until the viewer searches, filters or sorts; `sort=trending` on `GET /markets`. It lists only open markets that moved, ranked by the accounts whose net position changed by at least one share in the window (bought minus sold, a NO share counted as a short YES share, since a YES and a NO share together are a credit), then by those changes added up. The window is the last 24 hours, or the last 7 days when fewer than 10 open markets moved in the 24 hours; it is decided first, alone, so a busy platform only ever reads a day of trades (`orders_created_idx`). Like participants, it counts accounts, not trades: a trade and its reverse net to nothing, and one account counts once.

**Later** (#28): volume that wash trades can't inflate (net position change, or money at risk), momentum (this week's participants against the market's usual), most uncertain, most or least likely (both cheap, from `headline`), biggest price moves (needs each market's price a day ago), most built on, most followed, recently resolved, most proofs submitted.

### Sorting comments

A problem's discussion sorts its top-level comments **newest** first (the default), **oldest** first, or by **most replies** (direct replies), from a menu beside its heading and `sort` on `GET /problems/{id}/comments` (with `humans=true` as well, #46's filter). Replies under a comment stay oldest first. Newest and oldest page by keyset; most replies, which changes as replies arrive, by offset, and a cursor of one kind is refused by the other. The menu shows a choice at once and the comments follow once the new order has loaded; if it can't load, the menu goes back and says why, and answers fetched for another order are dropped. As on the home page, a change made with the arrow keys in the closed menu waits for Enter before it sorts; here, leaving the menu applies it too (`ui/NativeSelect` `onChoose`). The poll every 30 s fetches every loaded page again in a row from the first (`lib/refetch-pages.ts`): refreshing only the first page left a gap where comments moved between pages, and a comment in it vanished until a reload. After posting a comment the discussion goes back to newest first, where the comment shows. The feed across problems (`GET /comments`) stays newest first.

### Ranking details

- **Relevance** is Postgres' `ts_rank` over the weighted vector (title A, slug and names B, description and statement C) against all the search's words OR-ed (`lib/query.ts` `rankTerms`; negated words don't count), so a title match outranks a description match. Ties: newest first.
- **Participants** (`server/participants.ts`): a row per problem and account in `problem_participants`, with the time of its last trade on one of the problem's markets or comment on the problem, upserted in the trade's or the comment's own transaction, after the account's row (a trade locks its market, then the account; a comment its problem, then the account). The time is the row's own (`clock_timestamp()`, as stored), so `recordParticipants`, which rebuilds the table from `orders` and `comments`, gives exactly the same rows; migration 0013 runs the same statement once.
  - The sort counts the rows of the last 7 days per problem: an aggregate over `problem_participants_recent_idx (last_active_at, problem_id)`, left-joined only for this sort. An exact window needs no job and no decay: rows simply fall out of it.
  - Every market of a problem has its problem's count, so a grouped list (one row per problem) ranks each problem by it.
- **Pagination:** `new` keeps its keyset cursor. The ranked sorts use an offset cursor: their order changes as trades and comments arrive, so a keyset over it would skip or repeat rows just as offsets do, and offsets are simpler.

### Links

- **Two tables with foreign keys,** like `comment_mentions`: `challenge_links(challenge_id, problem_id)` and `comment_links(comment_id, problem_id)`. A link points at a **problem**: comments, follows and the page people share belong to the problem (#46), and a market's page is its problem's.
- **What counts** (`lib/market-links.ts`): a link a reader can follow, to an absolute URL on the platform's own origin (`BETTER_AUTH_URL`; scheme, host and port must all match) that names a problem's page, a market's page (`/markets/<slug>`, which redirects to its problem) or its trades page, by slug or by id in either case, or a comment's or a trade's page; each counts as a link to the problem it is on; with any query or anchor. "A link a reader can follow" is read off the Markdown tree, parsed as the page renders it (`lib/markdown-tree.ts` `linkTargets`, the same plugins as `components/Markdown.tsx`): a link's target, written `[text](url)`, `<url>`, bare, or by reference, and an image shown as a link (any but an allowed GIF). Not:
  - a link's text or an image's alt text: `[https://<site>/markets/x](https://elsewhere)` goes elsewhere (the review of #24 found such links recorded when the text was scanned instead);
  - anything in code (fenced, indented or a span) or math, another site, a slug that names nothing, or (in a comment) the comment's own problem;
  - a relative link: `components/Markdown.tsx` deliberately renders those without an href (`lib/markdown.ts` `safeUrl`), so a reader couldn't follow it; the API's `url` fields give the absolute form to paste;
  - more than 20 per text.
- **Parsing takes linear time.** GFM's tokenizer (`micromark-extension-gfm-autolink-literal`) takes time quadratic in a run of punctuation after a bare URL: seconds for a 20,000-character description, in rendering too. Bare URLs are linked instead by `mdast-util-gfm`'s pass over the finished tree, which is linear (`remarkGfmLinear`). That pass links bare URLs only on hosts with a dot, as GFM's spec says (so not `http://localhost` in development: a Markdown link works there), and keeps a trailing `*`, `_` or `~` that isn't emphasis. The text is parsed before the transaction, so no lock waits on it.
- **Nesting:** a comment or a description nested more than 32 levels deep is refused (400): parsing and rendering recurse once per level, and thousands exhaust the stack. An older text the parser can't read records no links, and its previews (`gist`, `plainPreview`) show it as written; rendered as Markdown it would still fail, so only texts from before this limit can be like that.
- **Recorded once,** in the transaction that writes the comment or the challenge: neither can be edited. A description can only link problems that exist when the challenge is created. Texts from before migration 0013 get theirs from the backfill, which reads every text that mentions the site's host in any case (`HTTPS://QedMarket.com`, or with its port, is a link too) and lets `linkedPages` decide.
- **Lock order:** the engine locks a market's row before any account's (`engine.ts`). Writing a comment or a challenge never locks a market: links point at problems (`FOR KEY SHARE` through their foreign keys, which nothing locks more strongly than `FOR NO KEY UPDATE`), and a comment locks its own problem's row before the author's account. A version that locked linked markets after the author's account deadlocked (40P01) with a trade by the author on one; two tests hold a market as a trade does and check the write goes through meanwhile.
- **Queries take a problem** (by id or slug), or a market (by id or slug), which stands for its problem:
  - `GET /markets?linkedFrom=X`: the markets on the problems that the descriptions of X's challenges link to.
  - `GET /markets?linksTo=X`: the markets whose challenge's description links to X.
  - `GET /comments?linksTo=X`: comments on other problems that link to X.
- **No link types and no depth parameter.** A link says only that one text points at another market; the platform doesn't judge how statements relate (vision.md). The problem page lists them neutrally: "Its description links to", "Linked from the descriptions of", "Mentioned in discussions of". A decomposition is an ordinary challenge whose description links the markets it reduces to; a client walks further one call at a time.

### Permalinks and profiles

- **`url`** on every problem, market (its problem's page with the market picked), comment (and its author), mention and trade in an API response: absolute, on `BETTER_AUTH_URL`'s origin (`server/site.ts` `pageUrl`, paths in `lib/paths.ts` on top of `lib/links.ts`). Challenges, verifiers and submissions have no page of their own.
- **Comments:** `/comments/<id>` shows the comment, its problem and the comment it answers. On the problem page every comment has a "copy link" action (its page's absolute URL, the API's `url`), its time links to that page, and its author to theirs. Pasted into another discussion, the link lists that comment under "Mentioned in discussions of" on the first comment's problem; the comment box says so. An anchor on the problem page would miss comments that aren't on the discussion's first page. `GET /comments/{id}` is the API's view.
- **`GET /comments`:** every comment, newest first, keyset-paginated, optionally by `author` or `linksTo`.
- **Profiles** are main's (#46): `/u/<handle>`, `GET /accounts/{handle}` and `/accounts/{handle}/comments`; this work's `/users/<handle>` is gone. From the review of #24 they keep two rules: only an account that has done something in public has one (commented, opened a market or a challenge, or submitted a proof, all of which show its handle anyway; handles come from names, so a profile for every account told anyone whether a named person had signed up), and `createdAt` is the day it joined, not the moment. For any other account the profile and the `creator` and `author` filters answer 404, as for no account at all. The house accounts are not users. `GET /markets?creator=` and `GET /comments?author=` stay.
- **Names** are stored without Unicode's bidirectional controls (`lib/names.ts`), which made `kurt` show as "truk@ admin", and shown in `<bdi>`, so even an older one can't reorder the text around it.
- **Trades:** `/trades/<id>` shows the fill (side, shares, outcome, cost, price before and after, time) and its market, never who made it, since the tape is anonymous; `GET /trades/{id}` is the same. The time in every trade table links there. A trade's `url` is on the tape, `GET /me/orders` and an order's response, and a link to it in a comment counts as a link to its problem, as a comment's does.

### Parameters, for agents

- New typed parameters: `sort`, `creator`, `linksTo`, `linkedFrom` and `view` on `GET /markets`, `view` on `GET /markets/{id}`; `author` and `linksTo` on `GET /comments`. An unknown market or user is a 404, not an empty list. The `q` syntax stays as it is.
- **Payload** (the review of #24, which measured market pages of up to 9.9 MB): a list never carries the Lean statements, and `view=summary` leaves out the descriptions too. `GET /problems/{id}` lists its markets without statements (the problem page shows each statement from `challenge-source.ts`), and the problem page lists its links as summaries. Markets are read without the challenge's `source` and `search_vector` columns, and without the texts a response leaves out.
- **Input Postgres can't take** is refused before any query: a NUL character anywhere in a path, a query or a body is a 400 (`api/http.ts`), and a year it can't read back in a search (`due>9999`) is `ignored`.
- **`ignored`** in a market list: the parts of `q` that couldn't be read (a bad filter), one line each, so an agent knows its filter wasn't applied.
- The agent guide (`/agent.md`) tells agents how to search and to paste a problem's or market's `url` when a comment refers to it.

### Indexes

`comments (created_at, id)` for the feed across problems, `markets (created_by)` for a user's markets, and `problem_participants (last_active_at, problem_id)` for the participants sort. Links are found through their primary keys and an index on `problem_id`.

### Performance

`npm run bench:search` fills a scratch database (its name must end in `_bench`; it is wiped) with 100,000 challenges with a market each, 1,000,000 trades (most on a few popular markets) and 200,000 comments, then times each listing through the functions the pages and the API use. Median of five, on a laptop, Postgres 16 with its default settings:

| Listing                                                                           | ms (before the merge with problems) | ms (after, 2026-11-26) |
| --------------------------------------------------------------------------------- | ----------------------------------- | ---------------------- |
| Home page list and its count: newest, ending soon, recently active                | 43–51                               | 94–153                 |
| Home page list and its count: most participants this week                         | 104 (55 vacuumed)                   | 273                    |
| Search with words: "prime conjecture", half-typed "prim", with filters            | 10, 18, 29                          | 49, 88, 105            |
| API list of every market, most participants (first page, 20th page)               | 141, 79                             | 198, 163               |
| `linkedFrom`, `linksTo`, a user's markets                                         | under 2                             | under 6                |
| Comment feed (all, `linksTo`, `author`); a discussion, newest or most replies     | under 3                             | under 6                |
| `recordParticipants` over all of it (migration 0013 and the backfill do the same) | 15 s                                | 24 s                   |

The second run was on a busier laptop (a dev server and other databases running), right after the bulk load and without a vacuum, so the two columns aren't a clean comparison; neither is slow. The merge did add work in two places: "recently active" joins the problem for its latest comment, and `recordParticipants` joins each trade to its market's problem, which took it past the pool's 15 s statement limit, so it now lifts the limit for its own transaction, as the migration does.

The first run found the grouped home list at 500–1,100 ms, the newest-first one included. Its IN-subquery made Postgres fetch every matching market's challenge before keeping 50, the count repeated the window, and each grouped sort looked up its question once per row. Now `groupedPage` is one window pass that numbers each question's due dates and works out its sort values together, keeps only the page's ids, and reads their rows after; the ranked lists that aren't grouped read ids the same way. Challenges and verifiers are joined only when the search or relevance reads them, and the count groups rather than using `count(distinct …)`, which always sorts.

**Participants** cost the most: the benchmark's trades give 343,000 accounts-in-a-market active in the last week, over 86,000 markets, and each listing counts them. Right after the bulk load that takes a heap visit per row; once the table is vacuumed, as autovacuum keeps it, the count reads the index alone and the home list takes 55 ms. If it ever matters: keep the counts for a minute, or roll them up by day.

Migration 0013 lifts the pool's 15 s statement limit (`db/index.ts`) for its own run, since its table rewrite and backfill take longer at the target size.

### After deploying

Run `npm run search:backfill` once, when the new app is up (`scripts/backfill-search.ts`). It fills the statements of older challenges, records the links in older descriptions and comments, and records who took part in each market, which includes the trades and comments the old app took between the migration and its restart. It is safe to run again. Production starts afresh at the backend redesign's cutover (#11), so this matters for databases with data, such as dev.

### Known limits

- **Emphasis-heavy text:** micromark's emphasis resolution takes time quadratic in a long run of `*`, `_` or `~` delimiters: about 0.35 s to parse a 20,000-character description made of them, for rendering too. Ordinary text takes milliseconds.
- **Recently active** can be moved by one cheap trade; it claims only recency.
- **Handles change once** (from `trader-xxxx` to one made from the name): a saved user `url` from before then breaks.
- **Cursors:** a search with words now ranks by relevance and pages by offset, so a keyset cursor from before deploying starts again at the first page. Market lists, the trade tape, one's own orders and submissions page at the database's microseconds, as comments do: with cursors cut to milliseconds, rows of the same millisecond fell between pages, and the tape, oldest first, returned the same page forever (the automated review of #24). A cursor holding a time Postgres refuses (year 0, the 30th of February) is ignored, or refused for comments, instead of failing the query (`lib/cursor-time.ts`).
- **Oldest first:** once every page of a discussion is loaded in that order, comments posted later by others show after a reload.
- **Own trades:** a trade page never names its trader, but a trader who links their own trade in a comment ties it to their handle. The agent guide tells agents never to.
- **Stakes:** a stake shown beside a comment can be matched to the tape (older than this work); the comment feed by `author` makes that easier. Coarser stake bands would help (a follow-up).

## Acceptance criteria

Tests are named after these IDs (`I18` for the issue): `platform/tests/integration/search-links.test.ts`, and for the pure parts `tests/unit/market-links.test.ts`, `tests/unit/markdown-tree.test.ts` and `tests/unit/statement.test.ts`.

- **I18-AC1:** A word that appears only in a challenge's Lean statement (its declaration or doc comment) finds the challenge.
- **I18-AC2:** A market's `challenge.statement` is the theorem's declaration with its doc comment, or null when the declaration isn't in the file.
- **I18-AC3:** With search words and no `sort`, a match in the title ranks above a match only in the description.
- **I18-AC4:** With `sort=participants`, markets rank by how many accounts traded on their problem's markets or commented on their problem in the last 7 days, each account once: one account's 20 trades and 20 comments count 1, a trade and a comment by two accounts count 2, and anything older than 7 days counts nothing.
- **I18-AC5:** The target of a link in a comment or a challenge description, an absolute URL on the platform to a problem's or a market's page, or to a comment's or a trade's page, is recorded as a link to that problem. A link's text, an image's alt text, a relative link, a URL to another site, to nothing, inside code of any kind, or to a comment's own problem is not. A text nested more than 32 levels deep is refused.
- **I18-AC6:** For a challenge R whose description links problems T, L1 and L2: `GET /markets?linkedFrom=R` returns their markets, and `GET /markets?linksTo=L1` returns R's.
- **I18-AC7:** `GET /comments?linksTo=X` returns the comments on other problems that link to X, newest first; `GET /comments?author=<handle>` returns that account's comments.
- **I18-AC8:** `GET /comments/{id}` returns the comment with its problem; `GET /accounts/{handle}` returns the public profile and nothing private (the day it joined, not the moment) of an account that has done something in public, and 404 for any other account and a house account.
- **I18-AC9:** Every problem, market, comment and comment author in an API response carries an absolute `url` on the platform's origin (trades: AC14).
- **I18-AC10:** `GET /markets?creator=<handle>` returns exactly that account's markets.
- **I18-AC11:** A search filter that can't be read comes back in `ignored`, and the rest of the search still applies; text Postgres can't hold (U+0000) is refused with a 400, never a 500.
- **I18-AC12:** `sort=ending` lists unresolved markets first, the earliest due date first; `sort=active` the latest trade on the market or comment on its problem first.
- **I18-AC13:** A problem's discussion sorts newest first, oldest first or by most replies, and pages through each without repeats.
- **I18-AC14:** A trade has a page and `GET /trades/{id}`, with its market and never its account; its `url` comes with the fill, the tape and the trader's orders; a link to it counts as a link to its problem.
- **I18-AC15:** A market list carries no Lean statements, and `view=summary` neither descriptions nor statements; `GET /markets/{id}` carries both.

## Not now

- **Search by meaning and similar statements** (`similarTo`, a duplicate warning when a challenge is created). They need:
  - a choice of embedding model, hosted or local (issue #18, decision 3);
  - pgvector in the database image;
  - an evaluation set of real queries that runs in CI, to choose the model and catch regressions;
  - the API rate limit counting per account first (F-002-AC6, SR-A), since each search would make a paid call.
- **Comment search by words,** a trader filter, and the MCP tools of F-002 (the MCP server is its own feature).

## On problems (merged with main, 2026-11-26)

Main gained the backend redesign (#11, #43) and problems (#46) while this was in review, and this branch was merged with it, not rebased. What changed here:

- **Migration** `0013_search_links`, generated on top of main's `0012` and ordered by hand as before: `statement` first, then the search vector (main's: title A; slug and `params` B; description C, which gains the statement), then its GIN index again, then the backfills.
- **Statements** come from the verifier's `lean_name` and `lean_module` fields (`valueOf`), and stay null for a challenge whose verifier has none, or without a repository.
- **Problems:** links, participants and "recently active" are per problem (see above); the grouped list is main's, one row per problem; `/markets/<slug>` redirects to the problem page, which shows the links before the discussion, and the discussion's sort menu sits beside #46's "Show agents".
- **Profiles:** main's (see "Permalinks and profiles").
- **`ui/Select`:** both added one. #46's Radix `Select` keeps the name; this work's native one is `ui/NativeSelect`.
- **Production** starts afresh at the backend redesign's cutover, so the backfill matters only for databases with data, such as dev.
