#!/usr/bin/env bash
# Creates what docker-compose.yml needs in ./secrets, skipping whatever already exists:
#   secrets/ca/ca.{crt,key}                  our own CA (the key never leaves this host)
#   secrets/tls/pg-<env>.internal.{crt,key}  the server certificate of each instance
#   secrets/<env>.env                        the passwords of each instance
# The tunnel tokens go in by hand, one file per tunnel (mode 600):
#   secrets/cloudflared-<env>.env            TUNNEL_TOKEN=<token from Cloudflare>
# Re-running is safe. To renew a server certificate, delete its two files and run again.
set -euo pipefail
cd "$(dirname "$0")"
umask 077

ENVS=(dev prod)
mkdir -p secrets/ca secrets/tls
chmod 700 secrets secrets/ca secrets/tls

if [ ! -f secrets/ca/ca.key ]; then
  openssl req -x509 -new -nodes -newkey ec -pkeyopt ec_paramgen_curve:P-256 \
    -keyout secrets/ca/ca.key -out secrets/ca/ca.crt -days 3650 \
    -subj "/CN=proofexchange Postgres CA" \
    -addext "basicConstraints=critical,CA:TRUE,pathlen:0" \
    -addext "keyUsage=critical,keyCertSign,cRLSign"
  echo "created the CA"
fi
chmod 644 secrets/ca/ca.crt

for env in "${ENVS[@]}"; do
  name="pg-$env.internal"
  if [ ! -f "secrets/tls/$name.crt" ]; then
    openssl req -new -nodes -newkey ec -pkeyopt ec_paramgen_curve:P-256 \
      -keyout "secrets/tls/$name.key" -out "secrets/tls/$name.csr" -subj "/CN=$name"
    openssl x509 -req -in "secrets/tls/$name.csr" -out "secrets/tls/$name.crt" -days 825 \
      -CA secrets/ca/ca.crt -CAkey secrets/ca/ca.key -CAcreateserial \
      -extfile <(printf 'subjectAltName=DNS:%s\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\n' "$name")
    rm "secrets/tls/$name.csr"
    echo "created the certificate for $name"
  fi

  if [ ! -f "secrets/$env.env" ]; then
    {
      # Hex, so the passwords need no escaping in connection strings.
      echo "POSTGRES_PASSWORD=$(openssl rand -hex 24)"
      echo "MIGRATOR_PASSWORD=$(openssl rand -hex 24)"
      echo "APP_PASSWORD=$(openssl rand -hex 24)"
      echo "VERIFY_PASSWORD=$(openssl rand -hex 24)"
      echo "DASHBOARD_PASSWORD=$(openssl rand -hex 24)"
    } > "secrets/$env.env"
    echo "created the passwords for $env"
  fi

  [ -f "secrets/cloudflared-$env.env" ] || echo "missing: secrets/cloudflared-$env.env (TUNNEL_TOKEN=...)"
done
