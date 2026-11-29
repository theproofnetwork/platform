# Workers AI retrieval pilot — 2026-11-28

**Recommendation:** keep keyword search as the default based on the later [direct lexical evaluation](../lexical-eval/README.md); use Qwen3-0.6B as the leading candidate for a semantic option. Test it on independently authored real queries before rollout. Existing descriptions help substantially; this experiment offers no reason to require generated summaries. Equal-weight RRF was worse than Qwen alone at putting the source first, so do not automatically switch the default to hybrid.

## Data and protocol

The local market database had no challenges. Instead this pilot used 10,000 Mathlib source declarations from revision `02a839bc624a28155c9f37ede1e7945c955633f4`, selected deterministically from 171,407 eligible headers. Source: [Mathlib](https://github.com/leanprover-community/mathlib4/tree/02a839bc624a28155c9f37ede1e7945c955633f4), Apache-2.0. The manifest records corpus/query hashes. Preparation and rerun commands are in [the harness README](../../../platform/scripts/search-experiment/README.md).

Each document was at most 450 UTF-8 bytes, with complete balanced source header, local identifier and module. This restriction fits the smallest model and excludes long statements. These are source-level headers, not elaborated declarations: enclosing variables/assumptions and qualified names are not recovered. The prose variant adds only existing Mathlib docstrings. No summaries were generated, and no production database or deployment was changed.

There were 200 known-source queries: 30 assistant-authored paraphrases, 70 copied docstrings, 50 unique identifiers and 50 formal fragments. Targets are disjoint across categories. The paraphrases were written before scoring but after reading source material; all have docstrings. They are exploratory, not independent user questions or a held-out evaluation. Copied docstrings have direct overlap with the prose variant, so their scores must not be presented as semantic relevance evidence.

A structural check found 217 incomplete headers in the initial sample because `:=` can appear inside named arguments. The extraction guard was tightened, the 10,000-document sample regenerated, and all final rankings recomputed. The 30 paraphrase targets remained the same. The preliminary scores reported during the run are superseded by the artifacts here. Costs below include the discarded initial work and smoke/latency probes.

## Natural-language paraphrases: 30 known-source queries

Counts show whether the specific source declaration was ranked first or within the top 20, not whether other returned declarations were relevant.

| Retrieval | Formal: top 1 | Formal: top 20 | With docstrings: top 1 | With docstrings: top 20 |
|---|---:|---:|---:|---:|
| BM25 | 7/30 | 16/30 | 17/30 | 29/30 |
| Qwen3-0.6B | **21/30** | **28/30** | **27/30** | **30/30** |
| Qwen + BM25 | 12/30 | 27/30 | 23/30 | 30/30 |
| BGE-M3 | 12/30 | 18/30 | 25/30 | 29/30 |
| BGE-M3 + BM25 | 13/30 | 20/30 | 23/30 | 29/30 |
| BGE-small | 14/30 | 17/30 | 21/30 | 29/30 |
| BGE-small + BM25 | 11/30 | 18/30 | 23/30 | 29/30 |

On formal input, Qwen's top-20 recovery improved over BM25 by 40 percentage points; the exploratory paired bootstrap interval is +23.3 to +56.7 points. With docstrings the difference is only +3.3 points (interval 0 to +10). These intervals reflect sampling of this small, source-informed query set, not generalization to users or correction for trying multiple systems. Qwen's single-target nDCG@10 was 0.798 formal / 0.959 with prose, versus BM25 0.337 / 0.712. See `metrics.csv` for all categories and `bootstrap.json` for intervals.

Qwen therefore looks useful even without informal summaries. Existing authored prose also substantially improves BM25. Neither result establishes that generated summaries would never help. The paraphrase set deliberately targets documented declarations and does not establish quality for undocumented, long or context-heavy declarations.

## Latency and cost

Single-query REST latency from this environment (21 requests per model: smoke plus 20 paraphrases, no client vector-cache hit; server cache/warmup uncontrolled, concurrent indexing possible):

| Model | Median | p95 |
|---|---:|---:|
| Qwen3-0.6B | 384 ms | 1,012 ms |
| BGE-M3 | 263 ms | 384 ms |
| BGE-small | 190 ms | 327 ms |

These timings exclude database retrieval, Worker dispatch, market filtering and hydration. Ranking here was exhaustive float32 cosine in NumPy and BM25 with the production tokenizer/formula, not a PostgreSQL performance benchmark. Do not compare these to the earlier 100k SQL timings as if measured end-to-end.

- Qwen: 2,984,436 reported input tokens / 3,207.04 neurons, equivalent to **$0.0353** before free allowance.
- BGE-small: 3,177,544 reported input tokens, approximately **$0.0643** at 1,841 neurons per million tokens and $0.011 per thousand neurons. Its responses supplied tokens but no neuron count.
- BGE-M3: responses supplied no usage; a conservative UTF-8 byte token estimate for successful requests is **$0.0811**. This is an estimate, not reported billing.
- Combined estimate is approximately **$0.18**, or roughly **under $0.20** allowing for a few requests in flight when the initial run was stopped. This includes repeated work during corpus repair. Exact account charges require the Cloudflare dashboard; the daily free allocation may absorb some or all usage. The successful-call byte-based bound for all three models was $0.321.

Pricing reference: [Cloudflare Workers AI pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/). The experiment used the separately supplied account, not the repository's staging deployment account. Runtime bindings still require verification in the intended production account.

## Follow-up required before enabling semantic search

1. Have a reviewer grade the randomized `judging-pool.csv` rows 0–3 after checking source context. System identities are omitted. This enables graded relevance metrics rather than treating one source theorem as the only correct answer.
2. Collect independent real user queries, including negation, hypothesis/type differences, nonexistent results and undocumented declarations. Freeze a holdout before tuning query routing or fusion weights.
3. Run the chosen method through PostgreSQL and the actual Worker on 100k declarations. Measure p50/p95 including inference, retrieval, filters and hydration; test update/deletion freshness, overload, timeouts, long inputs and actual account billing. The existing integration tests cover plumbing with mock vectors; this pilot does not replace that operational test.

TypeScript harness lint and typecheck pass; all eight shared ranking unit tests pass. Artifact validation checks corpus/query hashes, balanced headers, source-target coverage, vector-ranking bounds and metric consistency. Keyword remains the default with embeddings disabled.
