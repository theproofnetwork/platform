#!/bin/sh
# For CI only (#364): pgvector in the disposable Postgres service of a job, from the build of an earlier run when there
# is one.
#
#   ci-pgvector.sh <container> <folder of the cache> [<database>]
#
# Building pgvector (install-pgvector.sh: apt, a compiler, make) takes 25 to 35 s. The files it makes are kept as a
# tar in the folder, which the workflow restores and saves by the hash of these scripts and of the workflow. A cached
# build that does not load is not trusted: the script builds again. Production's image is built by install-pgvector.sh
# as before and does not use this script.
set -eu

container=$1
dir=$2
database=${3:-proofexchange_test}
pg_major=$(docker exec "$container" printenv PG_MAJOR)

# Whether the database can load the extension, not only whether its control file is there.
loads() {
  docker exec "$container" psql -U postgres -d "$database" -qAtc 'create extension vector; drop extension vector' > /dev/null 2>&1
}

if [ -f "$dir/pgvector.tar" ]; then
  if docker exec -i -u root "$container" tar -xf - -C / < "$dir/pgvector.tar" && loads; then
    echo "pgvector: restored from the cache"
    exit 0
  fi
  echo "pgvector: the cached build does not load, building it again"
fi

docker cp "$(dirname "$0")/install-pgvector.sh" "$container:/tmp/install-pgvector.sh"
docker exec -u root "$container" sh /tmp/install-pgvector.sh
loads || { echo "pgvector: built, but the database cannot load it" >&2; exit 1; }

# What the build made, the files that exist (the JIT bitcode only when the build had a compiler for it).
mkdir -p "$dir"
docker exec -i "$container" sh -s "$pg_major" > "$dir/pgvector.tar" << 'FILES'
cd /
for f in usr/lib/postgresql/$1/lib/vector.so usr/lib/postgresql/$1/lib/bitcode/vector usr/lib/postgresql/$1/lib/bitcode/vector.index.bc usr/share/postgresql/$1/extension/vector*; do
  [ -e "$f" ] && echo "$f"
done | xargs tar -cf -
FILES
echo "pgvector: built, and saved for the next run"
