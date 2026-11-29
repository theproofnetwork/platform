# Optional BM25 and the prepared Workers AI path (issue #26)

Keyword search stays the default after the direct comparison with BM25. BM25 is available explicitly and Cloudflare embeddings remain disabled pending the rollout controls.

## Behavior

- Optional BM25 ranks free-text relevance searches (`k1=1.2`, `b=0.75`) with corpus-wide document frequencies and average document length. Exact titles, slugs and parameter names rank first. Qualified identifiers/camelCase split into tokens; mathematical operators, negation words and numerals are retained. Tokens longer than 128 characters and exact-name keys longer than 512 characters are excluded to keep adversarial input within Postgres index-entry limits.
- Search documents contain the existing title, string-valued verifier parameters, authored description/docstrings, and stored formal statement. No LLM writes or modifies any prose. This uses the existing source extraction, not a new elaborated-environment extractor; it does not establish equivalence or dependency-aware mathematical semantics.
- `GET /api/v1/markets?q=...&search=bm25|keyword|embedding|hybrid`. Keyword is default; quoted phrases, Boolean expressions, filter-only queries and other sorts retain existing keyword semantics. BM25 uses OR-style term scoring; explicit syntax still gives the existing exact predicate behavior.
- Filters are applied to eligible markets before ranking challenges. Each matching market satisfies all predicates. Existing problem grouping is preserved, choosing a matching market on its best-ranked challenge. Multiple markets do not give a challenge more retrieval weight.
- Each retrieval channel returns its top 100 challenges, plus protected exact matches. The API's `candidateCount` is a count of returned ranking candidates and queued keyword matches after grouping, not an exhaustive semantic total. Offset cursors page this changing ranked set, as existing ranked sorts do; they are not snapshot-isolated. Deep exhaustive browsing remains available with `search=keyword` or without free text.
- `semantic`, `searchMode`, and (when applicable) `fallbackReason` explain which retrieval ran. Empty/unindexed BM25 searches fall back to original full-text search, which also retains prefix completion. While a new or edited declaration is queued, qualifying keyword matches are appended to ranked results. Both sets share pagination and problem grouping.

## Index lifecycle

`0019_search_retrieval` adds pgvector, the derived search documents, term postings and dirty queue. It also adds the GIN index for protected exact matches and a covering index for corpus statistics. Trigger invalidation covers challenge creation and changes to slug, title, description, parameters or a late-arriving statement. Stale postings/vectors are removed in the source write's transaction; the next job rebuilds them. Foreign keys cascade deletions. Migrations enqueue existing challenges without calling AI.

The web Worker's existing minute cron processes 100 lexical documents then, only when enabled, up to 10 embedding documents. New records can take a minute plus backlog to enter BM25. The original keyword path is immediately available. `npm run search:index` drains/rechecks the lexical queue without source fetching or paid inference. The existing seed and `search:backfill` also fill lexical documents.

Workers AI uses `@cf/qwen/qwen3-embedding-0.6b`, 1,024 dimensions, `documents` for corpus text and `queries` with a mathematical-retrieval instruction for queries. Vectors are normalized/validated and stored as `halfvec(1024)`. Retrieval uses exact filtered cosine distance initially, not HNSW. Hybrid uses reciprocal rank fusion with k=60. Do not claim 100k-vector latency or relevance has been established by the mocked tests.

Jobs lease a row for five minutes, then compare both lease and content hash before publishing. Failed calls retry after that lease. Completed vectors are reused on identical backfills; changing `SEARCH_VERSION` rebuilds the documents and embeddings rather than mixing versions. Oversized documents (>14,000 characters) remain lexical-only with status `oversized`; statements are never silently cut to fit the embedding request. The provider can also reject token-heavy inputs; those remain pending for retry. Document text excludes market state, so changes in prices/status/tags do not cause embeddings.

Query embeddings have a bounded 256-entry, 60-second per-isolate cache of completed values; no cross-request I/O promises are retained. Calls time out after four seconds and failures trip a ten-second circuit breaker. API and HTML searches share a separate account/IP inference budget (20 burst, 1/s); ordinary authenticated API rate limits still apply. Public ranked search also uses a shared PostgreSQL admission bucket across the site (burst four, two requests per second). Requests exceeding it use keyword search. This limits admissions; the separate proposed inference spend and concurrency caps still apply before enabling embeddings. Provider or vector-query failure falls back to BM25/keywords. Only challenges with markets are sent for embedding. No inference is performed with the rollout switch off.

## Deploy search

This repository's checked-in Cloudflare app config currently targets **staging**, not a deployed production app. The following steps must be applied to the intended environment; this change does not deploy or mutate a remote database.

1. Install pgvector >=0.8.7 on that database server before migrating. `infra/postgres/Dockerfile` preserves its existing Postgres 19.0 base and builds pgvector 0.8.7; run `docker compose build` and recreate the database service during scheduled maintenance with backups. `docker compose up -d` alone does not rebuild an existing local image. Local dev uses `pgvector/pgvector:0.8.7-pg16`, retaining its existing major version. CI installs the extension into its disposable Postgres service before migrations. Do not point test/benchmark commands at a real database.
2. Run `npm run db:migrate` with the migration role, including extension-creation privileges (or have an administrator create `vector` first). The migration command checks that pgvector is available before applying pending migrations. The app role does not create extensions.
3. Run `npm run search:index` against the intended database. `npm run search:backfill` additionally fetches missing source statements and rebuilds links/participants; it is not needed just to populate BM25 from existing text.
4. Deploy the web Worker with `AI: bindings.ai()`, **`SEARCH_EMBEDDINGS_ENABLED=false`**, and **`SEARCH_DEFAULT_MODE=keyword`**. The binding's presence alone does not trigger inference. Local Vite dev/preview disables remote bindings by default; explicitly set `CLOUDFLARE_REMOTE_BINDINGS=true` with appropriate credentials only when testing remote services. Keep Hyperdrive query caching disabled for authoritative mutable market/filter reads, per the environment's database configuration.
5. Check the default returns `searchMode: "keyword"` and explicit `search=bm25` returns `searchMode: "bm25"`, both with `semantic: false`; verify filtered searches and queued statement updates. The migration must precede the new code. The deploy workflow intentionally leaves database access to the operator. Complete the lexical backfill before switching an environment to BM25 ranking.

## Enable embeddings later

Keep public inference disabled until the shared daily quotas, concurrency controls and spend cap described in the [search compute budget](search-compute-budget.md) are implemented and tested. The activation steps below assume those controls are in place.

1. Keep `SEARCH_DEFAULT_MODE=keyword`; set `SEARCH_EMBEDDINGS_ENABLED=true` on the **web Worker only** and redeploy. Confirm the target account's Workers AI quota/billing and privacy policy. No API token is needed at runtime: the Worker binding supplies access.
2. The minute cron now fills pending vectors, up to 10 per minute tick, subject to the shared admission quotas. Monitor the queue using:

   ```sql
   SELECT version, embedding_status, count(*) FROM search_documents GROUP BY 1, 2;
   SELECT count(*) FROM search_dirty;
   SELECT count(*) FROM search_documents
     WHERE embedding_status = 'pending' AND next_attempt_at > now();
   ```

   Increase throughput only after checking provider limits and cron duration; there is no unbounded public reindex endpoint.
3. Test explicit `search=embedding` and `search=hybrid` against the same real queries and filters as BM25. Measure quality, DB latency, inference latency and costs independently. A later [offline live-model pilot](search-experiment-results/README.md) is available; independent relevance and production end-to-end validation remain outstanding.
4. Only after that validation, set `SEARCH_DEFAULT_MODE=hybrid` to change ordinary searches. To revert, set it back to `keyword`; set `SEARCH_EMBEDDINGS_ENABLED=false` to stop **all** inference, including explicit API requests and indexing. Keep derived tables for reuse.

## Validation and performance

The full automated suite passed: 840 tests passed and 20 skipped (75 files passed, six skipped), including 15 search-specific tests. The consolidated migration applied successfully to a fresh local database; Drizzle reports no schema drift. Type checking and the Workers production build pass. ESLint reports zero errors and two pre-existing unused-parameter warnings in `SellDialog.tsx`.

Focused unit/integration tests cover the BM25 formula, tokenization, source invalidation, filter conjunctions, pagination, disabled/default behavior, mocked Workers AI query/document inputs, timeout fallback, idempotent indexing, stale leases and model-version exclusion. These test retrieval plumbing, not model relevance.

`npm run bench:search -- --database-url postgres://.../<scratch>_bench --index-search` extends the existing synthetic benchmark with BM25 indexing and an explicit FTS/BM25 comparison. It refuses databases whose name does not end in `_bench`, then wipes the selected scratch database, unless `--reuse` is supplied for a latency-only rerun of an existing fixture. It makes no AI calls. Synthetic timings do not measure retrieval relevance or production throughput.

Local Postgres 16/pgvector 0.8.2 benchmark with 100,000 synthetic challenges (five measured runs after warmup): existing keyword search 66.4 ms median, BM25 273.1 ms, BM25 with structured filters 256.4 ms. These modes have different matching/ranking semantics; this is a latency comparison, not evidence of better relevance. BM25 does not yet meet a 100 ms target at this fixture size. The Postgres 19 image and fresh migration were verified locally with pgvector 0.8.7. A later [offline live-model pilot](search-experiment-results/README.md) measures known-source recovery, not production throughput.

The [direct comparison with existing keyword search](lexical-eval/README.md) adds 280 paired queries, agent-style reformulations, and concurrent load tests. It finds higher single-query recall with BM25 and a substantial throughput cost. For agent traffic, these results favor keeping keyword search as the default until a narrower BM25 rollout is tested.
