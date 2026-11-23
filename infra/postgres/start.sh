#!/bin/sh
# Entrypoint of both Postgres containers: copy the TLS key where only the postgres user can
# read it (Postgres refuses a key others can read, and the bind mount belongs to the host
# user), then hand over to the image's own entrypoint with our settings.
set -eu

install -d -o postgres -g postgres -m 700 /run/pg-tls
install -o postgres -g postgres -m 600 /tls/server.key /run/pg-tls/server.key
install -o postgres -g postgres -m 644 /tls/server.crt /run/pg-tls/server.crt

exec docker-entrypoint.sh postgres \
  -c listen_addresses='*' \
  -c max_connections=200 \
  -c password_encryption=scram-sha-256 \
  -c hba_file=/etc/postgresql/pg_hba.conf \
  -c ssl=on \
  -c ssl_min_protocol_version=TLSv1.3 \
  -c ssl_cert_file=/run/pg-tls/server.crt \
  -c ssl_key_file=/run/pg-tls/server.key
