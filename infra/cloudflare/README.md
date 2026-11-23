# Cloudflare, as code

[OpenTofu](https://opentofu.org) 1.13. `environment/` describes one environment; `dev/` and `prod/` are its two uses. The Workers deploy themselves and only need the ids this prints (`worker_bindings`).

**State:** validated against the provider, never planned or applied. `dev/import.tf` adopts what exists, so the first plan for dev must create nothing but the lifecycle rules (they exist, but the provider cannot import them), and destroy nothing. Read it before applying.

## Running it

```sh
cd infra/cloudflare/dev
set -a; . ~/.config/proofexchange/tofu.env; set +a
tofu init && tofu plan
```

`tofu.env` (mode 600) holds:

| Variable | What |
|---|---|
| `CLOUDFLARE_API_TOKEN` | an account token that may edit Hyperdrive, R2, Access, tunnels, Connectivity Directory, and DNS of proofexchange.org |
| `AWS_ENDPOINT_URL_S3`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | R2 and a key for the bucket `proofexchange-tofu-state` only |
| `TF_VAR_state_passphrase` | at least 16 characters. Without it the state is lost |
| `TF_VAR_passwords` | `{"app":"…","verify":"…"}` of that environment's database |
| `TF_VAR_owner_email` | dev only: who besides the agent may use the database route |

Not here: the AWS side (`../aws`), Postgres (`../postgres`), the Workers' secrets (`wrangler secret put`), the R2 key the verification Worker signs with.
