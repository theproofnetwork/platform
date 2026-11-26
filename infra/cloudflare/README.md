# Cloudflare, as code

[OpenTofu](https://opentofu.org) 1.13. `environment/` describes one environment; `dev/` and `prod/` are its two uses. The Workers deploy themselves and only need the ids this prints (`worker_bindings`).

**State:** dev is applied (2026-11-24; a plan shows no changes), prod isn't. State is encrypted with the passphrase, in the R2 bucket `proofexchange-tofu-state`. The first apply ends with a provider bug ("inconsistent result … modified_on"); the changes are made, and the next plan is clean.

**Not managed, on purpose:** who may open the dev site (the account's members, and teammates by email with a one-time PIN; the provider drops the "account members" rule, and any update from here would lock everyone out) and the service tokens of the agent and the nodes (an update could make a new secret). Read every plan for changes to Access before applying it.

**Access tokens of dev expire:** the agent's on 2026-12-25, the nodes' on 2027-11-25. Without it no node reaches the Worker. Make a new one, name it in the policy (`nodes_token_id`), set the Worker's secrets `ACCESS_CLIENT_ID` and `ACCESS_CLIENT_SECRET`, and delete the old one when its nodes are gone.

**Before production:** the verification Worker must be behind Access there too (`verify_route` in `prod/main.tf`). Two answers to the pen-test rest on it.

## Running it

```sh
cd infra/cloudflare/dev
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
| `TF_VAR_owner_email` | dev only: who besides the agent may use the database route |

Not here: the AWS side (`../aws`), Postgres (`../postgres`), the Workers' secrets (`wrangler secret put`), the R2 key the verification Worker signs with.
