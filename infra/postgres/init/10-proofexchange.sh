#!/bin/bash
# Runs once, when the instance's volume is empty: the database and its four logins. None
# is a superuser. migrator owns the database; the migrations grant app, verify and dashboard
# their table rights. dashboard (the admin dashboard) only reads. The passwords come from secrets/<env>.env (see setup.sh).
set -euo pipefail

psql -v ON_ERROR_STOP=1 --username postgres --dbname postgres \
  -v migrator_pw="$MIGRATOR_PASSWORD" \
  -v app_pw="$APP_PASSWORD" \
  -v verify_pw="$VERIFY_PASSWORD" \
  -v dashboard_pw="$DASHBOARD_PASSWORD" <<'SQL'
CREATE ROLE migrator LOGIN PASSWORD :'migrator_pw';
CREATE ROLE app      LOGIN PASSWORD :'app_pw';
CREATE ROLE verify   LOGIN PASSWORD :'verify_pw';
CREATE ROLE dashboard LOGIN PASSWORD :'dashboard_pw';
-- Reads only, and briefly: it shares the database with the site.
ALTER ROLE dashboard SET default_transaction_read_only = on;
ALTER ROLE dashboard SET statement_timeout = '10s';

CREATE DATABASE proofexchange OWNER migrator;
REVOKE ALL ON DATABASE proofexchange FROM PUBLIC;
GRANT CONNECT, TEMPORARY ON DATABASE proofexchange TO app, verify;
GRANT CONNECT ON DATABASE proofexchange TO dashboard;

-- The logins have no business in the maintenance databases.
REVOKE CONNECT ON DATABASE postgres, template1 FROM PUBLIC;
SQL
