# Postgres on the VPS

The proofexchange databases for the Cloudflare backend ([platform/BACKEND.md](../../platform/BACKEND.md)): two Postgres 19 instances, **dev** and **prod**, on Benedict's VPS (`ben-docker-1`), each reached by Cloudflare through its own Tunnel. No public port.

| | dev | prod |
|---|---|---|
| Name on the tunnel (certificate) | `pg-dev.internal:5432` | `pg-prod.internal:5432` |
| Port on the VPS loopback | `127.0.0.1:5433` | `127.0.0.1:5434` |
| Compose services | `pg-dev`, `cloudflared-dev` | `pg-prod`, `cloudflared-prod` |

- **Image:** `postgres:19.0`, `max_connections` 200. The data lives in the volumes `proofexchange-db_pgdata-<env>`.
- **Database `proofexchange`** with four logins, none a superuser: `migrator` (owns the database), `app`, `verify` and `dashboard` (may connect; the migrations grant their table rights, `platform/src/db/grants.ts`). Each instance has its own passwords.
- **`dashboard`** is the admin dashboard's (dashboard.qedmarket.com, private repo `theproofnetwork/qedmarket-dashboard`). It reads everything but secrets and writes nothing: its transactions are read-only and time out after 10 s. On an instance made before it existed, add it once as `postgres`, with a new `DASHBOARD_PASSWORD` in `secrets/<env>.env`, then run the migrations (they apply its grants):

  ```sql
  CREATE ROLE dashboard LOGIN PASSWORD '...';
  ALTER ROLE dashboard SET default_transaction_read_only = on;
  ALTER ROLE dashboard SET statement_timeout = '10s';
  GRANT CONNECT ON DATABASE proofexchange TO dashboard;
  ```
- **TLS:** required for every network connection, TLS 1.3 only. The certificates come from our own CA. Clients should use `sslmode=verify-full` with [`ca.crt`](ca.crt) (in this directory, public) as the root. Its private key stays on the VPS.
- **Who can connect:** the instance's tunnel (cloudflared shares a Docker network with its Postgres only) and the VPS itself through the loopback port. The superuser `postgres` can't log in over the network at all; it is for `docker exec -u postgres <container> psql`.

## Cloudflare side

Each tunnel is remote-managed (a token). In Cloudflare, point the tunnel's service (Workers VPC or a private hostname for Hyperdrive) at `pg-<env>.internal`, port `5432`. cloudflared resolves that name through Docker's DNS to its own environment's Postgres, and the certificate is valid for exactly that name.

## Running migrations and debugging

Forward the loopback port over SSH (or over Tailscale SSH, if the VPS is shared with you on Tailscale), then connect with `hostaddr` so the certificate check still uses the real name:

```sh
ssh -N -L 5433:127.0.0.1:5433 <user>@<vps>          # dev; prod is 5434
psql "host=pg-dev.internal hostaddr=127.0.0.1 port=5433 dbname=proofexchange user=migrator sslmode=verify-full sslrootcert=ca.crt"
```

The same works as a URL: `postgres://migrator:<password>@pg-dev.internal:5433/proofexchange?hostaddr=127.0.0.1&sslmode=verify-full&sslrootcert=ca.crt`.

## Operating it (on the VPS)

```sh
./setup.sh                    # once: CA, certificates and passwords in ./secrets (gitignored)
# put each tunnel token in secrets/cloudflared-<env>.env as TUNNEL_TOKEN=..., mode 600
docker compose up -d          # both; `docker compose up -d pg-dev cloudflared-dev` for dev only
docker compose ps
docker compose logs -f cloudflared-dev
docker exec -it -u postgres proofexchange-db-pg-dev-1 psql -d proofexchange
```

- **Passwords:** `secrets/<env>.env`. The init script uses them only once, when the volume is empty. To change one later: `ALTER ROLE app PASSWORD '...'` as `postgres`, then update the file.
- **A new server certificate:** delete `secrets/tls/pg-<env>.internal.{crt,key}`, run `./setup.sh`, then `docker compose up -d --force-recreate pg-<env>`. The CA (10 years) stays, so clients need nothing new.
- **Secrets that must never leave the VPS:** `secrets/ca/ca.key`, the tunnel tokens and the passwords. `secrets/ca/ca.crt` is public; hand it to anyone who connects.
- **Backups:** the host's nightly backup (`~/ops/scripts/backup.sh`) dumps both databases and copies `./secrets` to the VPS's own disk, 14 days. Off the VPS, see below.

## Off-site backups (prod)

[`backup-r2.sh`](backup-r2.sh) sends prod to the R2 bucket `proofexchange-db-backups` (proofmarket account) with [restic](https://restic.net): every hour a dump of the database, and whenever they changed the logins (`pg_dumpall --roles-only`) and `./secrets`. restic encrypts on the VPS and uploads only what it hasn't stored yet. It keeps 24 hourly, 30 daily and 12 monthly snapshots, and once a day prunes, checks a tenth of the stored data, and reads the newest dump back through `pg_restore`.

- **Runs from** Windmill on the VPS, job `backup-proofexchange`, hourly at :15 (`~/ops/windmill`): a failure mails at once, and the off-host alerts worker mails if no run has reported for three hours. Log: `~/logs/ops/backup-proofexchange.log`. By hand: `./backup-r2.sh`. The VPS's checkout isn't on `main`: copy a changed script over it.
- **Credentials:** `~/.config/proofexchange/db-backup.env` (mode 600) on the VPS holds `RESTIC_REPOSITORY`, `RESTIC_PASSWORD` and an R2 key (the account token "proofexchange db backups (restic on ben-docker-1)", that bucket only). **Without `RESTIC_PASSWORD` the backups can't be read**, so it is also kept off the VPS, by Benedict.

### Restoring

With restic and the env file on any machine:

```sh
set -a; . db-backup.env; set +a
restic snapshots                                         # pick one, or use latest
restic restore --tag secrets latest --target restore/   # CA, certificates, passwords, tunnel tokens
restic dump --tag roles latest /proofexchange-prod-roles.sql > roles.sql
restic dump --tag db latest /proofexchange-prod.dump > prod.dump
```

Into a fresh instance (as `postgres`): `psql -f roles.sql` (the one error, that `postgres` exists, is expected), `CREATE DATABASE proofexchange OWNER migrator`, then `pg_restore -d proofexchange --exit-on-error prod.dump`. A single table: `pg_restore -d proofexchange -t <table> --data-only prod.dump`. Tested on 2026-12-03 into a scratch container of this image: every table restored.
