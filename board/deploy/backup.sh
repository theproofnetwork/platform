#!/bin/sh
# Writes a compressed copy of everything the relay holds, and of the registry.
# The relay never deletes, so this is the only record: run it from cron, daily,
# and keep the files somewhere other than the host.
#
#   deploy/backup.sh /path/to/backups
#
# Restore: `zstd -d < relay.jsonl.zst | docker compose exec -T strfry strfry import`
# (the write policy lets operator imports through, so old events are fine).
set -eu
dest="${1:?usage: backup.sh <directory>}"
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$dest"
cd "$(dirname "$0")"
docker compose exec -T strfry strfry export | zstd -q > "$dest/relay-$stamp.jsonl.zst"
docker compose exec -T registrar node --no-warnings -e "
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync('/registry/registry.sqlite');
console.log(JSON.stringify(db.prepare('SELECT * FROM keys').all()));
" > "$dest/registry-$stamp.json"
echo "wrote $dest/relay-$stamp.jsonl.zst and $dest/registry-$stamp.json"
