#!/bin/bash
# Runs once, when the instance's volume is empty: the database and its three logins. None
# is a superuser. migrator owns the database; the migrations grant app and verify their
# table rights. The passwords come from secrets/<env>.env (see setup.sh).
set -euo pipefail

psql -v ON_ERROR_STOP=1 --username postgres --dbname postgres \
  -v migrator_pw="$MIGRATOR_PASSWORD" \
  -v app_pw="$APP_PASSWORD" \
  -v verify_pw="$VERIFY_PASSWORD" <<'SQL'
CREATE ROLE migrator LOGIN PASSWORD :'migrator_pw';
CREATE ROLE app      LOGIN PASSWORD :'app_pw';
CREATE ROLE verify   LOGIN PASSWORD :'verify_pw';

CREATE DATABASE proofexchange OWNER migrator;
REVOKE ALL ON DATABASE proofexchange FROM PUBLIC;
GRANT CONNECT, TEMPORARY ON DATABASE proofexchange TO app, verify;

-- The logins have no business in the maintenance databases.
REVOKE CONNECT ON DATABASE postgres, template1 FROM PUBLIC;
SQL
