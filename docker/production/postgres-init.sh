#!/bin/sh
set -eu

# The isolated backup verifier uses the upstream initialization.
[ -n "${TASKCUP_POSTGRES_APP_PASSWORD:-}" ] || exit 0

export PGHOST="${PGHOST:-/var/run/postgresql}"
export PGUSER="$POSTGRES_USER"
export PGDATABASE=postgres
export PGPASSWORD="${POSTGRES_PASSWORD:-}"

legacy_volume() {
  echo 'Cannot provision Taskcup PostgreSQL. The volume must have the configured administrator and taskcup must not be a superuser. See OPERATIONS.txt for the legacy-volume migration.' >&2
  exit 1
}
[ "$PGUSER" != taskcup ] || legacy_volume
safe_role=$(psql -wXAtq -v ON_ERROR_STOP=1 -c \
  "SELECT NOT EXISTS (SELECT FROM pg_roles WHERE rolname='taskcup' AND rolsuper)") || legacy_volume
[ "$safe_role" = t ] || legacy_volume

# psql reads two password lines and sends only a client-generated SCRAM verifier.
case "$TASKCUP_POSTGRES_APP_PASSWORD" in
  *'
'*|*"$(printf '\r')"*) echo 'TASKCUP_POSTGRES_APP_PASSWORD must be a single line' >&2; exit 1 ;;
esac
psql -wXq -v ON_ERROR_STOP=1 -v database="$POSTGRES_DB" <<'SQL'
SELECT 'CREATE ROLE taskcup LOGIN' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'taskcup')
\gexec
ALTER ROLE taskcup LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
SELECT format('CREATE DATABASE %I OWNER taskcup', :'database')
WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = :'database')
\gexec
SELECT format('ALTER DATABASE %I OWNER TO taskcup', datname)
FROM pg_database WHERE datname = :'database' AND datdba <> 'taskcup'::regrole
\gexec
SQL
printf '%s\n' "$TASKCUP_POSTGRES_APP_PASSWORD" "$TASKCUP_POSTGRES_APP_PASSWORD" |
  PGOPTIONS='-c password_encryption=scram-sha-256' setsid psql -wXq -v ON_ERROR_STOP=1 -c '\password taskcup'
export PGDATABASE="$POSTGRES_DB"
psql -wXq -v ON_ERROR_STOP=1 -c 'CREATE EXTENSION IF NOT EXISTS vector'
PLUGIN_SQL_APP_ROLE=taskcup taskcup-plugin-sql-roles
