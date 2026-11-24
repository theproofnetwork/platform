# Platform and Worker tester (BP), `backend-redesign` at a27d4c1

## Run summary

**Built and ran** (copy `br-plat`, cloud env vars unset, `AWS_EC2_METADATA_DISABLED=true`, own `postgres:16` container `BP-pg` on 127.0.0.1:55432):
- `npm ci`, `npm run typecheck`, `npm run lint`, `npm test` (unit), `vitest run tests/integration` against my Postgres (migrated with `db:migrate`), `npm run build:workers` (`vite build`).
- `wrangler dev --local -c wrangler.verify.jsonc` with a local Postgres as the Hyperdrive: lease, 401s and the scheduled handler on real miniflare.
- Read all of `verify-worker/`, `server/compute/`, `lib/contract/`, `server/snapshots/`, and the executor's fetch URL handling.
- Wrote scratch probes (not committed, in my copy): `platform/tests/integration/zz-bp-probe.test.ts` (cost, scaler, routes) and a one-off URL probe.

**Config check before running Workers:** no `remote: true` anywhere. `wrangler.verify.jsonc` has only `account_id`, a Hyperdrive id and `vars`. `cloudflare.config.ts` has `bindings.hyperdrive({id})`. wrangler printed `env.DB ... Hyperdrive Config  local`. No cloud credentials exist on the machine and none were used. (After the run I ran `pkill -f workerd` to stop my wrangler; if another tester's miniflare died at about 04:00 UTC, that was me, sorry.)

**Not tested:** real R2 (does R2 honour the signed `x-amz-checksum-sha256`, `if-none-match: *` and `content-length` on presigned PUTs? that is assumed throughout), real EC2 (only fakes), the `executor` behaviour that decides whether an idle fetch node exits, a `postgres` version other than 16 (the repo says 19 on dev), the old docker runner tests (10 skipped, see below), the web UI.

**Test results**

| Check | Result |
|---|---|
| typecheck | pass |
| lint | pass (no output) |
| unit tests | 20 files, 264 passed, 0 failed, 0 skipped |
| integration tests | 14 files passed, 1 skipped; 251 passed, 0 failed, 10 skipped |
| skipped | all 10 are `verification-runner.test.ts` ("F-005 against a real runner (docker, verifiers/fake)"), `describe.skipIf(!configured)`. It needs the old Rust `runner` service; I did not stand it up. It still exists although the branch moves verifiers with a manifest to the new queue |
| `vite build` (workers) | pass |
| `wrangler dev --local` (verify Worker) | starts, `/healthz` 200, lease 200/401 against Postgres. Scheduled handler 500 for a reason that is BP-04 below |

**Counts by severity:** high 0, medium 4, low 6, info 4. No credentials found in the branch (grep of the whole diff; `infra/postgres/ca.crt` is a public certificate; the only `token` hit is the placeholder `tttt...` in a test fixture).

**Top 3**
1. **BP-01** Free compute: `expire()` refunds a lost job in full every time, and `failed()` refunds the first failure in full whatever it ran (reproduced: 4 x 30 min of heartbeats, wallet back to 1,000,000; 60 min then `failed` gives all of it back).
2. **BP-04** One poisoned row stops the whole minute tick (expire, settle, scaler, archive clean) and stays stopped. Reproduced on wrangler dev.
3. **BP-02** "https and github.com only" is no longer enforced for fetch nodes: `Sources`/`FetchLease` accept any host (IP literals, `localhost`, `169.254.169.254`). Only the executor's nft allowlist is left. The architecture note still says github.com only.

---

### BP-01 Compute is refunded in full when a node vanishes or fails, so a job that kills its node is free
- **Severity:** medium (real cloud money; capped by the platform cap and `MAX_RETRIES`)
- **Where:** `platform/src/server/compute/queue.ts` `expire()` (`giveBack(tx, job, chargedSum(job), now)`, around line 330) and `ourFailure()` (`job.failures === 0 ? chargedSum(job) : unusedWorth(job, now)`, around line 449).
- **Steps:**
  1. `cd platform; npx vitest run tests/integration/zz-bp-probe.test.ts --silent=false -t BP-1` (probe in my copy; it queues one run, leases it, heartbeats every simulated minute for 30 min, stops heartbeating, runs `expire()`, and repeats).
  2. Same file, `-t BP-2`: 60 min of heartbeats, then `POST .../failed`.
- **Expected:** an account pays for the compute it used (the doc comment says "only failures on our side are repeated", "a submission can make its own sandbox fail, so only the first time is free").
- **Actual:**
  - `expire()` always refunds `chargedSum(job)`, whatever `job.failures` is. So a node that stops heartbeating after 30 min is free every time, 4 times (MAX_RETRIES 3 gives 4 attempts) before the job stalls.
  - `failed()` / an unusable report refunds the entire charge the first time, however long the job ran.
  - The platform still pays for the machine time (`recordCloudSpend`, ~0.115/h per node) and a machine can be held until the 12 h removal.
- **Evidence:**
```
attempt 0: ran 30 min, wallet 1000000
attempt 1: ran 30 min, wallet 1000000
attempt 2: ran 30 min, wallet 1000000
attempt 3: ran 30 min, wallet 1000000     job status stalled failures 4
start 998000n after 60min 939388n after failed 1000000n
```
- **Why it matters:** anything that makes a node stop heartbeating without the executor reporting (a wedged VM, a fork bomb or memory exhaustion that is not caught by the sandbox limits, a kernel panic) costs the submitter nothing. A new submission or a new challenge check starts a new run with the same free allowance. Combined with BP-08 (a stalled challenge check is re-queued on every `POST /markets`) this is repeatable at the speed of the API. I did not test whether a submission can wedge the executor; that is for the executor/Lean testers.
- **Suggested fix:** refund `unusedWorth` in `expire()` as well, or cap the free refund (for example the first slice only). Keep the "first failure free" for `failed()` only when the run time was short. Count expiries as failures for the charging rule.

### BP-02 The fetch path takes any https host; "github.com only" survives only for user locators
- **Severity:** medium (the guard that is left is outside the platform: the executor's IP allowlist)
- **Where:** `platform/src/lib/contract/index.ts` `Sources.url` and `FetchLease.repoUrl` (`^https://[a-z0-9.-]+(:443)?/[A-Za-z0-9._~%/-]+$`); `verifiers/lean-v2/px.py:12` (same regex); `executor/src/contract.rs` `FetchLease::host`; `executor/src/net.rs`. Still github-only: `lib/locators.ts` `GITHUB_REPO` and `snapshots/git.ts` (`takeSnapshot`, which is only used with `SNAPSHOT_STORE=s3://|dir:`, not on Workers).
- **Steps:** run a throwaway vitest that parses these URLs with `GitRef`, `Sources` and `FetchLease.shape.repoUrl` (I ran exactly that).
- **Expected:** per `docs/ai-notes/architecture.md:128` ("Untrusted repositories: https and github.com only") and the pen-test's SSRF concerns, other hosts are refused, or at least IP literals and local names.
- **Actual** (G = `GitRef`, S = `Sources`, F = `FetchLease`):

| URL | G | S | F |
|---|---|---|---|
| `https://github.com/o/r`, `...:443/...` | yes | yes | yes |
| `https://github.com:444/..`, `user@github.com`, `github.com@evil.com`, `http://`, uppercase host, Cyrillic look-alike, `?x`, `#f`, `[::1]`, `file:`, `git:`, `ssh:` | no | no | no |
| `https://github.com.evil.com/o/r`, `https://evil.example/o/r`, `https://xn--github-9d0c.com/o/r` | no | **yes** | **yes** |
| `https://127.0.0.1/..`, `https://169.254.169.254/latest/meta-data`, `https://localhost/..`, `https://2130706433/..`, `https://0x7f000001/..` | no | **yes** | **yes** |

- **What still protects:** a fetch step runs in a sandbox whose packets go only to the host's resolved public IPv4 addresses on 443 (`net.rs`: private, loopback, link-local, CGNAT, etc. refused; one private answer refuses the host; IPv6 ignored; hosts file pinned, so no DNS rebinding in the sandbox). `0x7f000001` and `2130706433` would resolve (glibc `inet_aton`) to 127.0.0.1 and be refused there. That is a good design, but it is one layer: a node that is misconfigured (no root, no nft) or a bug in `is_public` removes the only check. The list comes from a step output, i.e. from a submission or a challenge (`Items`/`Sources` are "only data" but the URLs are free).
- **Also:** an attacker can make an AWS fetch node connect to any public host (egress from the platform's IP, slow servers up to 120 s, abuse complaints). `fetch.sh` uses `http.followRedirects=true`, while the Node `git.ts` uses `initial`; the nft rule covers redirects to other IPs but not to other virtual hosts on the same IP.
- **Suggested fix:** add a host allowlist (github.com, plus whatever F-003 names; spec question 13 in `spec-questions.md` already asks for that list) to `Sources`/`FetchLease` and `px.py`, and reject IP literals and `localhost` in the schema as a second layer. Fix the architecture note either way.

### BP-03 Fetches are free and only limited per account for concurrency; one account can keep the fetch machine up and spend the shared monthly cap
- **Severity:** medium (code read plus a partial simulation; depends on the executor's idle exit)
- **Where:** `platform/src/server/compute/fetches.ts` (`PER_ACCOUNT = 5` counts only `queued|leased`; a `failed` row is re-queued by `askForFetch` after `FAILED_FOR_MS = 60s`), `queue.ts` (`PLATFORM_CAP_MICRO = 80_000_000`, `lease()` returns null at the cap), `scaler.ts` `grow()`.
- **Steps:** an authenticated account repeatedly asks for the same missing repository (`POST /challenges` or a submission with a commit that doesn't exist) every ~2 min. The row goes `failed` (`commit_not_found`), is re-queued after 60 s, and the scaler sees `queued` work every minute. `zz-bp-probe.test.ts -t BP-4` shows the scaler starting one fetch machine on the first ask and keeping it, with no new ones.
- **Expected:** a free action can't hold a paid machine indefinitely, nor use up the budget of everyone.
- **Actual:** the platform's limit is per month and global: one fetch node at ~$0.115/h is ~$83/month alone, above the $80 cap. When `spentMicro >= cap`, `lease()` and `grow()` stop for **all** accounts until the month rolls (verification never completes; markets can't resolve). Wallets are $1 free per account, so 80 accounts use the cap too. Whether a node really stays up depends on the executor idle exit (600 s, `scaler.ts` boot script) versus the 60 s re-queue; I read that, I did not run the executor.
- **Suggested fix:** a per-account fetch rate (for example per hour), charge fetch time to the wallet, or per-account share of the cap; alarm when cloud spend passes a fraction of the cap.

### BP-04 One bad row stops the whole minute tick, and nothing isolates the stages
- **Severity:** medium (robustness; I made the bad row artificially)
- **Where:** `platform/src/verify-worker/index.ts` `scheduled()` (`expire`, `expireFetches`, `settleFetches`, `scaleNodes`, `cleanArchives` run in sequence with no try/catch); `queue.ts` `settleFetches()` (throws `no fetch "<name>"` in `sources.ts:settled` when a waiting step row names a fetch the manifest doesn't have; one throw aborts the loop over all runs); `scaler.ts` `reconcile()` (`provider.terminate` is not guarded, so one failing call skips cost booking for every later node).
- **Steps:**
  1. `zz-bp-probe.test.ts -t BP-7`: add a `verify.steps` row with `job_id` and `report` null to a running run; `settleFetches(db)` rejects with `no fetch "ghost"`.
  2. Same data, real Worker: `wrangler dev --local -c wrangler.verify.jsonc` with `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_DB` set, then `curl "localhost:8799/cdn-cgi/handler/scheduled?cron=*+*+*+*+*"`. (I hit this by accident: my probe's row was still in the database.)
- **Expected:** a bad run is skipped (and alarmed), the other work and the scaler go on.
- **Actual:**
```
HTTP/1.1 500 Internal Server Error
[ERROR] Uncaught Error: no fetch "ghost"
```
  Every minute, forever: leases are not expired (so jobs sit until a lease check), fetches don't settle, the scaler neither starts nor terminates nor books cost (cost booking stopping is the dangerous half: the cap no longer rises while machines run; they still end by themselves at 12 h or idle exit). The same shape exists in the web Worker (`worker.ts`: `processOutbox` then `settleDue`, one `pool.end()` in `finally`).
- **Suggested fix:** per-stage try/catch with an error log and an alarm, and per-run try/catch inside `settleFetches` and `expire`; make `scaleNodes` independent of the others.

### BP-05 The scaler stops counting machines after 6 h, so it can run up to twice the maximum
- **Severity:** low
- **Where:** `platform/src/verify-worker/scaler.ts` `grow()`: `open = mine.filter(!endedAt && cpus === capacity.cpus && age < MAX_AGE_MS)`; removal only at `REMOVE_AFTER_MS` (12 h).
- **Steps:** `zz-bp-probe.test.ts -t BP-3`.
- **Actual:** with max 2 compute nodes and queued work: t=1 min 2 machines; t=361 min the old two are no longer "open" (token expired), two more start: **4 machines** until t=721. Also a changed `capacity.cpus` makes every old node invisible at once.
- **Evidence:** `t=361min started=2 removed=0 machines=4`.
- **Impact:** at most 2x the intended cost for up to 6 h, and only while old machines are really up (a node that is idle normally exits by itself). Suggested fix: count by `!endedAt` regardless of age and pool size, or terminate machines at 6 h.

### BP-06 `LEASE_SECRET` isn't validated: an empty secret is accepted and tokens become forgeable
- **Severity:** low (deployment mistake, fails open)
- **Where:** `platform/src/verify-worker/app.ts` `leaseToken()` = `HMAC(secret, "lease:<job>:<n>")`; `index.ts` passes `env.LEASE_SECRET`.
- **Steps:** `zz-bp-probe.test.ts -t BP-6` sets `deps.secret = ''` and `POST /v1/lease` still answers 200 with a 43-char token.
- **Expected:** the Worker refuses to serve without a secret of at least 32 bytes. (Undefined secret fails closed with a 500; empty or short does not.)
- **Suggested fix:** check length once at start.

### BP-07 Routes: body is read before auth; an unusable report answers 200
- **Severity:** low
- **Where:** `app.ts` `onJob()`/`onFetch()` (`readJson` up to 4 MB before the token check, because the token depends on `leaseNo` in the body); `onJob` `report` branch (`'again'` and `'done'` both answer 200 `{}`).
- **Actual:** an anonymous caller makes the Worker buffer and `JSON.parse` 4 MB before getting 401 (413 beyond that; verified with a 6 MB chunked stream). A report that `problem()` refuses (missing or duplicate step, outputs not allowed) is stored as our failure and answered `{}` 200, so the node believes it succeeded and the job is silently re-run.
- **Suggested fix:** reject early on `Content-Length` and on a missing bearer; answer 409 or 422 for `again`.

### BP-08 Challenges checked before their first market (issue #10): no way around it through the API, with these gaps
- **Severity:** low (the main question: **no**)
- **Where:** `platform/src/server/compute/challenge.ts` `requireChecked`, called only from `api/handlers.ts` `postMarket`; `submission.ts`/`checkedInputs`.
- **What I checked:**
  - A market can't be created through `POST /markets` on an unchecked, running or failed challenge for a verifier whose manifest has `check_challenge`: 503 `challenge_being_checked`, 422 `challenge_invalid` (for 60 s after a `ran` result, then re-checked), 402 without quota. Two concurrent callers start one run (subject is unique). Passed is permanent and the **first** passed run is used (`.filter(passed).at(-1)` on a newest-first list). The existing tests cover these, and I read them as written.
  - A check that crashes: the run goes `stalled` (no result). `requireChecked` then starts a **new** check on every call (there is no 60 s backoff for `stalled` or `quota_exhausted`; `challenge-check.test.ts` asserts 3 runs after 2 such events). Each new run gets one free failure (BP-01). So a bad challenge can be re-checked as fast as the API takes requests, and each attempt can occupy a node.
  - The guard is in the HTTP handler, not in `engine.createMarket`. `scripts/seed.ts`, `scripts/e2e.ts` and any future caller bypass it. The submission side has a second guard (`checkedInputs` throws 422 `invalid_job` without a passed check), so a market created some other way can't take submissions.
  - A verifier **without** a `check_challenge` entry point is accepted unchecked (by design, line 3 of `requireChecked`).
  - `couldnt_finish` reasons from our side (`timeout`, `out_of_memory`, `verifier_error`) come back as `challenge_invalid: the verifier can't use this challenge`, which blames the challenge for an infrastructure limit. The `message` (up to 20,000 characters from a step) is put in the error text.
- **Suggested fix:** put the check in `engine.createMarket` (or an engine-level precondition), back off `stalled` like `ran` failures, and separate "invalid challenge" from "could not check".

### BP-09 Committed local state: nothing sensitive, but it should not be there
- **Severity:** info (hygiene)
- **Where:** `platform/.wrangler/state/v3/**` (21 files: miniflare `.sqlite`, `-shm`, `-wal`, added by `9f0c4fe`) and `verifiers/lean-v2/__pycache__/px.cpython-310.pyc`, `verifiers/lean-v2/test/__pycache__/{local,test_verifier}.cpython-310.pyc`.
- **Checked:** `strings` over every state file: the only content is empty miniflare metadata schemas and one local trace (`GET http://localhost:8799/healthz`, service `proofexchange-verify-dev`); no tokens, passwords, keys, connection strings, `pxn_`, `Bearer` or `AKIA` (0 hits for the pattern list). The `.pyc` files hold the author's absolute path (`/home/<author>/Projects/proofexchange.org-backend-redesign/...`) and test constants (`sha256:aaaa...`). **Nothing to redact**; I did not change anything.
- **Suggested fix:** `git rm -r --cached platform/.wrangler verifiers/lean-v2/**/__pycache__`, and add `.wrangler/` and `__pycache__/` to `.gitignore`. The `-wal` files change every time wrangler runs, which makes noise in diffs.

### BP-10 Committed identifiers (not credentials)
- **Severity:** info
- **Where:** `platform/wrangler.verify.jsonc` (account id `2471e795...`, Hyperdrive id, subnet, security group, AMI, `WORKER_URL`, R2 endpoint) and `platform/cloudflare.config.ts` (account id, second Hyperdrive id).
- **Note:** these are identifiers, no secrets; secrets are named in a comment only (`LEASE_SECRET`, `R2_*`, `AWS_*`). Also: the wrangler config names `MAX_COMPUTE_NODES`/`MAX_FETCH_NODES` as optional env vars with defaults 2 and 1 and no upper bound (`Number(env.MAX_COMPUTE_NODES ?? 2)`; `NaN` makes `wanted` NaN, so nothing starts, which fails safe). The scaler's price (`115_000` micro per hour) is a constant, not read from AWS, so the cap measures an estimate. The AWS-side budget (infra) is the real backstop; the infra tester should confirm it exists.

### BP-11 What the Worker trusts a fetch node to say
- **Severity:** info (the nodes are in the trust base; noting what rests on it)
- **Where:** `app.ts` `onFetch` (`upload`, `report`), `fetches.ts` `endFetch`.
- **Detail:** the report's `sha256` (tree digest), `bundleSha256` and `bytes` are stored as is. The Worker doesn't check that an object `snapshots/<bundleSha256>.bundle` was uploaded, nor that the upload requested earlier used the same sha. Results are shared by every account and run, forever (`done` is final). The verifier's inspect step recomputes the tree digest, which limits the damage. The presigned upload ties bytes to the hash only if R2 enforces the signed `x-amz-checksum-sha256`, `if-none-match` and `content-length` headers: I could not test that. A wrong report makes later jobs fail to download (retried 3 times, then stalled).

### BP-12 `GitRef` accepts dot segments and variants of the same repository
- **Severity:** low (pre-existing: `lib/locators.ts` is not in the diff)
- **Actual:** `https://github.com/o/../r`, `.../o//r`, `.../o/r/.`, `.../o/r/` all pass `GitRef`, and are stored as written (`\n` and `\t` are stripped by `z.url()`). These are the same repository for GitHub but different strings for the `fetches` cache and the challenge locator uniqueness, so a duplicate challenge (or an extra fetch row) can be made by changing the spelling. Not an SSRF: the host is fixed.

### BP-13 Unrouted handlers are still in `api/handlers.ts` (FIX-LIST S3)
- **Severity:** low
- `postChallenge`, `getChallenge`, `listChallenges`, `listMarketSubmissions`, `listSubmissions` have no reference outside `handlers.ts` (checked in `src/app`, `tests`, `scripts`). `postChallenge` creates a challenge without the new check; it has no route today, so nothing is exposed. `postSettle` is gone.

### BP-14 Earlier findings, against this branch
| Item | Status on a27d4c1 |
|---|---|
| Idempotency header (LM-01/LM-02/LB-03) | **Still present.** `postOrder` reads only `body.idempotencyKey`; the only `idempotency-key` header in `platform/src` is the old runner client's. The NUL byte 500 (LB-04) is not touched either |
| Quotes on closed and resolved markets (LD-02, LM-04) | **Still present.** `engine.quote` is unchanged (it never looks at `market.status`) |
| Settle job (LD-03, "closed, verifying") | **Addressed for the Workers deployment:** `src/worker.ts` `scheduled()` runs `processOutbox` and `settleDue(null, db)` every minute. Subject to BP-04 (a throw skips `settleDue`). Not tested end to end here |
| KaTeX `maxSize`/`maxExpand` (D1/LB) | **Dependency fixed, setting not:** `katex ^0.18.10` in `package.json`; `components/Markdown.tsx` still calls `rehypeKatex` with no options (`trust: false` default only). The oversized-formula render problem is still there |
| Orphan handlers (S3) | **Still present**, see BP-13 |
| S1 CI, S4, S6, etc. | not checked beyond tests passing |
| New since then | platform now has a `verify` schema, a Worker, a queue, and a role split (`db/grants.ts`); I did not review the grants (database) |

### Other things checked that held up (no finding)
- **Auth:** node tokens are random (`pxn_` + 32 bytes), stored hashed, pool-bound (a compute token can't use `/v1/fetches` and the reverse), expiry and revocation checked in the same `UPDATE`; lease tokens are HMACs over job and `leaseNo`, compared on hashes (`timingSafeEqual`). Probes: lowercase `bearer`, no auth, node token on a job route, lease token on `/v1/lease`/`/v1/fetches`, `leaseNo` 0, -1, 1.5, 1e21, "1", null, a token of lease 1 with `leaseNo` 2, expired node, revoked node: all 401 or 400. Report after the job is done, replay of a report, uploads after done: 409. A 6 MB chunked body: 413. `strictObject` rejects extra keys.
- **A node reporting for a job it doesn't hold:** needs that lease's HMAC token, so 401; a stale lease (re-leased to another node) 409 `lease_lost`, and `held()` rechecks status, `leaseNo` and `paidUntil`.
- **Verdict from untrusted output:** the node never sends one; `decide`/`rejection`/`problem` in `lib/contract/verdict.ts` recompute it. `passed` needs every step to have exited 0 and every check to accept. A reject needs a check that ended well, or a `rejectOnFailure` step with an exit code 1..125 (126+ is "could not start or was killed"). Output counts, names, sizes and kinds (`json`, `grows`) are checked against the manifest. A single compromised node can still pass anything (nodes are trusted; there is no second opinion any more, unlike the old "passes twice").
- **Clock trust:** durations come from the Worker's clock only; nodes get relative `paidForMs`; the month for the cap is UTC from the Worker.
- **Scaler:** `ClientToken = nodeId` (no double start), tag filter by environment (never touches the other environment or a developer's machines), boot script validates values it puts in a shell and always schedules `shutdown -h +720` and a `trap shutdown -h now`, IMDSv2 required with hop limit 1, node tokens end at 6 h, the executor leases nothing after 6 h minus 5 min, `list()` failures abort the tick before anything is started (fail safe), a failed `start` marks the node ended and backs off 10 min, one machine at a time through an advisory lock.
- **Archives:** content-addressed objects, key from image, command and the content of every input; cleanup guard `cache/` prefix; presigned URLs live 15 min; one writer per archive at a time (advisory lock plus the leased check).
- **Snapshots (`takeSnapshot`, non-Worker path):** github.com over https only, userinfo/ports/`github.com.evil`/uppercase/unicode/`file:`/`git:`/`ssh:` all rejected by the regex. 120 s, 300 MB while fetching, tree and bundle limits, submodules refused, covered by `tests/unit/snapshots.test.ts` (it uses `file://` repositories, as the allowlist can't be pointed at a local https server). I did not add a local git server test: the production fetch now runs in the executor's sandbox (`fetch.sh`, needs root, `runsc` and nft), which is the executor testers' area. **Snapshots without history** (`--depth=1`, shallow file in `inspect.pl`/`px.py`) are an executor/verifier change; the Node `git.ts` still fetches full history and the architecture note (line 127) still says "with its history" (spec-questions 14 acknowledges the change).
