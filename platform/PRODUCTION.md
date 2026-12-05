# Setting up production

How to bring up `qedmarket.com` from nothing, in order: infrastructure, the Workers, the official verifier, and the
first markets from [theproofnetwork/open-problems](https://github.com/theproofnetwork/open-problems). What is missing
before launch is tracked in #84. How the parts fit together: [BACKEND.md](BACKEND.md). Staging (`staging.qedmarket.com`)
is set up the same way and is the reference for every value below.

**Where it stands (2026-11-30, #84):** steps 1 to 7 and step 12.1 are done. Production is at `qedmarket.com`,
behind the shared login. Steps 8 to 11 and going public (12.2) are still to do, and so is the production budget
(step 4).

## 0. Decide first

| Question                                                 | Why it matters                                                                                                                                                   |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Workers Paid plan?                                       | The Free plan's CPU limit caused 10–20 % errors (1102) on staging (#48).                                                                                         |
| A separate AWS stack for production, or share staging's? | Separate keeps the budgets and scaler users apart (step 4).                                                                                                      |
| Who are the admins?                                      | Their accounts are made admins after they sign up (step 8); they register the verifier, get the alarms and can pause or void markets.                            |
| Which account opens the first markets, with what money?  | It pays each market's collateral (play money) and each challenge check (real money from its wallet, step 11). The platform's own account only after deciding so. |
| Public at once, or behind the shared login first?        | Set `SITE_PASSWORD` for a soft launch; leave it unset to be public.                                                                                              |
| Which open problems, with which due date?                | `create_markets.py` selects by theorem, module or tag.                                                                                                           |

## 1. Database

The **prod** Postgres instance on the VPS (`pg-prod`, loopback port `5434`), as in
[infra/postgres](../infra/postgres/README.md): `./setup.sh` once, the tunnel token (step 2) in
`secrets/cloudflared-prod.env`, then `docker compose up -d pg-prod cloudflared-prod`. The passwords of `app` and
`verify` are in `secrets/prod.env`; step 2 needs them.

## 2. Cloudflare (OpenTofu)

`infra/cloudflare/prod`, as in [infra/cloudflare](../infra/cloudflare/README.md), with `TF_VAR_passwords` of prod.

- **Before applying, add `verify_route`** to `prod/main.tf`, so the verification Worker is behind Access: two
  answers to the pen-test rely on it. It names a new service token for the nodes (`nodes_token_id`). Make that token
  by hand (it is not managed by OpenTofu), and note its expiry.
- `keep_forever = true` locks the prod R2 bucket's evidence for good. That can't be undone for what is stored.
- After `tofu apply`, `tofu output worker_bindings` gives the Hyperdrive ids of `app` and `verify` and the bucket
  name for step 5. The tunnel token for step 1 is in the Cloudflare dashboard (Zero Trust → Tunnels).
- Mail: `qedmarket.com` is verified in Resend already (`infra/cloudflare/mail`); production needs a Resend API key.

## 3. R2 keys

An R2 API token for the prod bucket only, for the verification Worker (`R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`)
and for publishing node bundles (step 7). Keep a copy like staging's `~/.config/proofexchange/proofmarket/r2-dev.env`,
as `r2-prod.env`.

## 4. AWS

Staging and production moved to a new AWS account on 2026-12-01 (the old one needed verification). Production has
its own stack there: `proofexchange-nodes-prod`, from `infra/aws/runner-nodes.yaml` in `eu-north-1` with `Suffix=-prod` and `Pools=prod`.
Its outputs are the subnet, the security group and the scaler user `proofexchange-node-scaler-prod`, whose access key
the verification Worker gets. Then `runner-budget.yaml` in `us-east-1` with `Suffix=-prod`: stack
`proofexchange-nodes-budget-prod`, $80 a month. The account's on-demand vCPU quota in `eu-north-1` is 32 (an
`m7i-flex.large` is 2). The verification Worker starts at its default of 2 compute and 1 fetch machines. Change those in
the database, without a
deploy: `npm run pool:max -- --pool compute --max 4` (no arguments shows them, `--clear` goes back to the Worker's).

## 5. The Workers

Two Workers, each naming the other (so the first deploy of the pair is done twice).

**Web Worker:** [cloudflare.config.ts](cloudflare.config.ts) with `DEPLOY_ENV=prod`, for the build and the deploy
alike. Without it, the config describes staging. What production sets:

| Setting            | Production                                                            |
| ------------------ | --------------------------------------------------------------------- |
| `name`             | e.g. `proofexchange-web-prod`                                         |
| `domains`          | `qedmarket.com` and `www.qedmarket.com` (which redirects to the apex) |
| `BETTER_AUTH_URL`  | `https://qedmarket.com`                                               |
| `UMAMI_WEBSITE_ID` | a website of its own in Umami, or none                                |
| `VERIFY`           | the prod verification Worker                                          |
| `DB`               | the Hyperdrive id of `app` from step 2                                |

Secrets (`wrangler secret put`): `BETTER_AUTH_SECRET` (`openssl rand -base64 32`), `RESEND_API_KEY`,
`DELETED_EMAIL_SECRET` (`openssl rand -base64 32`; set before the first deploy that has account deletion, and never
changed after: the hashes of deleted accounts' addresses are keyed with it, #360), `SITE_PASSWORD` only for a soft launch,
and `UMAMI_API_TOKEN` if the site should say how many people are on it now (optional; see below). Don't set anything in the
dashboard (BACKEND.md, #105).

`UMAMI_API_TOKEN` is a read-only bearer token for the Umami instance named by `UMAMI_URL`, for the website
`UMAMI_WEBSITE_ID`: the stats API (`GET /api/v1/stats`), the page `/stats` and the bar at the top read the people
on the site now from `GET {UMAMI_URL}/api/websites/{UMAMI_WEBSITE_ID}/active` with it. Whoever runs that Umami
creates it (a user that may only view this one website, then a token for it). Without it, or with the other two
unset, the number is `null` and left out everywhere, and nothing else changes.

**The market runner (optional, off, #363):** nothing to create by hand and no secret. Set the repository variable
`MARKET_RUNNER_PROD` (`MARKET_RUNNER_DEV` for staging) to `auto` and run the deploy: `cloudflare.config.ts` then declares the
Durable Object `MarketQueue` (SQLite class, nothing stored) and the binding `MARKET_QUEUE`, which the deploy token's "Workers
Scripts Write" covers. `auto` queues no market until an admin raises `marketRunnerAutoOrdersPerMinute` or names a market in
`marketRunnerOverrides` (`PATCH /api/v1/admin/settings`, no deploy); setting the threshold to 0 and taking the overrides off
turns it off again the same way. Unset the variable and deploy to remove the binding. How it works and what it does not
change: [ARCHITECTURE.md](ARCHITECTURE.md#one-writer-per-market-optional-and-off-363).

`LOGO_FETCH_USER_AGENT` is optional. The daily job fetches up to 20 institutions' icons from their own websites into
`institution_logos` (`server/institution-logos.ts`) and sends this as its `User-Agent`; unset, it sends the plain token
`qedmarket-logo-cache/1.0`, so the job needs no setting to run. Give it a product token that tells a site's owner who is
asking, if the platform team wants one; it is read when the Worker is built (`cloudflare.config.ts`), so set it as a
variable of the deploy. An admin turns an icon off with `PUT /admin/institution-logos/{name}`.

**Verification Worker:** [wrangler.verify.prod.jsonc](wrangler.verify.prod.jsonc), a production copy of staging's: its name, the
Hyperdrive id of `verify`, `WEB` pointing at the prod web Worker, `R2_BUCKET` (step 2), `WORKER_URL`,
`ENVIRONMENT: "prod"`, the AWS ids (step 4), and `NODE_BUNDLE` (step 7). Its secrets are listed at the top of that
file: `LEASE_SECRET` (random), the R2 key (step 3), the scaler's AWS key (step 4), the nodes' Access token
(`ACCESS_CLIENT_ID`, `ACCESS_CLIENT_SECRET`, step 2), and optionally `HEARTBEAT_URL` (a new Uptime Kuma monitor).

**Deploying:** Actions → Deploy prod (`.github/workflows/deploy-prod.yml`, repository secret `CLOUDFLARE_PROD_TOKEN`),
from `main`. By hand, in `platform/`: `DEPLOY_ENV=prod npx vinext-cloudflare deploy`, then
`rm -rf .cloudflare/output && npx wrangler deploy -c wrangler.verify.prod.jsonc`. The very first deploy can't go in
either order, because each Worker binds the other. Deploy the verification Worker once without its `WEB` binding, then
the web Worker (`npx cf deploy --prebuilt --mode production --secrets-file <file>`: a new Worker needs its secrets in
the same step), then the verification Worker in full.

## 6. Migrations

`npm run db:migrate` as `migrator` against prod. `scripts/dev-db.sh` is dev only, on purpose. For prod, use the SSH
route of [infra/postgres](../infra/postgres/README.md) (`5434`, `pg-prod.internal`) and set `DATABASE_URL` to it.
Migrate before deploying: Deploy prod stops when the database is missing a migration of the commit it deploys (#241).
**Never run `npm run db:seed` on production:** it writes made-up accounts and markets (it refuses
`NODE_ENV=production` without `--allow-production`).

## 7. Node bundle

What the machines run. After CI passed on the commit:

```sh
executor/bundle.sh node.tgz
cd platform && npx tsx --env-file=$HOME/.config/proofexchange/proofmarket/r2-prod.env scripts/publish-node-bundle.ts ../node.tgz
```

The printed `nodes/<sha256>.tgz@<sha256>` is `NODE_BUNDLE` in the prod verification Worker's config. Deploy it again
after each executor change; nodes already running keep their version until they end.

## 8. Accounts

1. Each admin signs up at the site and confirms their address. Then, against the prod database:
   `npm run account:admin -- --handle <their handle>` (`--revoke` takes it back). A signed-in session of an admin gets
   the admin scope, the account shows the official tick, and its confirmed address gets the operator alarms. No deploy
   is needed. Until the first admin is made, nobody can register the verifier or pause and void markets.
2. **The platform's account** (handle `qedmarket`, shown with the official tick): sign up a fresh account (the tick
   shows on everything it ever wrote), then, against the prod database:
   `npm run account:platform -- --handle <its handle>`.
3. The account that opens markets makes an API key (account page) with the `trade` scope, for step 11. API keys
   never carry the admin scope: that comes only with a signed-in session of an admin account.

## 9. The official verifier

From [theproofnetwork/lean-verifier](https://github.com/theproofnetwork/lean-verifier):

1. **A release.** Push a tag `lean-v2-<n>` (or reuse the one staging runs, `lean-v2-9` at `6f60ca2`). Its workflow
   publishes `ghcr.io/theproofnetwork/lean-build` and `lean-check` by digest and prints `manifest.json` and
   `versions.json` (`{"lean": "v4.34.0-rc2"}`).
2. **Register it**, official from the start, as an admin, against the prod database (the route of step 6):

   ```sh
   cd platform && npm run verifier:register -- --by <admin handle> verifier.json
   ```

   `verifier.json` is a `CreateVerifierRequest` (`POST /api/v1/verifiers` in the API reference, which an admin's
   signed-in session can also send), as staging's `lean-v2-9`:

   ```json
   {
     "slug": "lean-v2-9",
     "name": "Lean 4 + Mathlib",
     "description": "Checks a Lean 4 proof of the challenge’s theorem, with any Mathlib and dependencies that build with its Lean version. The statement must be unchanged, the proof may use only the standard axioms (propext, Quot.sound, Classical.choice), and three kernels (Lean’s own, nanoda and eink0rn) must each accept it. What it guarantees, and what it doesn’t: https://github.com/theproofnetwork/lean-verifier#readme",
     "locator": {
       "git": { "repoUrl": "https://github.com/theproofnetwork/lean-verifier", "commit": "<full commit of the tag>" },
       "folder": "src",
       "image": "ghcr.io/theproofnetwork/lean-build@sha256:<digest from the release>"
     },
     "manifest": { "…": "the object in manifest.json" },
     "versions": { "lean": "v4.34.0-rc2" },
     "official": true
   }
   ```

   `versions` can't be changed later: take it from the release's own output.

3. **Wait for `ready`.** The platform copies the images first (`preparing`, `GET /api/v1/verifiers/{slug}`). If
   copying fails, `POST /api/v1/verifiers/{id}/images/retry`.

Register no other verifier: production should show only this one, and `create_markets.py` (step 11) refuses to
pick when more than one is official and ready. A later release is registered the same way; then
mark the old one not official and deprecate it for the new one (`PUT /api/v1/verifiers/{id}/deprecate` with
`{"deprecated": true, "successor": "<new slug>"}`): it takes no new challenges or markets, and its markets go on.
Until going live, a release that judges challenges alike (same `versions`, parameters and challenge checks) can
instead take the old one's place everywhere: `npm run verifier:replace -- --from <old slug> --to <new slug>` shows
what it would move, `--write` moves its challenges, markets and submissions and deletes the old one (staging,
lean-v2-9 → lean-v2-10, 2026-12-02).

## 10. Mathlib in the archives

Without it, the first challenge check compiles Mathlib: about 10 hours of machine time, paid from the creator's
wallet. `scripts/seed-archives.ts` loads a Mathlib we compiled ourselves into the new verifier's archives (#14; usage
in the script's header). It needs the verifier registered and a test run afterwards. open-problems also needs its
support library, [open-problems-support](https://github.com/theproofnetwork/open-problems-support), which the first
check compiles once and shares.

## 11. The first markets, from open-problems

[open-problems](https://github.com/theproofnetwork/open-problems) holds open problems from formal-conjectures and
Prove2Me, stated in Lean for the official verifier's Lean and Mathlib, with an `index.json` of the theorems a market
can be about. Its `scripts/create_markets.py` opens them through the public API:

```sh
git clone https://github.com/theproofnetwork/open-problems && cd open-problems
QEDMARKET_TOKEN=px_live_… python3 -I scripts/create_markets.py \
    --base https://qedmarket.com --commit "$(git rev-parse HEAD)" --due 2027-12-31 \
    'tag:erdos problems'            # theorems, modules or tags; prints the requests only
# then the same with --write --wait 900
```

- The token is the `trade` key from step 8 of the account decided in step 0. It pays each market's collateral when
  the market opens.
- Each **new challenge** is checked by the verifier before its market opens (a pending market, `202`). That check
  is paid from the creator's wallet ($1.00 free per account): many challenges need a top-up or a credit limit for
  that account. `--wait 900` waits for each to open, then sets the problem's tags.
- It defaults to the site's official ready verifier. `--commit` must be the checked-out commit of open-problems;
  markets stay on it when open-problems is updated later.
- Start with a few, check that they open and that their pages show the statement, then the rest.

## 12. Cutover

1. Done on 2026-11-30: `qedmarket.com` moved from the placeholder Worker to the prod web Worker (`domains`), and
   the placeholder was deleted. A custom domain can only belong to one Worker: delete the old one's first.
2. To go public, delete `SITE_PASSWORD` (`wrangler secret delete`).
3. Check: sign-up mail arrives; `/healthz`; the verifier page shows the tick and `ready`; one market's page; a
   submission of a known proof passes (as `npm run e2e:staging` does on staging, by hand on a test market that is
   then voided); the dashboard (dashboard.qedmarket.com) shows machines starting and stopping.

## Afterwards

- The Access token of the nodes expires (step 2); renew it before, as described in infra/cloudflare.
- Each executor change needs a new node bundle (step 7); each verifier release a registration (step 9).
