# Search compute and rollout budget

Keyword search remains the default, with optional BM25 and Workers AI inference disabled. The estimates below cover a future Qwen3-Embedding-0.6B rollout, including explicit embedding and hybrid requests. Public inference should stay disabled until the proposed shared limits are implemented and tested.

## Existing compute policy

[Issue #2](https://github.com/theproofnetwork/proofexchange.org/issues/2) calls for per-account queued/running limits, daily quotas and cooldowns after failures. The [compute redesign in PR #11](https://github.com/theproofnetwork/proofexchange.org/pull/11) implements that pattern for proof verification. Its documented policy gives each account $1 of free compute per 30 days, caps open runs at 10 and new repositories at 100 per day, and sets a platform budget of $80/month with $15 for fetching. It alerts at 50%, restricts new free work at 80%, and stops at the cap. Search would use its own Workers AI meter and cap. The proposal below does not change verification wallets or their budget. If operations treats $80 as a combined ceiling, reserve the search allowance within that ceiling before enabling. See [Money and fair use](backend-redesign.md#money-and-fair-use).

## Usage and cost

[Cloudflare pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/) lists about $0.012 and 1,075 neurons per million Qwen input tokens. The table uses the underlying rate of $0.011 per 1,000 neurons. Cloudflare's 10,000 free neurons per day are shared with other Workers AI usage and reset at midnight UTC. Costs here are gross inference estimates before the free allowance and exclude hosting, storage, and database compute. One query embedding serves either dense or hybrid retrieval. Counts below are calls that reach Workers AI, after client-side cache hits where applicable.

| Scenario | Input tokens | Neurons | Gross inference |
|---|---:|---:|---:|
| Measured Qwen pilot, including reruns | 2.98M | 3,207 | $0.0353 |
| Index 100k short declarations at 74 tokens each | 7.4M | 7,955 | $0.088 |
| Index 100k declarations at 500 tokens each | 50M | 53,750 | $0.591 |
| 10k search queries/day at 21 tokens each | 210k/day | 226/day | $0.0025/day, $0.075/30 days |
| 1k changed declarations/day at 500 tokens each | 500k/day | 538/day | $0.0059/day, $0.177/30 days |
| One continuously active identity at today's 1 query/s, 21 tokens/query | 1.81M/day | 1,951/day | $0.0215/day, $0.644/30 days |
| Same identity at 200 tokens/query, an illustrative heavy query | 17.28M/day | 18,576/day | $0.204/day, $6.13/30 days |
| Full current cron throughput, 14,400 attempts/day at 500 tokens each | 7.2M/day | 7,740/day | $0.085/day, $2.55/30 days |

The pilot's 74 tokens/document is an approximation from a corpus of short headers. Its REST query median was 384 ms and p95 was 1.01 s. The 21-token case comes from a single short smoke query. The 200-character query limit is not a token limit. The 14,000-character document threshold can still admit inputs the provider rejects. The single-identity scenarios exclude the initial burst and assume every request is eligible and uncached, and the cron scenario assumes one tick per minute, a full queue, and no extra invocations. Multiple identities and repeated failed attempts can increase spend. See the [pilot measurements](search-experiment-results/README.md).

The public API and home page share a ranked SQL admission bucket across the site (burst four, two requests per second). For inference, the API and HTML also share a bucket per account or anonymous IP (burst 20, refill 1/s), a four-second wait timeout, a ten-second per-isolate query circuit breaker, and a five-minute document retry lease. The cron claims up to ten embeddings per invocation and processes them sequentially, so ten timeouts could occupy about 40 seconds of wall time before SQL overhead. These controls bound portions of the workload. There is currently no durable aggregate inference cap, and the caller's timeout does not cancel or guarantee a refund for an accepted provider call.

An exact cosine query can evaluate all eligible indexed rows even though only 100 candidates are retained per retrieval channel. At 100k eligible rows, that is 100k distances over 1,024 dimensions per query. The vector column alone has roughly 196 MiB of raw elements at that size, plus Postgres row/TOAST overhead, documents, term postings and indexes. A cache hit saves the inference call but still runs SQL. BM25 has no incremental inference charge and does have Postgres cost. The existing synthetic 100k median of 273 ms for BM25 is not a dense or hybrid latency measurement. Measure p95, database CPU, I/O, concurrent-query behavior, and Worker CPU separately through the real binding and Hyperdrive before rollout. See the [rollout and benchmark notes](search-rollout.md).

## Proposed public rollout limits

These are proposed initial operating values, modeled on the verification controls. The BM25 delivery does not implement them.

| Control | Proposed starting value |
|---|---|
| Query admission | Existing account/IP bucket, plus 1,000 uncached inference attempts/day per identity and two concurrent semantic searches per identity. Apply concurrency limits to dense retrieval even on a vector-cache hit. |
| Indexing fairness | 100 attempts/day per originating creator and a bounded pending queue per creator. Deduplicate by content and model version, and schedule across creators. Keep surplus content searchable through BM25. Operator backfills share the global budget. |
| Site-wide throughput | 10,000 query inference attempts and 1,000 document inference attempts per UTC day across all instances, with 16 concurrent semantic requests site-wide and the existing ten-document cron batch. |
| Input reservations | At most 256 metered input tokens per query and 4,096 per document, including provider instructions and overhead. Verify against provider tokenization and the actual model limit before relying on these values. Route oversized inputs to BM25. |
| Spend | A separate $3 gross inference budget per calendar month, with a 50% alert, a stop on bulk backfills at 80%, and a stop on new inference when the next reservation would exceed the cap. |
| Failures | Reserve each attempt before dispatch, including retries and calls that later time out. Use bounded backoff and stop retrying permanent provider rejections. |

Use an atomic shared counter for daily quotas, token reservations and monthly spend across API, HTML, cron and backfill. A user gets BM25 when admission or budget is exhausted. Document work pauses until its quota resets. Keep verification accounting separate and expose reserved and provider-reported usage so operators can reconcile them. The existing enable flag remains the operator kill switch.

At the proposed per-attempt reservations and daily caps, the site admits at most **6.656M input tokens and 7,155 neurons/day**, about **$0.079/day or $2.44 for 31 days** before the free allowance and the earlier backfill stop. That fits the nominal 10,000-neuron daily allowance if at least 7,155 neurons remain available to search. At the illustrative 21-token query and 500-token document mix, the same request caps cost about **$0.25 per 30 days**. One identity's daily worst-case query reservation is about **$0.0030** and one creator's indexing reservation about **$0.0048**. At 1,000 indexing attempts/day a 100k-document backfill takes at least 100 days. A faster operator bulk import needs an explicitly sized temporary policy and still counts toward the spend cap.
