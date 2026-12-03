#!/usr/bin/env bash
# Off-site backup of the prod database to R2, encrypted, changes only. Runs on
# the VPS from this directory, hourly from Windmill (`host-run backup-proofexchange`;
# README, "Backups").
#
#   ./backup-r2.sh
#
# Each run streams an uncompressed `pg_dump -Fc` of pg-prod to restic. restic
# encrypts it on the VPS (AES-256, key from RESTIC_PASSWORD) and uploads only
# the chunks the repository doesn't have yet: a compressed dump would change
# throughout when one row does and go up whole every time. restic compresses
# what it uploads. The logins (`pg_dumpall --roles-only`) and the ./secrets
# directory (CA key, passwords, tunnel tokens) go along whenever they changed,
# so a restore on a new host needs nothing from this one (README, "Restoring").
#
# Kept: 24 hourly, 30 daily and 12 monthly snapshots of each. The first run of
# a day also prunes, checks a tenth of the stored data, and reads the newest
# dump back through pg_restore.
#
# Env: BACKUP_ENV, default ~/.config/proofexchange/db-backup.env (mode 600):
#   RESTIC_REPOSITORY, RESTIC_PASSWORD, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY.
set -euo pipefail
umask 077
PATH=$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin # restic, under a bare PATH

DIR=$(cd "$(dirname "$0")" && pwd)
CONTAINER=${CONTAINER:-proofexchange-db-pg-prod-1}
DUMP_NAME=proofexchange-prod.dump
BACKUP_ENV=${BACKUP_ENV:-$HOME/.config/proofexchange/db-backup.env}
STATE_DIR=${STATE_DIR:-$HOME/.cache/proofexchange-db-backup}

log() { echo "$(date -u +%FT%TZ) backup-r2: $*"; }

mkdir -p "$STATE_DIR"
exec 9>"$STATE_DIR/lock"
flock -n 9 || { log "previous run still going, skipping"; exit 0; }

set -a
# shellcheck disable=SC1090
source "$BACKUP_ENV"
set +a
: "${RESTIC_REPOSITORY:?not set in $BACKUP_ENV}" "${RESTIC_PASSWORD:?not set in $BACKUP_ENV}"

# A run that died (OOM, reboot) leaves its repository lock behind. The flock
# above means no other run is going; unlock removes only stale locks anyway.
restic unlock --quiet

# restic fails the snapshot (and keeps nothing) if pg_dump exits non-zero.
restic backup --quiet --tag db --stdin-filename "$DUMP_NAME" --stdin-from-command -- \
  docker exec -u postgres "$CONTAINER" pg_dump -d proofexchange -Fc -Z0
log "database sent"

# The logins live outside the database, so the dump doesn't have them; restore these first.
restic backup --quiet --tag roles --skip-if-unchanged --stdin-filename proofexchange-prod-roles.sql \
  --stdin-from-command -- docker exec -u postgres "$CONTAINER" pg_dumpall --roles-only
restic backup --quiet --tag secrets --skip-if-unchanged "$DIR/secrets"

restic forget --quiet --group-by host,tags --keep-hourly 24 --keep-daily 30 --keep-monthly 12

today=$(date -u +%F)
if [[ $(cat "$STATE_DIR/last-daily" 2>/dev/null) != "$today" ]]; then
  # Pruning rewrites packs in the bucket, and the checks download data: once a day.
  restic prune --quiet
  restic check --quiet --read-data-subset=1/10
  # -f /dev/null: turn the whole archive into SQL and throw it away, so every
  # table's data is read (--list would stop after the table of contents).
  restic dump --tag db latest "/$DUMP_NAME" | docker exec -i "$CONTAINER" pg_restore -f /dev/null ||
    { log "newest dump does not read back" >&2; exit 1; }
  echo "$today" >"$STATE_DIR/last-daily"
  log "daily: pruned, checked, newest dump reads back"
fi
log "done"
