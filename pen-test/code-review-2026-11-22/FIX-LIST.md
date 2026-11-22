# Fix list (code review and dependency audit)

The work list for the maintainers, built from [README.md](README.md), the four reports and [../2026-11-22-dependency-audit.md](../2026-11-22-dependency-audit.md). The reports have the details: `file:line`, what to change, and code sketches.

- **Checked against `main` at `93129a5`:** the reviews were done at `3cce457`. Since then, only the runner (`2888d2d`, `93129a5`) and the specs (`dd53fe3`) changed. Platform and verifier findings apply unchanged. Line numbers in `runner/src/adapters/docker.rs` and `docker_commands.rs` have shifted by a few lines.
- **Max's decision (2026-11-22):** the version-pinning and leanvfy items are to be fixed too. None of them is urgent or a security hole, so they're grouped into one verifier rebuild (see [Pinning and the next verifier rebuild](#pinning-and-the-next-verifier-rebuild)).
- **Commits:** one commit per ID makes review and cherry-picking easy.

**Key:**
- ✅ fix
- ⚠️ decide first (our recommendation is given)
- ⏸ do it during the planned Lean-verifier contract rewrite
- ✖ skip

## Do these first
1. [ ] **S1:** platform typecheck fails on `main`; the money-conservation tests are dead; add platform CI.
2. [ ] **R5:** `sweep()` silently does nothing when listing machines fails.
3. [ ] **S8:** a locator collision gives `slug_taken` instead of `locator_conflict`. This is a real bug.
4. [ ] **U1:** after a network error, some controls stay disabled until reload, and "Sell all" fails silently.
5. [ ] **U5:** agents onboarded from the account page get a prompt without the "ask before buying" guardrails.
6. [ ] **S4:** millisecond cursors over microsecond timestamps can skip or repeat rows (from reading the code; not reproduced).
7. [ ] **D1:** KaTeX 0.16 renders comments (low advisory). Fix: `"overrides": { "katex": "^0.18.10" }`.

## Runner ([runner.md](runner.md))
| | ID | Fix | Why |
|---|---|---|---|
| ✅ | R1 | One shared `run_step` for the Docker and AWS adapters, plus one directory layout | It's duplicated. **Partly addressed by `2888d2d`:** both adapters now treat a failed `docker inspect` as "never created". On AWS, an SSH error still gives `unknown()`, and the copies remain |
| ✅ | R2 | One "spawn, capture with a cap, time out" helper for Docker and SSH | copy-paste pair |
| ✅ | R3 | sqlx `FromRow`/`Type`/`Json`; `finish(id, &outcome)` | `finish` accepts a status that contradicts the outcome |
| ✅ | R4 | Typed errors instead of `String` at `Ec2Api`, `RemoteShell` and `main` | 11 `map_err` calls, 3 wrapper layers |
| ✅ | R5 | Log or return the `sweep()` error; note read-log failures | the safety net fails silently |
| ✅ | R6 | Read `/out` once per run (`read_file` plus `read_logs`) | about 8 fewer SSH round trips per run |
| ✅ | R7 | `ProvideErrorMetadata::code()` instead of `format!("{e:?}")`; `tokio::time::timeout` instead of `Deadline`; load `SdkConfig` once | Keep your own polling loops; the SDK waiters' acceptors behave differently |
| ✅ | R8 | One copy each of `cents_for`, `truncate` and `MACHINE_PREFIX`; clamp `max_concurrent_runs` once | written 3–4 times |
| ✅ | R9 | An `Input` enum instead of `check_input_name` | a runtime check on constants |
| ✅ | R10 | Embed `Outcome` in `RunResult`; `From<VerdictFile>`; keep `RunResultView` flat | 5 fields copied by hand across 4 structs |
| ✅ | R11 | `ErrorCode::status()`; OpenAPI error list from the enum; `MAX_KEY_LEN` in message and schema | status and code passed separately |
| ✅ | R12 | Schema limits taken from the constants; document the challenge limit as bytes; publish the map limits | The schema says characters, the code counts bytes (pen-test F3) |
| ✅ | R13 | `VerdictFile` validates in `TryFrom`, like `ChallengeFile` | Plain `from_str` skips the limits |
| ✅ | R14 | Drop the unused `PATTERN`/`MAX_LEN` constants | trivial |
| ✅ | R15 | Delete an unused `Clone`, fields that never change, `with_memory_gb`, the `TempDir` map and `RunOptions` | dead code |
| ✅ | R16 | Fake provider and memory store behind a `test-support` feature; no `Default` for `ServiceConfig` | Test code ships in the release binary; a forgotten setting fails only at run time |
| ✅ | R17 | Shared test fixtures (`run_default`, `passing`, `fakes`, `DIRS`, one job JSON) | about −130 lines |
| ✅ | R18 | Fix the always-true property test, the cost compared against itself, and the sleep-based checks | tests that can't fail |
| ✅ | R19 | Remove sqlx `macros`; the dev tokio line's `test-util` is still unused at `93129a5` | smaller build |
| ✅ | R20 | Fix the README's `docker build … runner` (there is no Dockerfile) | doc mismatch |
| ✅ | R21 | One `tagged()` listing in `aws.rs` | written twice |
| ✅ | R22 | 6 truncating `as_millis() as u64` casts; per-byte `format!` in `contract.rs` | clippy |
| ✅ | R23 | `dotenvy` as a dev-dependency in `examples/aws_smoke.rs` only | removes an `unsafe set_var` |
| ✅ | R24 | Two comment fixes | trivial |
| ✖ | R25 | Long functions | the reviewer says no action |

## Platform server ([platform-server.md](platform-server.md))
| | ID | Fix | Why |
|---|---|---|---|
| ✅ | S1 | Port the 3 integration tests to challenges and markets; derive the route list from the files; add `platform.yml` (typecheck, lint, unit, integration with Postgres, `format:check`) | typecheck fails on `main` |
| ✅ | S2 | One `endpoint()` declaration per route, generating the route binding and the OpenAPI entry | docs and handlers disagree in 6 places |
| ⚠️ | S3 | 9 handlers with no route. **Recommendation:** delete the challenge, verifier and submission-list handlers with their views and schemas; keep `postSettle` with a TODO until the settle job is decided. Delete the dead helpers (`signedQed`, `signedPctOf`, `multiple`, `toIso`, the acceptodds LMSR helpers, …) either way | dead code that looks live |
| ✅ | S4 | One `server/pagination.ts` with microsecond cursors; a bad cursor gives 400; one parameter name | possible skipped or repeated rows |
| ✅ | S5 | One source per enum in `lib/`; `text(..., { enum })`; rename the engine's `Verdict` to `OutcomeLabel` | 5 `as` casts; `Verdict` means two things |
| ✅ | S6 | `server/env.ts` (zod, lazy); drop `dotenv`; tsx scripts use `--env-file-if-exists` | Settings are read in 7 places; the worker writes relative evidence URLs |
| ✅ | S7 | `dailyBudget`, `requireBudget`, `requireInstitution` | the same refusal 4 times, 3 wordings |
| ✅ | S8 | `pgConstraint()`, one `withUniqueRetry`, `slugify` strips accents | the `locator_conflict` bug |
| ✅ | S9 | One error class plus one status table | two classes and a mapping layer |
| ✅ | S10 | zod codecs replace `toWire`; typed `respond()`; view types from `z.output` | Drift becomes a compile error. Check the OpenAPI output stays the same |
| ✅ | S11 | `gitOf`/`gitColumns`; `sourceUrl` built on `blobUrl` | different links for the same repository |
| ✅ | S12 | `trade()` takes an options object; drop the duplicate checks | 8 positional parameters |
| ✅ | S13 | `runnerCall` helper; compute `evidenceUrl` instead of storing it (migration) | URLs frozen into rows, possibly as `''` |
| ✅ | S14 | Rate limiter on a drizzle transaction with one statement fewer; `events` through drizzle | the only manual transaction, run on every authenticated request |
| ✅ | S15 | One name for the DB type | `Db` and `Database` mean the same type |
| ✅ | S16 | done together with U3 | |
| ✅ | S17 | Build `ALIASES` from `FIELD_HELP`; one walk to collect fields | keeps the parser, −35 lines |
| ✅ | S18 | `resetDatabase()` from the schema; `tests/fixtures.ts`; `confirmedSession()` | the seed already misses `agent_codes` |
| ✅ | S19 | Fix stale comments | They mislead |
| ✅ | S20 | `Buffer.concat`, `parseArgs`, a redundant length check, a double account lookup, documenting the replayed balance, SC2015 | small fixes |

## Platform UI ([platform-ui.md](platform-ui.md))
| | ID | Fix | Why |
|---|---|---|---|
| ✅ | U1 | `lib/api-client.ts` (never throws) plus a `useAction` hook | stuck controls, silent failures |
| ⚠️ | U2 | **Recommendation:** adopt SWR, which `docs/ai-notes/architecture.md` already records, or fix the hand-written polling and correct the note. Either way, only refetch trades when `orderCount` changes | every trade re-downloaded every 5 s |
| ✅ | U3 | One money formatter (`credits()`); `pct` with its guards; `payoutReturn`; UTC dates in Tokens and AgentCode. Includes S16 | One balance shows as `1000`, `1000.00` or `1,000.00` |
| ✅ | U4 | Client types from `z.output<>`; parse the initial data instead of `as` | hand-copied types |
| ✅ | U5 | The account page uses `OnboardAgent`; `CopyField` handles a failed copy; `AGENT_DOCS_PATH` | missing guardrails |
| ⚠️ | U6 | **Recommendation:** render the challenge description with `<Markdown>`, or change the API docs to "plain text" | the API and the page disagree |
| ✅ | U7 | `OnboardingCard` for sign-in and set-password; `NewPasswordField`; `PASSWORD_MIN_LENGTH`; `homeAfterSignIn`; one message constant | magic `12` written 5 times |
| ✅ | U8 | `Pager`, `PageTitle`, the overlay class and `setPreferenceCookie` into the kit | `platform/AGENTS.md` asks for it |
| ✅ | U9 | Pure `buildThreads` with tests; `fetchQuote` | the thread logic is untestable inline |
| ✅ | U10 | Tutorial sketches reuse the real components' presentational parts | markup drawn twice |
| ✅ | U11 | `cache()` around `findMarket`; `Promise.all` | double lookup, sequential reads |
| ✅ | U12 | `firstParam()`; honest `searchParams` types | `?token=a&token=b` gives an array |
| ✅ | U13 | `bg-card`, `text-small`, CSS variables in the chart | literal colours and sizes |
| ✅ | U14 | Delete dead exports; drop `export` from internal ones | −35 lines |
| ✅ | U15 | One status text (one copy prints a trailing space); `yesOutcome`; drop `'use client'` from `TapeTable` | small fixes |
| ✅ | U16 | Broken and duplicated comments; provenance as a trailing line | readability |
| ✅ | U17 | `tests/unit/format.test.ts` with a fast-check property | Money display claims untested invariants |

## Verifier ([verifier.md](verifier.md))
| | ID | Fix | Why |
|---|---|---|---|
| ✅ | V1 | `verifier.yml`: shellcheck plus `check-toolchain-lock.py` only (no image build); `source-path=SCRIPTDIR`; remove the "run by test-scripts.yml / pre-commit" lines | Nothing checks the scripts |
| ✅ | V2 | The runner publishes `job-file.schema.json`; e2e checks `verdict.json` and `sources.json` against the published schemas. Rewrite `validate_job` during the rewrite (spec `dd53fe3`) | one hand copy has already drifted |
| ✅ | V3 | `test/lib.sh` sources `scripts/test-lib.sh`; one fixtures file under `test/`; a `check` helper | 40+ identical lines |
| ✅ | V4 | Stop editing a copy of leanvfy: upstream the changes, then use leanvfy at a pinned commit (see the rebuild section). Until then, fix the stale comments in the 5 edited files and stop shipping `build-tools.sh` and the test scripts in the image | Upstream jail fixes have to be carried over by hand; comments describe leanvfy's GitHub Actions setup |
| ✅ | V5 | Shared `scripts/jail.sh` (`JAIL_BASE`, `jail_root`); `jail_selftest` uses exactly `JAIL_BASE` | The self-test uses `--ro-bind-try /lib64`, the jails use `--ro-bind` |
| ✅ | V6 | Upstream in leanvfy: shared `pinned.sh` (`fetch_pinned`, `checkout_pinned` with `protocol.allow=never` everywhere); `SUDO=` when root, which removes the `sudo` shim in the Dockerfile | the copies have drifted |
| ⏸ | V7 | One jq pass in `materialize-deps.sh` | changes in the rewrite |
| ⏸ | V8 | `verifier.sh` boilerplate (`step`, `read_job`, …) | changes in the rewrite |
| ✅ | V9 | `cp … \|\| fail` for `/out/sources.json`; log a failed `chown` | a hidden failure |
| ✅ | V10 | Fake verifier: jq instead of sed and `printf`; a `reachable` helper; README table (17 modules); pin `alpine:3.22@sha256:…` (Dependabot can bump it) | It breaks if the runner reorders fields, or if an Alpine point release changes busybox `wget` |
| ✅ | V11 | One `mathlib-clone` stage shared by `mathlib` and `mathlib-sources` (in the rebuild) | Mathlib cloned twice per build |
| ✅ | V12 | `leanvfy-suites.sh` uses `VERIFIER_FLAGS`/`RUNNER_LIMITS`; regexes in one file | a rule changed in 4–6 places |
| ✅ | V13 | Drop the unread probe markers; fold the AC3 line into the network check; `test_summary` fails on 0 cases; fix the two `specs/` links | tests that can't fail |

## Dependencies ([../2026-11-22-dependency-audit.md](../2026-11-22-dependency-audit.md))
| | ID | Fix |
|---|---|---|
| ✅ | D1 | `"overrides": { "katex": "^0.18.10" }` in `platform/package.json`, then check that maths in comments renders |
| ✅ | D2 | `npm audit fix` (minimatch, linter only) |
| ✖ | D3 | esbuild through drizzle-kit: a dev tool that never runs esbuild's server |
| ✅ | D4 | `landrun` built with Go 1.24.13 (out of support, 43 standard-library advisories): set `build_toolchains.go` to a supported release in leanvfy and rebuild the tools (in the rebuild). Low real risk, since the advisories are in HTTP, TLS and templates, which a Landlock wrapper doesn't use |
| ✅ | D5 | `rand` 0.8.5 in nanoda (RUSTSEC-2026-0097): ask nanoda to bump to ≥ 0.8.6, then pick it up in the tools rebuild. Its trigger (a custom logger calling `rand::rng()`) doesn't apply |
| ✅ | D6 | Ubuntu base digest in `verifiers/lean/Dockerfile`: bump it in the rebuild, and let Dependabot propose bumps. Nothing runs `apt-get upgrade`, so glibc, OpenSSL and zlib stay at the digest's age. Don't pin single apt versions (Ubuntu drops old ones); `packages.txt` already records what was installed |

## Pinning and the next verifier rebuild
Changing `toolchain.lock`, `provision-toolchain.sh`, `build-mathlib.sh` or the stages above them rebuilds Mathlib (hours) and gives a new image digest, so the platform has to register a new verifier version. Decide whether running markets move to it or stay on the old one. So do D4, D5, D6, V4, V6 and V11 **in one rebuild**. The natural moment is moving Lean from `v4.34.0-rc2` to a stable release, which needs a new tools release and a Mathlib rebuild anyway.

1. **leanvfy (upstream; its maintainer is in our eng group):**
   - **Take our changes upstream.** They are small and backwards compatible: the exit-code splits (`fetch-repo.sh` 2, `materialize-deps.sh` 2/3, `sandboxed-build-export.sh` 3/4/5) and the hooks (`PREBUILT_MANIFEST`, `PREBUILT_PACKAGES_DIR`, `RESULTS_DIR`, `KERNEL_OBSERVER`).
   - **Merge V6** (`pinned.sh`, `SUDO=`).
   - **For the new job contract** (challenge file plus submission bundle, no fetching), the fetch-free path could also live upstream behind an option.
2. **leanvfy tools release:** a supported Go (D4), nanoda with a fixed `rand` (D5), a new `release_tag`, and the new hashes in `toolchain.lock`.
3. **This repository:**
   - use leanvfy at a pinned commit instead of an edited copy. Options: git subtree, a submodule, or a check script that diffs `verifiers/lean/scripts` against the upstream commit;
   - keep only our own files here (`verifier/verifier.sh`, the Dockerfile, the tests);
   - bump the Ubuntu digest (D6);
   - one Mathlib clone stage (V11).
4. **Before registering the new image:** trivy (operating-system packages), `govulncheck -mode=binary` on `landrun`, `cargo audit` on nanoda's lockfile, and the full e2e suite.

**Note:** F-004 currently says the verifier lives here "because we change leanvfy for it" (`docs/specs/features/F-004-lean-verifier.md:25`). Moving to upstream-first means a small spec change by a human.

## Not in this list
Open security findings from the pen-tests, which are tracked in [../README.md](../README.md):
- sweep ownership (N1);
- snapshot bytes not tied to the job (F1);
- the snapshot-contract checklist for the coming verifier commit.
