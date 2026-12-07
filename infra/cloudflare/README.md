# Cloudflare, as code

[OpenTofu](https://opentofu.org) 1.13. `environment/` describes one environment; `dev/` and `prod/` are its two uses. `mail/` is the mail DNS of qedmarket.com (Resend's DKIM, SPF and bounce records, the root SPF, DMARC), one per domain and shared by both, in its own state `mail.tfstate`; the records were made by hand and imported on 2026-11-29. Email Routing's own records and rules stay outside it. The Workers deploy themselves and only need the ids this prints (`worker_bindings`).

**State:** dev is applied (2026-11-24; a plan shows no changes), and so is prod (2026-11-30). Prod's Hyperdrive can only be made once `cloudflared-prod` on the VPS runs the new tunnel's token, so its first apply takes two runs. State is encrypted with the passphrase, in the R2 bucket `proofexchange-tofu-state`. The first apply ends with a provider bug ("inconsistent result … modified_on"); the changes are made, and the next plan is clean.

**The dev site** is `staging.qedmarket.com`, not behind Access: the web Worker asks for a shared login (user `SITE_USER`, password `SITE_PASSWORD`, `platform/src/server/site-gate.ts`). Its Access application was deleted by hand on 2026-11-26, so the next plan has nothing to destroy there.

**`qedmarket.com`** (and `www`, which redirects to it) is the production web Worker's custom domain since 2026-11-30. The Worker's deploy makes those DNS records, not OpenTofu. The placeholder Worker that answered there before is deleted.

**Not managed, on purpose:** the service tokens of the agent and the nodes (an update could make a new secret). Read every plan for changes to Access before applying it.

**Access tokens of dev expire:** the agent's on 2026-12-25, the nodes' on 2027-11-25. Without it no node reaches the Worker. Make a new one, name it in the policy (`nodes_token_id`), set the Worker's secrets `ACCESS_CLIENT_ID` and `ACCESS_CLIENT_SECRET`, and delete the old one when its nodes are gone.

**Prod's verification Worker is behind Access** (`verify_route` in `prod/main.tf`). Two answers to the pen-test rest on it. Its nodes' token, "proofexchange prod nodes", expires on 2027-11-30. Prod has no Postgres route: migrate over SSH (infra/postgres).

For prod, use the prod passwords in `TF_VAR_passwords` (`APP_PASSWORD` and `VERIFY_PASSWORD` in `secrets/prod.env` on the VPS) and leave out `TF_VAR_owner_email`.

## Running it

```sh
cd infra/cloudflare/dev   # or mail
set -a; . ~/.config/proofexchange/proofmarket/tofu.env; set +a
tofu init && tofu plan
```

`tofu.env` (mode 600) holds:

| Variable | What |
|---|---|
| `CLOUDFLARE_API_TOKEN` | an account token that may edit Hyperdrive, R2, Access, tunnels, Connectivity Directory, and DNS of qedmarket.com |
| `AWS_ENDPOINT_URL_S3`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | R2 and a key for the bucket `proofexchange-tofu-state` only |
| `TF_VAR_state_passphrase` | at least 16 characters. Without it the state is lost |
| `TF_VAR_passwords` | `{"app":"…","verify":"…"}` of that environment's database |
| `TF_VAR_owner_email` | dev only: who besides the agent and the deploys may use the database route |

Not here: the AWS side (`../aws`), Postgres (`../postgres`), the Workers' secrets (`wrangler secret put`), the R2 key the verification Worker signs with.
