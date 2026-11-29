# Current keyword search vs BM25

## Relevance by query type

Both modes ran through `listMarkets` on the same 10,000 markets backed by the existing pinned Mathlib fixture. Each market represents one declaration, with its original short source header, theorem name and module. We ran the authored-docstring and formal-only variants separately. The two modes share the same filters, normalization and result hydration. The keyword mode calls the existing weighted Postgres full-text path. The BM25 mode is the PR's proposed behavior, including exact-name pinning and keyword fallback when appropriate. The comparison measures the full behavior change, including query matching and tokenization, so it cannot isolate the effect of the BM25 scoring formula alone.

The 200 frozen queries cover paraphrases, copied docstrings, exact identifiers and formal fragments. We added 80 controls covering module filters, one extraneous token on an otherwise valid identifier, impossible module filters and unknown terms. The query budget is 20 results per request. Three original queries above 200 characters were truncated as on the home page. An API caller would need to shorten them first. Each positive query labels one known source declaration. Related results were not judged, and the 40 no-hit controls are easier than real out-of-corpus questions that use familiar terms. The corpus is a proxy for market text. The query mix is deliberately varied and its aggregate score is not an estimate of the production traffic mix.

Entries are **keyword → BM25**. Top 20 is known-target recovery among the first 20 results.

| Situation | Queries | With docstrings top 1 | With docstrings top 20 | Formal only top 20 |
|---|---:|---:|---:|---:|
| Natural-language paraphrase | 30 | 1 → 18 | 1 → 29 | 0 → 16 |
| Copied docstring | 70 | 65 → 66 | 68 → 68 | 1 → 12 |
| Exact theorem identifier | 50 | 43 → 50 | 50 → 50 | 50 → 50 |
| Lean fragment | 50 | 39 → 43 | 46 → 46 | 46 → 46 |
| Identifier and correct module filter | 20 | 19 → 20 | 20 → 20 | 20 → 20 |
| Identifier with an extra unknown term | 20 | 0 → 19 | 0 → 20 | 0 → 20 |
| Unknown terms or impossible module | 40 | — | Both return no results on all 40 | Both return no results on all 40 |

Across just the 200 frozen queries, top-20 recovery was **165/200 vs 193/200** with docstrings, and **97/200 vs 124/200** with formal text only. First place was **148/200 vs 177/200** and **83/200 vs 106/200**, respectively. BM25 fell back to keyword mode for 54/70 copied-docstring queries in both variants, including cases with explicit syntax. Each mode returned every valid identifier within the first 20, but exact-name pinning improved first place from 43/50 to 50/50.

The main difference is how the modes handle mismatch. The existing keyword path generally requires the positive words to match, allowing its existing stemming and prefix rules. BM25 can rank a declaration on partial overlap. For example, `Embedding integers into a floor ring preserves strict inequalities.` returned no current keyword results and ranked the target first with BM25 when docstrings were indexed. For precise lookups, the original search was more selective. On exact identifiers it returned 2.7 results per query on average versus 20 with BM25. On authored-text paraphrases, keyword returned nothing for 29/30, while BM25 filled all 20 slots on every query, including one that missed the known target. These counts show the difference in breadth and do not measure precision.

An offline simulation that keeps the first keyword result set whenever it is nonempty and only consults BM25 otherwise recovered the same targets at 20 on the 240 positive queries. With docstrings it found **233/240** (BM25 alone 233, keyword alone 185). With formal text it found **164/240** (BM25 alone 164, keyword alone 117). Its first-place counts were lower than always using BM25, **203 vs 216** with prose and **133 vs 145** with formal text. It would have run BM25 on **54/240** and **122/240** positive requests respectively. This is a replay of two result sets. It doesn't measure the latency of an implemented fallback and is sensitive to the benchmark query mix.

## Does this help a capable Lean agent?

For each of the same 30 paraphrases, we wrote three compact search variants. They use distinctive mathematical terms, likely Lean names or alternate spellings. The variants were fixed before scoring those retries, then sent to both modes through the ungrouped listing function. This is a proxy for a Lean-aware agent with good search tactics. It reuses the pilot tasks, contains some guessed names close to the source identifier, and does not model an agent that decides on each next search after reading earlier results.

| Query strategy, targets in top 20 | Keyword with docstrings | BM25 with docstrings | Keyword formal only | BM25 formal only |
|---|---:|---:|---:|---:|
| Original natural-language question | 1/30 | 29/30 | 0/30 | 16/30 |
| First compact rewrite | 20/30 | 30/30 | 11/30 | 27/30 |
| Any of the three compact rewrites | 29/30 | 30/30 | 27/30 | 30/30 |

With three attempts, at least one result set put the intended target first for **27 vs 29** tasks with docstrings, and **25 vs 30** tasks without docstrings, in keyword/BM25 order. Counts across attempts use the best rank of the known target. An agent still has to recognize a useful result, and the eval doesn't measure the cost of that step. Across the 90 rewrite requests per variant, keyword search returned **110** result rows with docstrings or **85** without. BM25 returned **1,748** or **1,743**, respectively, including repeat results across requests. Returning more rows can cost the calling agent context even when model inference for search is free. We did not measure agent prompt tokens.

For an agent that knows an identifier, module, or Lean fragment, the current search usually finds the target already. It also gives the agent shorter lists and leaves more database capacity for retries. BM25 helps most when the agent has one attempt, starts with prose, guesses a term incorrectly, or cannot reformulate a partially remembered theorem. The benefit shrinks substantially with good retries, especially with existing prose. I'd keep keyword as the default for agent traffic and test a bounded BM25 option for misses once its load cost is reduced. An exact-identifier-first rule could capture the ranking gain on known names without changing ordinary searches. This eval supports testing those options, not changing the default directly.

## Throughput and tail latency

We timed the application listing and response hydration in Node over local PostgreSQL. This excludes HTTP, authentication, the home page's separate count query, Worker/Hyperdrive round trips and rendering. Both modes received the same 12-query mix, one warmup per query per run and 120 measured requests per cell at 10k or 72 at 100k. Each cell runs closed-loop at the stated concurrency. The 10k corpus used PostgreSQL 19/pgvector 0.8.7 on the Mathlib fixture above. The 100k fixture reused the synthetic topical corpus from `bench:search` on PostgreSQL 16/pgvector 0.8.2. The 100k ungrouped run represents the agent API's default listing shape with `view=summary`. Compare the two modes **within each row**. The corpus, database version and environment differ between the 10k and 100k tests. These are single local runs under an approximately two-CPU container quota, not production capacity estimates.

Paired numbers below are **keyword / BM25** except for the separate latency columns. Latency percentiles use successful responses.

| Fixture | Concurrent callers | Keyword p50 / p95 (ms) | BM25 p50 / p95 (ms) | Successful queries/sec | Errors |
|---|---:|---:|---:|---:|---:|
| 10k grouped | 1 | 5 / 8 | 83 / 587 | 179.6 / 6.2 | 0 / 0 |
| 10k grouped | 4 | 13 / 23 | 325 / 1,727 | 291.4 / 7.1 | 0 / 0 |
| 10k grouped | 8 | 30 / 65 | 518 / 2,515 | 249.8 / 9.4 | 0 / 0 |
| 100k grouped | 1 | 8 / 127 | 223 / 658 | 28.3 / 3.9 | 0 / 0 |
| 100k grouped | 4 | 40 / 376 | 592 / 1,341 | 35.0 / 5.5 | 0 / 0 |
| 100k grouped | 8 | 113 / 848 | 1,216 / 2,479 | 31.0 / 5.3 | 0 / 8 |
| 100k ungrouped | 1 | 9 / 85 | 216 / 658 | 43.6 / 4.0 | 0 / 0 |
| 100k ungrouped | 4 | 44 / 210 | 584 / 1,729 | 57.3 / 5.6 | 0 / 0 |
| 100k ungrouped | 8 | 84 / 339 | 1561 / 3,221 | 61.2 / 4.4 | 0 / 6 |

The 100k BM25 errors came from Postgres parallel queries exhausting Docker's 64 MiB `/dev/shm` in the benchmark container. This limit is environment-specific. The benchmark demonstrates more database pressure from the current BM25 SQL under this mix. It does not establish that deployments with more shared memory will fail. On the 100k fixture, 6/72 BM25 requests per cell returned via keyword fallback, with PostgreSQL deciding the query plan in both modes. The 10k slow tail is present without those errors and with JIT off. The BM25 SQL computes corpus-wide statistics and allows a much larger candidate set, so the 100-result output cap does not limit processing to 100 candidates.

## Compare in the UI

On the home page, select **all** statuses and **Best match**. Search, then switch between **Keyword** and **BM25** below the search field. Switching preserves the submitted query, status, and sort, and starts on page one. The selection persists when you submit the next query. A message appears when the chosen BM25 path falls back to keyword results.

With the standard demo seed (`npm run db:seed`):

| Query | Keyword | BM25 |
|---|---|---|
| `infinitely many twin primes separated by two` | No results | Twin Primes first, then two partial matches |
| `Collatz conjecture` | Three Collatz results | Collatz leads, with broader conjecture matches below |
| `Challenges.TwinPrimes.infinite` | Twin Primes only | Twin Primes first, with looser matches below |
| `"twin primes"` | Twin Primes only | The quoted phrase uses the keyword path |
| `prime status:resolved` | Resolved Twin Primes | Same result, with the status filter applied |

## Reproduce

Generate the frozen corpus and queries as described in the [pilot harness](../../../platform/scripts/search-experiment/README.md). From `platform/`, use a fresh local migrated database whose name ends in `_bench`, and optionally a separate local synthetic database prepared with `bench:search -- --index-search`.

```sh
export DATABASE_URL=postgres://localhost/lexical_eval_bench
npx tsx scripts/search-experiment/compare-lexical.ts "$PILOT_DIR" "$OUTPUT_DIR" "$SCALE_DB_URL"
npx tsx scripts/search-experiment/compare-lexical.ts "$PILOT_DIR" "$OUTPUT_DIR" --reformulations
python scripts/search-experiment/summarize-lexical.py "$OUTPUT_DIR"
```

For the 100k runs alone, pass `--scale-only` with the indexed scale database URL. The first run leaves the evaluation database in the formal-only state. The retry run restores descriptions in the challenge index for its second pass. It is intended for the same scratch fixture. Source and query hashes are verified on load. Generated UUIDs break ranking ties, so exact ranks of tied rows can vary across fresh seeds. The committed outputs record per-query ranks, the rewrite results, and latency samples.
