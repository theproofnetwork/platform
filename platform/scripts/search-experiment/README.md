# Offline Workers AI search pilot

This measures source-target recovery on a fixed Mathlib sample. It is **not** a human-judged relevance benchmark or a production latency benchmark. It never writes the application's database, enables its AI binding, or changes deployment accounts.

Requirements: Node dependencies installed, Python 3 with NumPy, Git, and a Cloudflare token/account with Workers AI access. Supply credentials through `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`; never put tokens in command files or tracked output. Use the account authorized for the experiment, which need not be the deployment account.

From `platform/`:

```sh
# Pin the source revision recorded in the saved experiment manifest.
git clone https://github.com/leanprover-community/mathlib4.git /tmp/mathlib-pilot
git -C /tmp/mathlib-pilot checkout 02a839bc624a28155c9f37ede1e7945c955633f4
npx tsx scripts/search-experiment/prepare.ts /tmp/mathlib-pilot /tmp/lean-search-pilot
npx tsx scripts/search-experiment/queries.ts /tmp/lean-search-pilot
python scripts/search-experiment/run.py /tmp/lean-search-pilot --smoke
python scripts/search-experiment/run.py /tmp/lean-search-pilot
python scripts/search-experiment/run.py /tmp/lean-search-pilot --latency
python scripts/search-experiment/evaluate.py /tmp/lean-search-pilot
```

Preparation deterministically selects 10,000 source-level theorem/lemma headers by hash. It does not elaborate Lean, qualify local names, recover enclosing section assumptions or prove the extracted statements well-formed. Ambiguous multiline/`where`/comment-bearing headers are skipped. Each full document including any authored docstring is at most 450 UTF-8 bytes; there is no statement truncation. This intentionally favors short declarations so the same inputs fit BGE-small's 512-token window. It does not test long-document handling. Corpus data derives from Mathlib under Apache-2.0; retain the upstream license when redistributing the source corpus.

Both variants use the production `documentText` template. Formal contains source header, local identifier and module; authored additionally contains its existing docstring. No summaries are generated. Only a minority of the random sample has docstrings, so interpret the prose comparison accordingly.

The 200 frozen queries comprise 30 assistant-authored paraphrases selected before retrieval, 70 copied docstrings, 50 unique local identifiers, and 50 formal fragments. Targets are disjoint across categories. Paraphrases are exploratory and source-informed, not independent human questions or a tuned/held-out split. Copied-docstring scores are deliberately reported separately: their inclusion in indexed prose creates direct lexical overlap. The single labelled source target does not imply that other declarations are irrelevant; metrics here are known-target hit rate, MRR and single-target nDCG, not full relevance recall. Identifiers are unqualified source names, not fully elaborated Lean names.

BM25 uses the production tokenizer, formula and parameters, computed offline with corpus-wide statistics. Embeddings use normalized float32 and exhaustive cosine ranking. Qwen has separate document/query fields and the production query instruction. BGE-M3 uses `text`; BGE-small uses recommended `cls` pooling plus its retrieval query prefix. Hybrid combines each channel's top 100 using RRF k=60. Exact name matches are protected for all systems, matching the production policy. The evaluation uses deterministic source-ID tie breaks for fusion; ties in BM25/dense use corpus order. It does not execute PostgreSQL filtering/grouping or halfvec rounding.

The runner caches vectors by model and exact input payload, validates dimensions/finiteness/nonzero norms, logs request usage and latency, and retries transient errors up to three times. A conservative UTF-8 byte-based token bound reserves spend before each attempt and stops at $1 per invocation. This is an operational guard, not an invoice guarantee; published rates and token accounting can change. Repeated successful payloads are cached; retries and fresh output directories may incur new usage. `usage.json` reports successful calls, including smoke/latency probes; missing provider usage is explicit. No secrets or vector arrays enter the committed results.

`--latency` performs 20 sequential single-query requests per model (plus the earlier smoke query). These have no client vector-cache hit on a fresh run, but server cache/warmup is uncontrolled, and they may overlap background indexing. This is REST latency from the experiment host, not Worker/Hyperdrive end-to-end latency. Corpus batches of 64 and query batches of 32 are excluded from these percentiles.

`judging-pool.csv` pools the top five candidates from all systems/variants plus the source target for each paraphrase, randomizing order without system names. A human should label each 0–3, inspecting its linked source context, before computing proper graded relevance metrics. The bootstrap intervals resample the 30 paraphrases and are exploratory; they do not correct for multiple comparisons.

Next stage: independent real user queries, adversarial hypothesis/type/negation distinctions, no-answer queries, long declarations and actual market filters; then a 100k-dataset test through PostgreSQL and the deployed Worker, including updates/deletions. Do not enable a semantic default from this pilot alone.
