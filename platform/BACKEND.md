# The backend

What is built, why, and how to run it (issues #8 and #10). Not in production yet. The formats are in `src/lib/contract` (JSON Schemas: `../contract`); writing a verifier: [verifiers/README.md](../verifiers/README.md); the Lean verifier: [theproofnetwork/lean-verifier](https://github.com/theproofnetwork/lean-verifier).

## Parts

| Part                                               | Where                                          | Task                                                                                                | Can reach                                                                                                             |
| -------------------------------------------------- | ---------------------------------------------- | --------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Web Worker (`platform/src/worker.ts`)              | Cloudflare, vinext                             | pages, `/api/v1`, trading; every minute: verdicts, copied submissions, due markets                  | Postgres as `app`, the verification Worker (service binding)                                                          |
| Verification Worker (`platform/src/verify-worker`) | Cloudflare, behind Access                      | leases, reports, uploads, fetch and image queues; every minute: lost leases, machines, old archives | Postgres as `verify`, R2, AWS, the web Worker (service binding)                                                       |
| Compute node (`executor/`, Rust)                   | AWS `m7i-flex.large`, only while there is work | runs a job's steps in gVisor, one sandbox each, without network                                     | verification Worker, R2 through presigned URLs, public registries. No inbound port, no database, no cloud credentials |
| Fetch node (`executor/`, fetch mode)               | same                                           | copies repositories and images; runs nothing of them                                                | also the one host a repository is on                                                                                  |
| Postgres 19                                        | one VPS, dev and prod apart                    | schemas `public` (app) and `verify`                                                                 |                                                                                                                       |
| R2                                                 | Cloudflare                                     | `snapshots/`, `evidence/` (for good), `cache/` (archives), `images/`, `work/` (7 days), `nodes/`    |                                                                                                                       |

The roles are the point of the split: `verify` writes only its own schema, so whatever happens there can't touch markets or play money (`db/grants.ts`). The web app reads what ended from the outbox. `app` reads neither `verify.archives` nor `verify.nodes`: what the backend is doing is on the operators' dashboard, which reads the database as a read-only role ([ARCHITECTURE.md](ARCHITECTURE.md#admin-views-live-in-a-separate-dashboard)).

## From a submission to a verdict

1. The web app stores the submission (`snapshotting`) and asks for a copy of its repository. From then on it counts as submitted and holds its market. A machine is woken.
2. A fetch node copies the repository at that commit as a git bundle. The web app is told, and starts a **run**: one use of a verifier's entry point.
3. A run's steps are grouped. A **job** is what is leased: one group. Groups wait for those they read from, and others run at the same time.
4. A node leases the job that is due, pays its first two minutes from the account's wallet, and renews every minute. A run costs at least one minute, whatever its jobs took. It stops at the end of the paid time even when it can't reach us.
5. It reports how each step ended, with hashes. It never sends a verdict: `lib/contract/verdict.ts` is the only place that decides one. A check that rejects ends the run early.
6. The verdict and an outbox row commit together, the web app is told at once, and cron is the fallback.

**Run once:** what ran is final. Only failures on our side are repeated, at most 3 times; then the run stalls and operators are told. **Fencing:** each lease has a higher number, and a report from an older one is refused.

**A challenge is checked before its first market:** until the verifier's `check_challenge` has passed, `POST /markets` answers 202 with a pending market that opens by itself once it passes (issue #72; before that, 503 `challenge_being_checked`). Its export is fixed from then on and an input of every submission's run. The creator pays.

## Money and fair use

- **Wallet** (`compute/wallet.ts`): real money, never play money. $1.00 free per account, refilled over 30 days; top-ups; pay as you go with a credit limit. A job runs until it ends or the wallet is empty: `quota_exhausted`, the time used stays charged.
- **Failures of ours** are refunded the first time, at most 20 minutes of a job and 5 jobs a day, as a submission can make its own sandbox fail. A failed job is tried three more times, after 30 s, 1 and 2 min, and on another node first; then its run is `stalled`. A node that fails three jobs which then end well on another gets none for 30 min. A node that couldn't reach the Worker may report up to 15 min late, while nobody else has the job.
- **Per account:** 10 open runs (`accounts.max_open_runs`, #249: set per account in the database; `NULL` is no limit, as for `qedmarket`, which seeds many markets), 5 submissions being copied, 100 new repositories a day (500 for its runs), 20 minutes of fetching (60). The queue serves whoever has the least running; fetching goes to challenges and submissions first, and to runs' fetches after five minutes, then to whoever kept nodes busy least. A submission takes its run's place when it is stored, and is refused when its account's day of fetching is used up.
- **Machines per pool** (`verify.pools`, #255): set in the database with `npm run pool:max -- --pool compute --max 6`, read by the scaler on every tick, so a change needs no deploy (a deploy also restarts the nodes). A pool without a row uses the Worker's `MAX_COMPUTE_NODES` / `MAX_FETCH_NODES`, and nothing goes above `MAX_MACHINES` (20). Lowering it only stops new starts. The AWS account's vCPU quota is the real ceiling (an `m7i-flex.large` is 2 vCPUs); this is a cost control, and a way to leave vCPUs to the other pool.
- **Platform:** $80 a month, of it $15 for fetching; at 80% nothing new is accepted of the free quota (503 `budget_exhausted`), and what was accepted runs; operators hear at 50%.

## Reuse

- **Archives** (`grows` outputs, `compute/archive.ts`): kept between runs, only ever get more files. The key is a hash of everything the step can read, so nothing that differs can share one. One job at a time adds. A whole one is served without a node.
- **Results** of a group whose steps all ended with 0, without checks, evidence or archives: found the same way.
- **Taken without a node** (#274): a job that a result or a whole archive covers is done when it is queued, and its run goes on in the same transaction until a job needs a machine. One queued before it was covered is done right after the report that added to the archive it waited for (after the answer, for 10 s at most), and otherwise by the minute's sweep (`settleHits`), before the scaler counts what waits; that one also finds results another run made meanwhile, which jobs can't be looked up by. A lease still does the same for anything left, for 15 s at most (`LEASE_BUDGET_MS`), then answers that there is nothing: a node gives up on a request after 30 s, and a job leased after that would wait for its lease to run out. Settling isn't part of the report's transaction: locking other runs there would take locks out of order. Before, only a lease did this: such jobs waited for a machine, started machines that then idled out because they never got a real job, and a chain of them moved one group per lease call.
- **The scaler counts what a node could lease now** (#298): jobs that share an archive (`archive_key`) are leased one at a time, so the scaler counts them once, and not at all while one of them is leased, as `lease()` hands them out. Counting every queued job kept a spare node for each job waiting behind a long one: it polled, got nothing, was retired after a few minutes idle and replaced. Chosen over only saying on the board why such a job waits.
- **Out of quota:** the node sends SIGTERM to a `grows` step in time; it saves and the run ends. Submitting again goes on from there. No run waits for quota, and no market waits for it.
- **How long:** results, and archives that only one submission can use or that were never finished: a day after last use, two after they last grew. Other archives: until 100 GB are reached, then the least recently used.
- **On a node:** unpacked images, and unpacked directories that steps read (`executor/src/cache.rs`), read-only, while there is room.
- **Which node** (#23): a node asks for work with the digests of its unpacked images and the hashes of its unpacked directories (at most 64 and 256, the most recently used first). A job counts how many of its images and of the directories it reads from earlier groups a node has. Among the accounts with the fewest jobs running (the fairness order is unchanged), the node gets the job it has most of, then the oldest. For 15 s after it is due, a job is also left to an idle node that has more of it and asked in the last 10 s. Only the first 100 jobs in line (in the order without what nodes have) are looked at for this, so a long queue costs a lease little, and a node's lists are written only when they changed. What a node says counts only while at least 90% of its last 10 leases ended well, and at least one did, and while it holds fewer than 2 jobs that need what it says it has. A lease ends well when the node reports; it ends badly when the node failed the job (or had no room, or its lease ran out) and the job then ended well on another node, as for benching, so a submission that fails everywhere turns off no node's preference. So a node that says it has everything and stalls never gets first pick. A node that says a copy was bad, of a copy that isn't the one in use, isn't penalized, but doesn't get that job again for 10 min and isn't waited for as warm for it; of the copy in use it may go on at once, as that copy is made again. A node may lie: it only chooses for itself, and holds a job up 15 s at most, as every input is still checked by its hash. A node that says nothing has nothing, which is the old order. The Worker reads at most 64 KB of a lease request, and of each list only the first 64 or 256 entries. Archives that a job extends aren't kept on a node, so they don't count.

## Isolation

- A sandbox per step: no network, read-only image and inputs, limits for CPU, memory, processes, disk and time, as `nobody`. `/out` is a file system of its own. Only plain files are taken from it, never through a link.
- gVisor caches what a step reads of the image and of its inputs (`--file-access-mounts=exclusive`, issue #19): nothing changes them while a step runs, and the cache is the sandbox's own. `/out` isn't cached (a mount hint, `share: shared`), because the node looks at its size while the step runs.
- Images are hostile until unpacked in a sandbox. Our copy of one is its registry's manifests and blobs, which each node checks against the image's digest.
- A fetch reaches the public addresses of one host on port 443, enforced outside the sandbox.
- A node checks its own sandbox before it leases anything (`selftest.rs`).
- **Accepted:** machines are shared, and a verifier runs once. Who escapes gVisor controls that machine until it ends, and can forge reports of jobs it leases. Nodes hold no credential but their tokens, lease nothing after 6 hours and are removed after 12.

## Decisions

- **Yannick:** quota instead of a time limit; scale to zero on AWS; a challenge belongs to one verifier, with that verifier's fields, and the repository is optional; submissions are repositories for now; axioms are fixed, except that a challenge may be constructive (no `Classical.choice`, #45); submission exports aren't kept (only their hash), challenge exports are kept for good; no trial run when a verifier is registered; pausing and voiding markets is #16; a new deployment starts fresh. Merging doesn't wait for a full Mathlib build, nor for the frontend.
- **vinext** instead of issue #8's OpenNext, as Cloudflare recommends. Only `server/runtime.ts` and `src/worker.ts` know it. Deploy with `vinext-cloudflare deploy` (gradual), as a plain deploy answers 503 for a moment (vinext #3623).
- **Two Workers per environment.** Previews (#15) would share the dev pair.
- **qedmarket.com is the dev web Worker, behind a shared password (Benedict, 2026-11-26).** The old site on ben-docker-1 is gone from the apex. Cloudflare Access no longer guards the web Worker; `SITE_PASSWORD` (HTTP Basic, any user name, then a cookie) does, in `server/site-gate.ts`. API keys pass to `/api/v1/*` without it; `/healthz` is open. The verification Worker stays behind Access.
- **staging.qedmarket.com is the dev web Worker; qedmarket.com is a placeholder until production (Benedict, 2026-11-26).** This replaces the line above. The dev Worker moved to `staging.qedmarket.com` (`BETTER_AUTH_URL` too). The placeholder Worker `qedmarket-placeholder` (`src/placeholder-worker`, `wrangler.placeholder.jsonc`) answers on `qedmarket.com` and redirects `www` to it. It shows a page that links to staging, and the production web Worker takes the domain over at the cutover. Both are behind the login user `qed` (`SITE_USER`, a plain variable) and the `SITE_PASSWORD` secret. With `SITE_USER` set the gate checks the user name too, and the cookie depends on both.
- **Production setup (Benedict, 2026-11-30, #84).** One `cloudflare.config.ts` for both web Workers, chosen by `DEPLOY_ENV=prod`, so the two can't drift apart; the verification Worker has its own `wrangler.verify.prod.jsonc`, since wrangler has no such switch. Production's AWS resources are a second stack in the same account (`proofexchange-nodes-prod`: its own network and scaler user, which may only start and stop `prod` machines), not a second account. The web Worker is at qedmarket.com, behind the shared login for now (soft launch); www redirects to it in the Worker, and the placeholder Worker is gone. The node bundle is the one staging runs, copied, since this Mac can't build the Linux executor. Admins: `benedict.armstrong@inf.ethz.ch`, more later.
- **Hyperdrive** through Tunnel and Workers VPC, with `verify_full`, without query caching. A pool per request: Workers cancels a request that uses another's connection.
- **Few round trips to Postgres, and the staging Worker near it (2026-12-01).** Postgres is ~200 ms from a Worker in North America, and every query a request waits on adds that. So reads that don't need each other's results go out together (`Promise.all`), never one after another: in `hydrate`, the grouped lists, the home and problem pages and `/healthz`. Both web Workers also have Smart Placement on (`cloudflare.config.ts`), so Cloudflare runs them near the database instead of at the visitor's edge: on staging that cut page times by three to five (#280). A request that never reads the database, such as a redirect, now pays one trip to the Worker's location.
- **Pages stream (#289).** The frame (header, footer, a placeholder shaped like the page) goes out at once and the content follows as it is read, in React `Suspense` boundaries (`components/Skeleton.tsx`): the home page's markets, the problem page after its lookup, and the header's viewer part and banners. Not `loading.tsx`: once a page streams, `redirect()` and `notFound()` can no longer send a 3xx or 404, so whatever decides those (the problem lookup, its canonical path) runs before the boundary.
- **CloudFormation for AWS,** once, by the account's owner; OpenTofu for Cloudflare. The Workers deploy themselves.
- **A manifest without expressions:** all logic is in the verifier's containers.
- **Replaced:** the runner service with SQLite and its HTTP API, one VM per run, the two-run rule, S3 with Object Lock, Postgres in compose, Traefik.

## Running it

**Deploy dev**, in `platform/`. `deploy-dev.yml` does **only the Worker deploys** from GitHub (token in the secret `CLOUDFLARE_DEV_TOKEN`): after a change in `executor/`, the node bundle has to be built, published and named in `wrangler.verify.jsonc` by hand, or the machines keep running the old executor. Migrations are by hand too, but both deploy workflows refuse to deploy when the database is behind: they first read the running Worker's `/healthz`, whose `migration` is the newest migration the database ran, and fail if the checkout's journal has a newer one (`scripts/check-deployed-migrations.ts`, #241). Checking instead of migrating keeps invariant 8 and keeps database credentials out of GitHub; the runner can't reach the database anyway. Staging was down for signed-in users on 2026-11-30 because `0028_pro_layout` was deployed but never run.

```sh
scripts/dev-db.sh npm run db:migrate              # through pg-dev.qedmarket.com, behind Access
../executor/bundle.sh node.tgz                    # what nodes run. Wait for CI first: only it tests as root
npx tsx --env-file=.env scripts/publish-node-bundle.ts node.tgz   # its name goes to NODE_BUNDLE in wrangler.verify.jsonc
npx vinext-cloudflare deploy                      # with .env moved away
rm -rf .cloudflare/output && npx wrangler deploy -c wrangler.verify.jsonc
```

**Don't set anything on the web Worker in the dashboard** (#105): put it into `platform/cloudflare.config.ts`, or make it a secret. After a dashboard edit the deploy compares the live Worker with the config and aborts if it would remove or change something, which includes `environment: "production"` on `VERIFY`, added by Cloudflare and not expressible in the config. Run "Deploy dev" with `overwrite_dashboard` once, after moving what should stay into the config. It is off by default, so that a setting nobody wrote down stops the deploy instead of being deleted.

`0005` and `0006` were edited while only tests had run them: a database must be at the old `0020` (dev is), or new. One that ran them at `dd58585` lacks `outbox.tries` and a `CHECK`: make it anew.

Each Worker names the other, so a new pair is deployed twice. Nodes already running keep their version until they end.

**Release the Lean verifier:** in [its repository](https://github.com/theproofnetwork/lean-verifier), a tag `lean-v2-*` publishes its images; `make_manifest.py` with their digests prints the manifest; `POST /api/v1/verifiers` as an admin. The digest is part of the archives' keys, so a release starts without any.

**Load Mathlib** (#14): `scripts/seed-archives.ts` puts packages that were compiled elsewhere, by us, into the archives. Building it here takes about 10 hours. It needs the verifier registered, the repositories fetched, what `plan` made for a package with `import Mathlib`, and a run with it afterwards.

**Cloudflare:** [infra/cloudflare](../infra/cloudflare/README.md), with the tokens that expire. **Postgres:** [infra/postgres](../infra/postgres/README.md). **AWS:** `infra/aws`.

**What a run did:** `verify.jobs` and `verify.steps` (how long each step ran, and what else the node spent time on: `ms`, `took`). Logs are in R2 under `evidence/<job>/<lease>/<step>.log`.

**Setting up production, step by step:** [PRODUCTION.md](PRODUCTION.md). **Before production** (fresh data): Access in front of the verification Worker, an admin account made with `npm run account:admin` (without one, alarms are only logged), the scaler's settings, and a verifier with a manifest.

## Measured (dev, `m7i-flex.large`)

- `import Mathlib`, archives loaded: challenge check on a fresh machine 8 min 20 s; a submission on the same machine 2 min 20 s; a submission whose `build` landed on a fresh one 9 min 20 s (#23).
- Fresh machine: 23 s from starting it to its first job; unpacking the Lean images 9 s and 74 s; Mathlib's archive 110 s.
- A request that needs a fetch machine: started after 1.4 s, answered after 31 s.
