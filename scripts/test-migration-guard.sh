#!/usr/bin/env bash
# Runs only on the disposable GitHub Actions PostgreSQL service.
set -euo pipefail
[[ "${DATABASE_URL:-}" == 'postgres://ci:ci@localhost:5432/riviera_ci' ]] || { echo 'Refusing non-CI database'; exit 1; }
export PGPASSWORD=ci
admin='postgres://ci:ci@localhost:5432/postgres'
db='postgres://ci:ci@localhost:5432/riviera_guard_test'
psql "$admin" -v ON_ERROR_STOP=1 -c 'CREATE DATABASE riviera_guard_test'
guard() { DATABASE_URL="$1" pnpm --filter @workspace/scripts run check:schema -- "${@:2}"; }
reject() {
  local expected="$1"; shift
  local output
  if output=$(guard "$@" 2>&1); then echo 'Unexpected guard success'; exit 1; fi
  printf '%s\n' "$output"
  grep -Fq "$expected" <<< "$output"
}
guard "$db" --preflight
export PRODUCTION_EXPECTED_HOST=wrong.invalid
reject 'Production connection hostname mismatch' "$db" --preflight --production
export PRODUCTION_EXPECTED_HOST=localhost
reject 'Production requires database neondb' "$db" --preflight --production
psql "$db" -v ON_ERROR_STOP=1 <<'SQL'
CREATE TABLE public.hidden_app(id integer);
CREATE ROLE guard_restricted LOGIN PASSWORD 'guard-local';
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
SQL
reject 'Migration history missing' 'postgres://guard_restricted:guard-local@localhost:5432/riviera_guard_test' --preflight
psql "$db" -v ON_ERROR_STOP=1 -c 'DROP TABLE public.hidden_app'
DATABASE_URL="$db" pnpm --filter @workspace/db run migrate
guard "$db"
guard "$db" --preflight
reject 'Insufficient migration permissions' 'postgres://guard_restricted:guard-local@localhost:5432/riviera_guard_test' --preflight
psql "$db" -v ON_ERROR_STOP=1 -c 'UPDATE drizzle.__drizzle_migrations SET created_at = created_at + 1 WHERE id = (SELECT min(id) FROM drizzle.__drizzle_migrations)'
reject 'not an exact ordered prefix' "$db" --preflight
echo 'Migration guard regression checks passed.'

