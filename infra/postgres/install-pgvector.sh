#!/bin/sh
# Run in the official Postgres image (build-time or the disposable CI service).
set -eu
apt-get update
apt-get install -y --no-install-recommends build-essential ca-certificates curl "postgresql-server-dev-${PG_MAJOR}"
curl --fail --location https://github.com/pgvector/pgvector/archive/refs/tags/v0.8.7.tar.gz -o /tmp/pgvector.tar.gz
tar -xzf /tmp/pgvector.tar.gz -C /tmp
cd /tmp/pgvector-0.8.7
make OPTFLAGS=""
make install
rm -rf /tmp/pgvector* /var/lib/apt/lists/*
