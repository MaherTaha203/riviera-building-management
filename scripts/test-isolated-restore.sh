#!/usr/bin/env bash
# A disposable CI round trip, deliberately incapable of targeting production.
set -euo pipefail
[[ "$(printenv GITHUB_ACTIONS || true)" == true && "$(printenv DATABASE_URL || true)" == 'postgres://ci:ci@localhost:5432/riviera_ci' ]] || { echo 'Refusing non-CI database'; exit 1; }
export PGPASSWORD=ci
source_db='riviera_ci'
target_db='riviera_restore_ci'
work=$(mktemp -d)
chmod 700 "$work"
trap 'rm -rf -- "$work"' EXIT
pg() { docker run --rm -i --network host -e PGPASSWORD=ci postgres:16 "$@"; }
query() { pg psql -h 127.0.0.1 -U ci -d "$1" -X -v ON_ERROR_STOP=1 -At; }

# Never overwrite an existing database. CI service lifecycle handles disposal.
existing=$(query postgres <<'SQL'
SELECT count(*) FROM pg_database WHERE datname='riviera_restore_ci';
SQL
)
[[ "$existing" == 0 ]] || { echo 'Restore target already exists; refusing overwrite'; exit 1; }

pg pg_dump -h 127.0.0.1 -U ci -d "$source_db" --format=custom --no-owner --no-acl > "$work/fixture.dump"
chmod 600 "$work/fixture.dump"
test -s "$work/fixture.dump"
sha256sum "$work/fixture.dump" | awk '{print "Synthetic backup SHA256: "$1}'
pg pg_restore --list < "$work/fixture.dump" > "$work/toc"
grep -q 'TABLE DATA' "$work/toc"
query postgres <<'SQL'
CREATE DATABASE riviera_restore_ci;
SQL
pg pg_restore -h 127.0.0.1 -U ci -d "$target_db" --exit-on-error --no-owner --no-acl < "$work/fixture.dump"

# Exhaustive digest only for small disposable fixtures.
# Each row is represented canonically as JSONB; duplicate rows count separately.
# Include Drizzle migration history and sequence state.
fingerprint() {
  query "$1" <<'SQL'
SELECT format(
  'SELECT %L, count(*), md5(coalesce(string_agg(md5(to_jsonb(t)::text), '''' ORDER BY md5(to_jsonb(t)::text)), '''')) FROM %I.%I t;',
  table_schema || '.' || table_name, table_schema, table_name
) FROM information_schema.tables
WHERE table_type='BASE TABLE' AND table_schema IN ('public','drizzle')
ORDER BY table_schema,table_name
\gexec
SELECT format('SELECT %L,last_value,is_called FROM %I.%I;', schemaname || '.' || sequencename,schemaname,sequencename)
FROM pg_sequences WHERE schemaname IN ('public','drizzle') ORDER BY schemaname,sequencename
\gexec
SQL
}
fingerprint "$source_db" > "$work/source.txt"
fingerprint "$target_db" > "$work/target.txt"
test -s "$work/source.txt"
diff -u "$work/source.txt" "$work/target.txt"
printf 'PASS: identical counts/digests for %s table/sequence entries\n' "$(wc -l < "$work/source.txt")"

DATABASE_URL='postgres://ci:ci@localhost:5432/riviera_restore_ci' pnpm --filter @workspace/scripts run check:schema
DATABASE_URL='postgres://ci:ci@localhost:5432/riviera_restore_ci' pnpm --filter @workspace/scripts run reconcile:ledger
echo 'PASS: isolated PostgreSQL dump → restore → exact fixture comparison → ledger reconciliation'
