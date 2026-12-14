#!/bin/sh
set -eu

if [ -n "${TASKCUP_POSTGRES_APP_PASSWORD_FILE:-}" ]; then
  TASKCUP_POSTGRES_APP_PASSWORD=$(cat "$TASKCUP_POSTGRES_APP_PASSWORD_FILE")
fi
# Use the actual application login over TCP so the private startup server cannot pass readiness.
ready=$(PGPASSWORD="$TASKCUP_POSTGRES_APP_PASSWORD" PGSSLMODE=require psql -wXAtq -v ON_ERROR_STOP=1 \
  -h 127.0.0.1 -U taskcup -d "$POSTGRES_DB" <<'SQL'
SELECT EXISTS (
  SELECT FROM pg_roles
  WHERE rolname = current_user AND rolcanlogin AND NOT (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls)
) AND EXISTS (
  SELECT FROM pg_extension WHERE extname='vector'
) AND EXISTS (
  SELECT FROM pg_database WHERE datname = current_database() AND datdba = current_user::regrole
) AND has_database_privilege(current_database(), 'TEMPORARY')
  AND EXISTS (
    SELECT FROM pg_roles WHERE rolname='trk_plugin_sql_0001' AND pg_has_role(oid, 'SET')
  );
SQL
)
[ "$ready" = t ]
